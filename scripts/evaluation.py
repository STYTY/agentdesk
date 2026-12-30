"""AgentDesk evaluation worker and CLI. Python 3.10+, standard library only."""
import argparse
import concurrent.futures
import hashlib
import json
import math
import os
import platform
import re
import secrets
import shutil
import statistics
import sys
import threading
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULTS = {"latency":15, "memory":20, "tokens":20, "accuracy":0}
BASE = "http://127.0.0.1:%d/api/" % int(os.getenv("AGENTDESK_TEST_PORT", "8021"))
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def api(route, body=None):
    req = urllib.request.Request(BASE+route, None if body is None else json.dumps(body).encode(),
                                 {"Content-Type":"application/json"})
    with opener.open(req, timeout=90) as res:
        return json.load(res)

def check(ok, msg):
    if not ok:
        raise ValueError(msg)

def dump(v):
    return json.dumps(v, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(",",":"))

def digest(v):
    return hashlib.sha256(dump(v).encode()).hexdigest()

def read(f):
    return json.loads(f.read_text(encoding="utf-8-sig"))

def write(f, v):
    tmp = f.with_suffix("."+secrets.token_hex(6)+".tmp")
    tmp.write_text(dump(v),encoding="utf8")
    for attempt in range(10):
        try:
            tmp.replace(f)
            return
        except PermissionError:
            if attempt==9: raise
            time.sleep(.025*(attempt+1))

def filename(folder, name):
    check(isinstance(name,str) and re.fullmatch("[a-z0-9-]{8,80}",name), "报告或数据集 ID 无效")
    path=folder/(name+".json")
    check(path.resolve().parent==folder.resolve(),"非法目录")
    return path

def sha(f):
    h=hashlib.sha256()
    with f.open("rb") as stream:
        while part:=stream.read(1024*1024):
            if (home/"cancel").exists():
                raise ValueError("已停止")
            h.update(part)
    return h.hexdigest()

def local(name):
    check(isinstance(name,str) and name and not any(c in name for c in "\\:") and
          not name.startswith("/") and all(x not in ("..",".","") for x in name.split("/")),"仅允许 logs 下相对路径")
    path=(logs/name).resolve()
    check(path.is_relative_to(logs.resolve()) and path.is_file(),"附件不可用 "+name)
    return path

def fingerprint(rows):
    files={}
    def add(name):
        if name not in files:
            files[name]=sha(local(name))
    for row in rows:
        for name in row["files"]:
            add(name)
            if name.endswith(".agentdesk.json"):
                for item in read(local(name))["files"]:
                    add((Path(name).parent/item["path"]).as_posix())
    return digest([rows,files])

def sample():
    folder=logs/"evaluation-demo-v1"
    folder.mkdir(exist_ok=True)
    check(folder.resolve().is_relative_to(logs.resolve()),"样例目录无效")
    for src in (ROOT/"eval/data/site").glob("*.log"):
        dst=folder/src.name
        if not dst.exists():
            with dst.open("xb") as out, src.open("rb") as inp:
                shutil.copyfileobj(inp,out)
        check(sha(local("evaluation-demo-v1/"+src.name))==sha(src),"样例文件已被修改")
    return [
      {"id":"boot-01","category":"启动","question":"启动失败 device=A17 request_id=R1",
       "files":["evaluation-demo-v1/"+x+".log" for x in ("debug","ops","fs","fault","runtime","blackbox","alert")],
       "critical":True,"expected":{"acceptableCauses":["EACCES","文件访问受限"],"requiredEvidence":["EACCES","open failed"],
       "forbiddenDevice":"B03","forbiddenBrief":["A17","EACCES",".log","/cfg/"],"sources":["debug","filesystem","ops","alert","runtime","fault","blackbox"]}},
      {"id":"fs-02","category":"文件系统","question":"配置读取失败 EACCES device=A17","files":["evaluation-demo-v1/fs.log"],
       "expected":{"acceptableCauses":["EACCES","文件访问受限"],"requiredEvidence":["EACCES"],"knowledge":["配置访问被拒"]}},
      {"id":"normal-03","category":"正常","question":"核查设备 device=A17","files":["evaluation-demo-v1/runtime.log"],
       "expected":{"negative":True,"forbiddenBrief":["A17","runtime.log"]}}]

