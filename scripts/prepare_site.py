"""Offline data import / versioned site profile installation. Python 3.10+, stdlib."""
from pathlib import Path
import argparse
import csv
import datetime
import json
import os
import re
import shutil
import tempfile
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

def excel(path):
    """Read literal values from the first sheet, keeping sparse cell positions."""
    with zipfile.ZipFile(path) as book:
        if sum(info.file_size for info in book.infolist()) > 256 * 1024 * 1024:
            raise ValueError("展开后超过 256 MB，请导出 CSV")
        strings = []
        if "xl/sharedStrings.xml" in book.namelist():
            strings = ["".join(t.text or "" for t in si.iterfind(".//{*}t"))
                       for si in ET.fromstring(book.read("xl/sharedStrings.xml"))]
        sheet = ET.fromstring(book.read("xl/worksheets/sheet1.xml"))
        header = {}
        for row in sheet.iterfind(".//{*}row"):
            record = {}
            for cell in row.iterfind("{*}c"):
                col = re.sub(r"\d", "", cell.attrib["r"])
                kind = cell.get("t", "")
                value = cell.findtext("{*}v", "")
                if kind == "s":
                    value = strings[int(value)]
                if kind == "inlineStr":
                    value = "".join(t.text or "" for t in cell.iterfind(".//{*}t"))
                record[col] = value.strip()
            if not header:
                header = record
            else:
                yield {header[k]: v for k, v in record.items() if k in header}

def rows(path):
    if path.suffix.lower() == ".xlsx":
        yield from excel(path)
        return
    with path.open(encoding="utf-8-sig", newline="") as stream:
        if path.suffix.lower() == ".csv":
            yield from csv.DictReader(stream)
        elif path.suffix.lower() == ".jsonl":
            for line in stream:
                if line.strip():
                    yield json.loads(line)
        else:
            raise ValueError("请选择 UTF-8 CSV、JSONL 或 XLSX")

def convert(args):
    seen, ids, result, rejected = set(), set(), [], []
    for n, r in enumerate(rows(args.input), 1):
        symptom = str(r.get(args.symptom) or r.get("symptom") or "").strip()
        cause = str(r.get(args.cause) or r.get("conclusion") or "").strip()
        key = tuple("".join(t.split()).casefold() for t in (symptom,cause))
        case_id = str(r.get("id") or f"K-{n:06d}")
        if not symptom or not cause or key in seen or case_id in ids:
            rejected.append(n)
            continue
        seen.add(key)
        ids.add(case_id)
        result.append(dict(id=case_id,symptom=symptom,conclusion=cause,category=r.get("category") or None))
    if not result:
        raise ValueError("没有有效记录，请检查列名")
    with args.output.open("x", encoding="utf-8") as out:
        for item in result:
            print(json.dumps(item, ensure_ascii=False),file=out)
    print(json.dumps(dict(accepted=len(result),skipped=len(rejected),skippedRecords=rejected)))

def api(route,data=None):
    body=None if data is None else json.dumps(data).encode()
    request=urllib.request.Request(("http://127.0.0.1:%d/api/" % int(os.getenv("AGENTDESK_TEST_PORT","8021")))+route,body,{"Content-Type":"application/json"})
    with urllib.request.urlopen(request,timeout=60) as response:
        return json.load(response)

def put(target, data):
    with tempfile.NamedTemporaryFile(dir=target.parent,delete=False) as tmp:
        tmp.write(data)
    os.replace(tmp.name,target)

def install(args):
    ws=args.workspace.resolve(strict=True)
    info=api("config")
    if Path(info["workspace"]).resolve()!=ws:
        raise ValueError("当前引擎不属于指定工作区")
    if any(j["state"] in ("running","queued","matched","received") for j in api("jobs")["jobs"]):
        raise ValueError("等待任务结束后再切换")
    if args.action=="rollback":
        source=args.input.resolve(strict=True)
        if source.parent!=ws/"site-backups":
            raise ValueError("请选择本工作区的备份目录")
        manifest=json.loads((source/"manifest.json").read_text(encoding="utf-8"))
        name=manifest["name"]
        data=(source/name).read_bytes() if manifest["exists"] else None
    else:
        name={"profile":"profile.json","knowledge":"history.jsonl","vectors":"vectors.json"}[args.kind]
        data=args.input.read_bytes()
    if name not in ("profile.json","history.jsonl","vectors.json"):
        raise ValueError("未知文件")
    if name=="history.jsonl" and info["config"]["historyFile"]!="history.jsonl":
        raise ValueError("目标程序使用自定义 historyFile，请先确认实际知识库路径")
    if data is not None:
        text=data.decode("utf-8-sig")
        data=text.encode()
        if name=="profile.json":
            api("studio",{"op":"validate","profile":json.loads(text)})
        elif name=="history.jsonl":
            cases=[json.loads(line) for line in text.splitlines() if line.strip()]
            if not cases or not all(all(isinstance(r.get(k),str) and r[k].strip() for k in ("id","symptom","conclusion")) for r in cases) or len({c["id"] for c in cases})!=len(cases):
                raise ValueError("请先通过 convert 清洗知识库")
        else:
            vectors=json.loads(text)
            dims={len(v) for v in vectors.values()}
            if len(dims)!=1 or not 2<=dims.pop()<=2048:
                raise ValueError("向量维度无效")
    target=ws/name
    print("工作区",ws,"目标",name,"写入字节数",len(data or b""))
    if not args.apply:
        print("仅检查。加 --apply 执行")
        return
    old=target.read_bytes() if target.exists() else None
    backup=ws/"site-backups"/datetime.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    backup.mkdir(parents=True)
    (backup/"manifest.json").write_text(json.dumps(dict(name=name,exists=old is not None)),encoding="utf-8")
    if old is not None:
        shutil.copy2(target,backup/name)
    print("备份目录",backup)
    def replace(value):
        if value is None:
            target.unlink(missing_ok=True)
        else:
            put(target,value)
    try:
        replace(data)
        if name!="profile.json":
            if name=="history.jsonl" and data is None and info["config"]["historyMode"]!="off":
                api("config",{"historyMode":"off"})
            api("history/reload",{})
        print("完成",api("history/stats"))
    except Exception:
        replace(old)
        api("config",{"historyMode":info["config"]["historyMode"]})
        api("history/reload",{})
        raise

if __name__=="__main__":
    cli=argparse.ArgumentParser()
    commands=cli.add_subparsers(dest="action",required=True)
    conv=commands.add_parser("convert")
    conv.add_argument("input",type=Path)
    conv.add_argument("output",type=Path)
    conv.add_argument("--symptom",default="现象描述")
    conv.add_argument("--cause",default="原因")
    for cmd in ("install","rollback"):
        p=commands.add_parser(cmd)
        p.add_argument("workspace",type=Path)
        if cmd=="install":
            p.add_argument("kind",choices=["knowledge","profile","vectors"])
        p.add_argument("input",type=Path)
        p.add_argument("--apply",action="store_true")
    args=cli.parse_args()
    convert(args) if args.action=="convert" else install(args)
