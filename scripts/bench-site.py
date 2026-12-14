"""Isolated synthetic desktop engine load test. No production workspace is opened."""
import argparse
import json
import math
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import tempfile
import time
import urllib.request

root = Path(__file__).resolve().parents[1]
cli = argparse.ArgumentParser()
cli.add_argument("--jobs", type=int, default=10000)
cli.add_argument("--rounds", type=int, default=30)
cli.add_argument("--minutes", type=float, default=0)
args = cli.parse_args()
assert 100 <= args.jobs <= 100000 and args.rounds > 0 and args.minutes >= 0
exe = next(p for p in [root/"bin/AgentDesk.exe",root/"src-tauri/target/release/agentdesk.exe"] if p.exists())
with socket.socket() as s:
    s.bind(("127.0.0.1",8021))

def api(route,body=None):
    req=urllib.request.Request("http://127.0.0.1:8021/api/"+route,
        None if body is None else json.dumps(body).encode(),{"Content-Type":"application/json"})
    with urllib.request.urlopen(req,timeout=90) as res:
        return json.load(res)

with tempfile.TemporaryDirectory(prefix="agentdesk-bench-") as folder:
    ws=Path(folder)
    process=subprocess.Popen([exe,"--headless"],cwd=root,env={**os.environ,
        "AGENTDESK_WORKSPACE":folder,"AGENTDESK_SKILLS_DIR":str(root/"skills")},
        creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
    try:
        for _ in range(100):
            try:
                assert Path(api("config")["workspace"]).resolve()==ws.resolve()
                break
            except OSError:
                time.sleep(.1)
        else:
            raise RuntimeError("引擎未就绪")
        api("config",{"agentMode":"skill","historyMode":"off"})
        jid=api("manual",{"text":"bench sample"})["id"]
        for _ in range(200):
            job=api("jobs/"+jid)["job"]
            if job["state"]=="done":
                break
            time.sleep(.1)
        assert job["state"]=="done"
        def rows():
            for i in range(1,args.jobs):
                job.update(id=f"BENCH-{i:06d}",createdAt=job["createdAt"]-1,
                    question=f"synthetic request {i}",report={"sample":"x"*4096})
                yield job["id"],job["createdAt"],job["state"],json.dumps(job)
        db=sqlite3.connect(ws/"agentdesk.db")
        with db:
            db.executemany("INSERT INTO jobs(id,created_at,state,data) VALUES (?,?,?,?)", rows())
        db.close()
        data=[]
        deadline=time.monotonic()+args.minutes*60
        while len(data)<args.rounds or time.monotonic()<deadline:
            offset=(len(data)*50)%(args.jobs//50*50)
            start=time.perf_counter()
            page=api(f"jobs?limit=50&offset={offset}")
            data.append((time.perf_counter()-start)*1000)
            assert page["total"]==args.jobs and len(page["jobs"])==50
            assert all("report" not in row for row in page["jobs"])
            if len(data)%25==0:
                assert api("metrics?range=7d")["totals"]["triggers"]==args.jobs
            if args.minutes:
                time.sleep(.1)
        start=time.perf_counter()
        assert api("jobs?limit=50&q=BENCH-000099")["total"]==1
        print(json.dumps(dict(jobs=args.jobs,rounds=len(data),pageP95Ms=round(sorted(data)[math.ceil(.95*len(data))-1],2),
                              searchMs=round((time.perf_counter()-start)*1000,2))))
    finally:
        process.terminate()
        process.wait(timeout=10)
