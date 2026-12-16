"""Package source, fixtures and a prebuilt Windows release. Run from a Git checkout."""
from pathlib import Path
import hashlib
import subprocess
import zipfile

root = Path(__file__).resolve().parents[1]
commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
out = root / "dist" / f"AgentDesk-20261216-evolution-{commit[:7]}-windows-x64.zip"
if out.exists():
    raise FileExistsError(f"Keep the original distribution: {out.name}")
subprocess.run(["git", "diff", "--quiet", "HEAD", "--"], cwd=root, check=True)
subprocess.run(["node", "examples/diagnosis-lab/build-html.mjs"], cwd=root, check=True)
out.parent.mkdir(exist_ok=True)
exe = root / "src-tauri/target/release/agentdesk.exe"
paths = subprocess.check_output(
    ["git", "ls-files", "--cached", "-z"], cwd=root
).decode().split("\0")
lab = "AgentDesk-Diagnosis-Lab.html"
files = {"bin/AgentDesk.exe": exe, lab: root / "dist" / lab}
for name in paths:
    source = root / name
    if not source.is_file() or name.startswith(("eval/runs/", "dist/", "screenshots/current/desktop-notify-live-full")):
        continue
    if source.is_symlink() or source.suffix.lower() in {".db", ".sqlite", ".sqlite3", ".pem", ".key", ".pfx"} or source.name.startswith(".env"):
        raise ValueError(name)
    files[name] = source
    if name.startswith("eval/data/site/"):
        files["bin/"+name]=source
    if name.startswith("skills/") or name in ("scripts/acp-bridge.mjs","scripts/evaluation.py"):
        files["bin/" + name] = source
for name in ("docs/evolution-handoff.md", "src-tauri/src/engine/evolution.rs", "src-tauri/Cargo.lock", "package-lock.json", "eval/data/site/debug.log", "START-HERE.md", "docs/ui-elements.csv"):
    assert name in files, name
lines = []
with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
    build = (f"AgentDesk Windows x64\nhttps://github.com/STYTY/agentdesk/commit/{commit}\n"
             f"Start: START-HERE.md\nReview: docs/evolution-handoff.md\nOffline demos: {lab}\n").encode()
    archive.writestr("BUILD.txt", build)
    lines.append(hashlib.sha256(build).hexdigest() + "  BUILD.txt")
    for name, source in sorted(files.items()):
        data = source.read_bytes()
        archive.writestr(name, data)
        lines.append(hashlib.sha256(data).hexdigest() + "  " + name)
    archive.writestr("SHA256SUMS.txt", "\n".join(lines) + "\n")
with zipfile.ZipFile(out) as archive:
    assert archive.testzip() is None
digest = hashlib.sha256(out.read_bytes()).hexdigest()
out.with_suffix(".zip.sha256").write_text(digest+"  "+out.name+"\n", encoding="ascii")
print(out, out.stat().st_size, len(lines), digest)
