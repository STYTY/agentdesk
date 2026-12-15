"""Offline regression gate. Run with the desktop app closed."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import time

root = Path(__file__).resolve().parents[1]
cli = argparse.ArgumentParser()
cli.add_argument("--out", type=Path, required=True)
cli.add_argument("--baseline", type=Path)
cli.add_argument("--jobs", type=int, default=10000)
cli.add_argument("--rounds", type=int, default=100)
cli.add_argument("--minutes", type=int, default=0)
cli.add_argument("--ui", action="store_true")
cli.add_argument("--gib", action="store_true")
args = cli.parse_args()
if args.out.exists():
    cli.error("输出文件已存在，请保留原始结果，选择新文件名")
if not (100 <= args.jobs <= 100000 and args.rounds > 0 and args.minutes >= 0):
    cli.error("任务数范围 100..100000，轮数需为正，时长不能为负")
plan = {k: v for k, v in vars(args).items() if k not in ("out", "baseline")}
old = json.loads(args.baseline.read_text(encoding="utf8")) if args.baseline else None
if old is not None and (old.get("plan") != plan or old.get("blocked") != []):
    cli.error("基线未通过或测试计划不同")
exe = root/"bin/AgentDesk.exe"
if not exe.exists():
    exe = root/"src-tauri/target/release/agentdesk.exe"
env = dict(os.environ, AGENTDESK_EXE=str(exe), AUDIT="1", PYTHONUTF8="1")
env.pop("AGENTDESK_LARGE_MIB", None)
if args.gib:
    env["AGENTDESK_LARGE_MIB"] = "1024"
blocked, review = [], []
report = dict(plan=plan, blocked=blocked, review=review, at=int(time.time()),
              host=[platform.platform(), platform.machine(), os.cpu_count()],
              executable=hashlib.sha256(exe.read_bytes()).hexdigest())

def run(*cmd):
    print(">", *cmd, flush=True)
    proc = subprocess.run(cmd, cwd=root, env=env, stdout=subprocess.PIPE, encoding="utf8")
    print(proc.stdout, flush=True)
    proc.check_returncode()
    return proc.stdout

stage = "doctor"
try:
    run("node", "scripts/site.mjs", "doctor")
    stage = "verify"
    output = run("node", "scripts/site.mjs", "verify")
    report["tests"] = len(re.findall(r"^PASS ", output, re.M))
    if report["tests"] < 26 + int(args.gib):
        raise ValueError("回放数不足")
    stage = "bench"
    data = run(sys.executable, "scripts/bench-site.py", "--jobs", str(args.jobs),
               "--rounds", str(args.rounds), "--minutes", str(args.minutes))
    report["bench"] = json.loads(data)
    if args.ui:
        stage = "ui"
        folder = Path(run("node", "scripts/verify-ui.mjs").splitlines()[0])
        audit = folder/"audit.json"
        run(sys.executable, "scripts/ui-report.py", str(audit), str(folder/"elements.csv"))
        report["views"] = len(json.loads(audit.read_text(encoding="utf8")))
    if old is not None:
        stage = "compare"
        report["baseline"] = hashlib.sha256(args.baseline.read_bytes()).hexdigest()
        if old["host"] != report["host"]:
            review.append("机器环境变化")
        if old["tests"] > report["tests"] or old.get("views", 0) > report.get("views", 0):
            blocked.append("覆盖减少")
        for key in ("pageP95Ms", "searchMs"):
            if report["bench"][key] > old["bench"][key]*1.15:
                review.append(key+" 增长超过 15%")
except Exception as error:
    print(error, file=sys.stderr)
    blocked.append(stage)
report["status"] = "阻断" if blocked else "复核" if review else "通过"
with args.out.open("x", encoding="utf8") as stream:
    json.dump(report, stream, ensure_ascii=False, indent=2)
print(report["status"], blocked, review)
sys.exit(2 if blocked else 3 if review else 0)