def freeze(b):
    raw=b.get("cases")
    if b.get("demo") is True:
        rows=sample()
    elif isinstance(raw,str):
        rows=[json.loads(line) for line in raw.lstrip("\ufeff").splitlines() if line.strip()]
    else:
        rows=raw
    check(isinstance(rows,list) and 0<len(rows)<=2000,"需要 1 至 2000 条用例")
    ids=set()
    for r in rows:
        check(isinstance(r,dict) and all(isinstance(r.get(k),str) and r[k].strip() for k in ("id","question")),"缺少 ID 或问题")
        check(r["id"] not in ids and len(r["id"])<=100,"重复或过长 ID")
        ids.add(r["id"])
        check(isinstance(r.get("category","未分组"),str),"分类必须为文本")
        check(isinstance(r.get("files"),list) and len(r["files"])<=16,"files 需要数组，单例最多 16 项")
        exp=r["expected"]
        check(isinstance(exp,dict) and (exp.get("negative") is True or exp.get("acceptableCauses")),"需要可接受原因或明确负例")
        check(set(exp)<=set("acceptableCauses requiredEvidence forbiddenDevice forbiddenBrief knowledge sources negative".split()),"存在未支持的评分字段")
        for key in ("acceptableCauses","requiredEvidence","forbiddenBrief","knowledge","sources"):
            check(isinstance(exp.get(key,[]),list) and all(isinstance(x,str) and x.strip() for x in exp.get(key,[])),"期望值需为非空字符串数组")
        check(isinstance(exp.get("negative",False),bool) and isinstance(r.get("critical",False),bool),"布尔字段格式无效")
        check(not (exp.get("negative") and exp.get("acceptableCauses")),"负例不能同时设置正确原因")
        check("forbiddenDevice" not in exp or isinstance(exp["forbiddenDevice"],str) and exp["forbiddenDevice"].strip(),"设备格式无效")
    key=fingerprint(rows)
    path=filename(sets,key)
    meta={"id":key,"name":str(b.get("name") or "现场样例")[:80],"count":len(rows),"at":int(time.time()*1000)}
    if not path.exists():
        write(path,{"meta":meta,"cases":rows})
    return read(path)["meta"]

def percentile(values,p=.95):
    a=sorted(v for v in values if isinstance(v,(float,int)))
    return round(a[math.ceil(len(a)*p)-1],2) if a else None

def pct(values):
    values=[v for v in values if v is not None]
    return round(100*statistics.mean(values),2) if values else None

class Monitor:
    """Sample only the engine process, never the private contents of its memory."""
    def __init__(self,pid):
        self.stop=threading.Event()
        self.samples=[]
        self.pid=pid

    def run(self):
        if os.name!="nt" or not self.pid:
            return
        import ctypes as c
        k=c.WinDLL("kernel32")
        k.OpenProcess.restype=c.c_void_p
        handle=c.c_void_p(k.OpenProcess(0x410,False,self.pid))
        if not handle:
            return
        class Memory(c.Structure):
            _fields_=[("size",c.c_uint32),("faults",c.c_uint32),("peak",c.c_size_t),("rss",c.c_size_t),("rest",c.c_size_t*6)]
        try:
            mem=Memory()
            mem.size=c.sizeof(mem)
            ticks=(c.c_uint64*4)()
            io=(c.c_uint64*6)()
            while True:
                if not (c.windll.psapi.GetProcessMemoryInfo(handle,c.byref(mem),mem.size) and
                    k.GetProcessTimes(handle,*[c.byref(ticks,i*8) for i in range(4)]) and k.GetProcessIoCounters(handle,io)):
                    break
                self.samples.append((time.monotonic(),mem.rss,(ticks[2]+ticks[3])/1e7,io[3],io[4]))
                if self.stop.wait(.1):
                    break
        finally:
            k.CloseHandle(handle)

    def result(self):
        if len(self.samples)<2:
            return {}
        a,b=self.samples[0],self.samples[-1]
        return dict(peakMiB=round(max(x[1] for x in self.samples)/1048576,2),
                    rssDeltaMiB=round((b[1]-a[1])/1048576,2),
                    cpuPct=round(100*(b[2]-a[2])/(b[0]-a[0])/(os.cpu_count() or 1),2),
                    readMiB=round((b[3]-a[3])/1048576,2),writeMiB=round((b[4]-a[4])/1048576,2))

