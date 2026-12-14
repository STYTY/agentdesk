"""Publish a v1 manifest for a completed directory of parsed text logs."""
import argparse
import json
import re
from pathlib import Path

root=Path(__file__).resolve().parents[1]
cli=argparse.ArgumentParser()
cli.add_argument("directory", type=Path)
cli.add_argument("--package-id",required=True)
cli.add_argument("--parser-version",required=True)
cli.add_argument("--profile",type=Path,default=root/"profiles/default/profile.json")
cli.add_argument("--apply",action="store_true")
args=cli.parse_args()
folder=args.directory.resolve(strict=True)
if not folder.is_dir() or not args.package_id.strip() or not args.parser_version.strip():
    raise ValueError("需要解析产物目录、原包标识和解析器版本")
profile=json.loads(args.profile.read_text(encoding="utf-8-sig"))
rules={k:re.compile(v) for k,v in profile["sources"].items()}
files=[]
errors=[]
for path in sorted(folder.rglob("*")):
    if not path.is_file() or path.suffix.lower() not in (".log",".txt",".jsonl"):
        continue
    name=path.relative_to(folder).as_posix()
    if path.is_symlink() or not path.resolve().is_relative_to(folder):
        raise ValueError("不接受目录外文件")
    kinds=[k for k,v in rules.items() if v.search(path.name)]
    if len(kinds)!=1:
        errors.append("来源不唯一或未识别 "+name)
        continue
    files.append({"path":name,"source":kinds[0]})
if not 1<=len(files)<=1024:
    raise ValueError("清单必须含 1 到 1024 个有效产物")
manifest=dict(version=1,packageId=args.package_id,parserVersion=args.parser_version,
              status="partial" if errors else "ready",files=files,errors=errors)
data=json.dumps(manifest,ensure_ascii=False,indent=2)
if len(data.encode())>1024*1024:
    raise ValueError("清单超过 1 MiB")
print(data)
if args.apply:
    target=folder/"index.agentdesk.json"
    if target.exists():
        raise FileExistsError("请使用独立的新产物目录，保留旧清单")
    pending=folder/"index.agentdesk.pending"
    with pending.open("x",encoding="utf-8") as output:
        output.write(data)
    pending.rename(target)