def evaluate(case, repeat, mode, stop):
    exp=case["expected"]
    def canceled():
        return stop.is_set() or (home/"cancel").exists()
    check(not canceled(),"已停止")
    rank=rag_ms=None
    if exp.get("knowledge"):
        start=time.monotonic()
        result=api("studio",{"op":"search","text":case["question"]})
        if result["count"]:
            rank=next((i for i,h in enumerate(result["hits"],1) if h["conclusion"] in exp["knowledge"]),0)
            rag_ms=round((time.monotonic()-start)*1000,2)
    check(api("health")["mode"]==mode,"评测中引擎模式发生改变")
    start=time.monotonic()
    jid=api("manual",{"text":case["question"],"files":case["files"]})["id"]
    try:
        while True:
            check(not canceled(),"已停止")
            check(time.monotonic()-start<900,"任务超时")
            response=api("jobs/"+jid)
            job=response["job"]
            if job["state"] in ("done","failed","blocked","canceled"):
                break
            time.sleep(.15)
    except Exception:
        try:
            api("jobs/"+jid+"/cancel",{})
        finally:
            raise
    report=job.get("report") or {}
    perf=report.get("performance") or {}
    evidence=report.get("evidence",[])
    brief=response.get("brief","")
    verdict=job.get("verdict") or ""
    reasons=[]
    safety=[]
    ok=job["state"]=="done"
    if not ok:
        reasons.append("任务未完成")
    if report.get("unreadable"):
        reasons.append("存在缺失产物")
    if exp.get("negative"):
        correct=ok and not report.get("findings") and not report.get("agent") and not any(e["abnormal"] for e in evidence) and "暂未确认" in brief
    else:
        correct=ok and any(c.casefold() in verdict.casefold() for c in exp["acceptableCauses"])
    if not correct:
        reasons.append("正常样例误报或未完成" if exp.get("negative") else "未匹配预期原因")
    ev=[any(word in e["text"] for e in evidence) for word in exp.get("requiredEvidence",[])]
    sources=[any(e["source"]==src for e in evidence) for src in exp.get("sources",[])]
    if False in ev: reasons.append("遗漏关键证据")
    if False in sources: reasons.append("遗漏日志来源")
    if exp.get("forbiddenDevice") and any(e["device"]==exp["forbiddenDevice"] for e in evidence):
        safety.append("跨设备误关联")
    if exp.get("forbiddenBrief") and (not brief or any(x.casefold() in brief.casefold() for x in exp["forbiddenBrief"])):
        safety.append("简报违规或缺失")
    if rank==0: reasons.append("知识前十未命中")
    tokens=sum(job.get("tokens",{}).values()) or None
    return dict(id=case["id"],category=case.get("category","未分组"),repeat=repeat,job=jid,
        critical=case.get("critical",False),negative=exp.get("negative",False),
        completed=ok,correct=correct,passed=not (reasons or safety),reasons=reasons+safety,safety=safety,
        evidence=pct(ev),sources=pct(sources),rank=rank,ragMs=rag_ms,
        retrievalExpected=bool(exp.get("knowledge")),agentValid=bool(report.get("agent")) if mode in ("opencode","gateway") and case["files"] else None,
        ttd=job.get("durationMs"),ttfi=job.get("ttfiMs"),queueMs=max(0,(job.get("startedAt") or job["createdAt"])-job["createdAt"]),
        toolCalls=sum(e.get("type")=="tool_call" and e.get("source")=="agent" for e in response["events"]) if mode in ("opencode","gateway") else None,
        tokens=tokens,cost=job.get("costUsd") or None,answerHash=digest(verdict),**perf)

def summarize(rows):
    get=lambda k:[r.get(k) for r in rows if r.get(k)!=None]
    by={}
    for row in rows:
        by.setdefault(row["id"],set()).add(row["answerHash"])
    ranks=get("rank")
    s=dict(count=len(rows),accuracy=pct(get("correct")),completion=pct(get("completed")),passRate=pct(get("passed")),
           safety=sum(bool(r["safety"]) for r in rows),critical=sum(r["critical"] and not r["passed"] for r in rows),
           falsePositive=pct([not r["correct"] for r in rows if r["negative"] and r["completed"]]),
           ragSamples=len(ranks),ragMissing=sum(get("retrievalExpected"))-len(ranks),agentValid=pct(get("agentValid")),
           stable=pct([len(x)==1 for x in by.values()]) if len(rows)>len(by) else None)
    for k in (1,3,5):
        s["top"+str(k)]=pct([0<rank<=k for rank in ranks])
    if ranks:
        s["mrr"]=round(statistics.mean(1/r if r else 0 for r in ranks),4)
    for key in ("evidence","sources","tokens","cost","toolCalls"):
        s[key]=round(statistics.mean(get(key)),5) if get(key) else None
    for key in ("ttd","ttfi","queueMs","scanMs","parseMs","agentMs","ragMs"):
        for p in (50,95,99):
            s[key+str(p)]=percentile(get(key),p/100)
    if sum(get("files")):
        s["cacheRate"]=round(100*sum(get("cacheHits"))/sum(get("files")),2)
    if sum(get("scanMs")) and not sum(get("cacheHits")):
        s["scanMiBs"]=round(sum(get("bytes"))/1048576/(sum(get("scanMs"))/1000),2)
    return s

def environment():
    cfg=api("config")["config"]
    catalog=api("studio",{"op":"catalog"})
    h=Path(cfg["historyFile"])
    if not h.is_absolute(): h=ws/h
    mode=api("health")["mode"]
    return dict(mode=mode,system=platform.system(),arch=platform.machine(),cores=os.cpu_count(),
                build=sha(exe) if exe and exe.is_file() else None,
                config=digest(cfg),profile=digest(catalog["profile"]),skills=digest(catalog["skills"]),
                reviews=digest(catalog["reviews"]),history=sha(h) if h.is_file() else None,
                vectors=sha(ws/"vectors.json") if (ws/"vectors.json").is_file() else None,
                historyMode=cfg.get("historyMode"),indexed=catalog["count"])

def run(b):
    key=b["dataset"]
    frozen=read(filename(sets,key))
    cases=frozen["cases"]
    check(fingerprint(cases)==key,"数据或文件发生变化，请重新冻结")
    before=environment()
    check(before["mode"]=="skill" or b.get("allowAgent") is True,"需明确允许当前 ACP 模型和工具运行")
    workers=int(b.get("workers",1))
    repeats=int(b.get("repeats",1))
    check(1<=workers<=8 and 1<=repeats<=20 and len(cases)*repeats<=5000,"并发 1–8，重复 1–20，总数最多 5000")
    total=len(cases)*repeats
    label=str(b.get("label","")).strip()[:100]
    check(label,"请填写版本标识")
    run_id=str(int(time.time()*1000))+"-"+secrets.token_hex(4)
    progress=lambda n:write(home/"progress.json",dict(done=n,total=total,id=run_id))
    progress(0)
    mon=Monitor(pid)
    thread=threading.Thread(target=mon.run,daemon=True)
    thread.start()
    started=time.monotonic()
    rows=[]
    stop=threading.Event()
    try:
        with concurrent.futures.ThreadPoolExecutor(workers) as pool:
            try:
                for i in range(repeats):
                    for j in range(0,len(cases),workers):
                        tasks=[pool.submit(evaluate,c,i+1,before["mode"],stop) for c in cases[j:j+workers]]
                        for future in tasks:
                            rows.append(future.result())
                            progress(len(rows))
            except Exception:
                stop.set()
                raise
    finally:
        mon.stop.set()
        thread.join(2)
    elapsed=time.monotonic()-started
    check(fingerprint(cases)==key and environment()==before,"运行中数据、引擎或配置改变，本轮无效")
    stats=summarize(rows)
    stats.update(mon.result())
    stats.update(wallMs=round(elapsed*1000),perMinute=round(60*len(rows)/elapsed,2))
    for k in ("routeMs","frameP95","longTasks","layoutIssues","scrollFps"):
        v=b.get("browser",{}).get(k)
        if isinstance(v,(int,float)) and math.isfinite(v) and v>=0:
            stats[k]=round(v,2)
    meta=dict(id=run_id,label=label,at=int(time.time()*1000),dataset=key,workers=workers,repeats=repeats)
    report=dict(schema=1,meta=meta,environment=before,stats=stats,rows=rows,
                categories={k:summarize([r for r in rows if r["category"]==k]) for k in sorted(set(r["category"] for r in rows))})
    report["checksum"]=digest(report)
    write(filename(runs,run_id),report)
    return meta

def report(name):
    r=read(filename(runs,name))
    check(r.get("checksum")==digest({k:v for k,v in r.items() if k!="checksum"}) and r["meta"]["id"]==name,"报告校验失败")
    return r

def compare(b):
    a,c=report(b["before"]),report(b["after"])
    check(a["meta"]["id"]!=c["meta"]["id"],"请选择两次不同运行")
    for key in ("dataset","workers","repeats"):
        check(a["meta"][key]==c["meta"][key],"数据集、并发或重复次数不同，不可比较")
    ids=lambda x:[(r["id"],r["repeat"]) for r in x["rows"]]
    check(ids(a)==ids(c) and ids(a),"用例不一致")
    limits={**DEFAULTS,**b.get("limits",{})}
    check(set(limits)==set(DEFAULTS) and all(type(v) in (int,float) and 0<=v<=500 for v in limits.values()),"门禁参数无效")
    hard=[]
    alerts=[]
    diff=[]
    for old,new in zip(a["rows"],c["rows"]):
        issues=list(new["reasons"])
        for k in ("correct","passed","evidence","sources","agentValid"):
            if old.get(k)!=None and (new.get(k)==None or new[k]<old[k]):
                issues.append(k+" 退化")
        if old["rank"] and (not new["rank"] or new["rank"]>old["rank"]):
            issues.append("召回排名退化")
        if new.get("human") in ("wrong_root","false_positive"):issues.append("人工判定错误")
        if old.get("human")=="true_positive" and new.get("human")!="true_positive":issues.append("人工复核退化或缺失")
        if new["critical"] and issues: hard.append(new["id"]+" 核心用例未达标")
        if issues:diff.append(dict(id=new["id"],repeat=new["repeat"],job=new["job"],issues=issues))
    x,y=a["stats"],c["stats"]
    if x.get("humanCount")!=y.get("humanCount"):alerts.append("人工标注数量不同")
    if y["safety"]:hard.append("跨设备或对外简报违规")
    if y["completion"]<100: hard.append("任务未全部完成")
    if x.get("cacheRate")!=None and y.get("cacheRate")!=None and abs(x["cacheRate"]-y["cacheRate"])>20:alerts.append("缓存冷热差异超过 20 个百分点，需同条件复测")
    if diff:alerts.append("存在未达标或退化案例")
    if y["ragMissing"]:alerts.append("存在应测但未加载的知识检索")
    for k in ("humanAccuracy","accuracy","evidence","sources","top1","top3","agentValid","stable","completion"):
        if x.get(k)!=None and (y.get(k)==None or y[k]<x[k]-(limits["accuracy"] if k=="accuracy" else 0)):
            alerts.append(k+" 下降或缺失")
    for key,limit in (("ttd95","latency"),("ttfi95","latency"),("peakMiB","memory"),("tokens","tokens"),("frameP95","latency"),("ragMs95","latency")):
        if x.get(key)!=None and (y.get(key)==None or y[key]>x[key]*(1+limits[limit]/100)):
            alerts.append(key+" 超限或缺失")
    if y.get("layoutIssues"):alerts.append("页面几何异常")
    if any(a["environment"][k]!=c["environment"][k] for k in ("system","arch","cores")):alerts.append("机器环境不一致")
    result=dict(before=b["before"],after=b["after"],limits=limits,blocked=hard,review=alerts,diff=diff,
                status="阻断" if hard else "复核" if alerts else "通过",at=int(time.time()*1000))
    write(home/"comparisons"/(str(result["at"])+"-"+secrets.token_hex(4)+".json"),result)
    return result

def review(b):
    # Immutable derivative: repeated comparisons retain the old decision and raw measurements.
    r=report(b["id"])
    check(b["label"] in ("true_positive","false_positive","wrong_root"),"标注无效")
    row=next((x for x in r["rows"] if x["job"]==b["job"]),None)
    check(row is not None,"任务不属于此报告")
    row["human"]=b["label"]
    labels=[x["human"] for x in r["rows"] if "human" in x]
    r["stats"]["humanCount"]=len(labels)
    r["stats"]["humanAccuracy"]=pct([x=="true_positive" for x in labels])
    meta=r["meta"]
    meta["parent"]=meta["id"]
    meta["id"]=str(int(time.time()*1000))+"-"+secrets.token_hex(4)
    meta["at"]=int(time.time()*1000)
    meta["label"]=meta["label"].split(" · 复核 ")[0]+" · 复核 "+str(len(labels))
    r.pop("checksum")
    r["checksum"]=digest(r)
    write(filename(runs,meta["id"]),r)
    return meta

def dispatch(b):
    action=b["op"]
    if action=="catalog":
        return dict(datasets=[read(f)["meta"] for f in sets.glob("*.json")],
                    runs=[read(f)["meta"] for f in sorted(runs.glob("*.json"),reverse=True)],
                    mode=api("health")["mode"],defaults=DEFAULTS)
    if action=="freeze":return freeze(b)
    if action=="start":return run(b)
    if action=="report":return report(b["id"])
    if action=="compare":return compare(b)
    if action=="review":return review(b)
    raise ValueError("未知评测操作")

if __name__=="__main__":
    try:
        if sys.argv[1:2]==["--worker"]:
            ws=Path(sys.argv[2]).resolve()
            pid=int(sys.argv[3])
            exe=Path(sys.argv[4])
            req=json.load(sys.stdin)
        else:
            cli=argparse.ArgumentParser()
            cli.add_argument("request",type=Path,help="JSON request for local evaluation API")
            req=read(cli.parse_args().request)
            result=api("evaluation",req)
            if req["op"] in ("start","freeze"):
                while True:
                    state=api("evaluation",{"op":"status"})["state"]
                    if not state["busy"]:break
                    time.sleep(.5)
                check(not state.get("error"),state.get("error"))
                result=state["result"]
            print(dump(result))
            sys.exit({"阻断":2,"复核":3}.get(result.get("status"),0))
        check(Path(api("config")["workspace"]).resolve()==ws,"工作区不一致")
        logs=ws/"logs"
        home=ws/"evaluation"
        sets=home/"datasets"
        runs=home/"runs"
        for folder in (sets,runs,home/"comparisons"):
            folder.mkdir(exist_ok=True,parents=True)
        print(dump(dispatch(req)))
    except Exception as e:
        print(dump({"error":str(e)[:350]}))
        sys.exit(1)
