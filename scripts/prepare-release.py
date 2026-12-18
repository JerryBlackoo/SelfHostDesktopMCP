"""Build a local, immutable candidate source archive without credentials or runtime state."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import stat
import subprocess
import tarfile

ROOT = Path(__file__).resolve().parents[1]
DIRS = {"agent", "apps", "deploy", "docs", "gateway", "lib", "scripts", "test"}
FILES = {".gitignore", "LICENSE", "README.md", "package.json", "package-lock.json"}

def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args])

def allowed(name):
    parts = PurePosixPath(name).parts
    if not parts or any(p in (".", "..", "node_modules", "secrets", "__pycache__") for p in parts):
        return False
    if any(p.startswith(".env") or p.endswith((".db", ".db-wal", ".db-shm", ".pem", ".key", ".sqlite", ".sqlite3")) for p in parts):
        return False
    return name in FILES or (parts[0] in DIRS and len(parts) > 1)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--include", action="append", default=[], help="Explicit reviewed untracked source file")
    args = parser.parse_args()
    target = args.output.resolve()
    if target.is_relative_to(ROOT):
        parser.error("Output must be outside the repository")
    tracked = set(os.fsdecode(p) for p in git("ls-files", "-z").split(b"\0") if p)
    untracked = set(os.fsdecode(p) for p in git("ls-files", "--others", "--exclude-standard", "-z").split(b"\0") if p)
    if set(args.include) != untracked:
        parser.error("Explicit --include arguments must match all untracked files; review them first")
    names = sorted(tracked | set(args.include))
    entries = []
    for name in names:
        if not allowed(name):
            parser.error("Unapproved release path: " + name)
        src = ROOT / name
        if src.is_symlink() or not src.resolve().is_relative_to(ROOT) or not src.is_file():
            parser.error("Missing or unsafe source path: " + name)
        raw = src.read_bytes()
        mode = 0o755 if src.stat().st_mode & stat.S_IXUSR else 0o644
        entries.append((name, raw, mode))
    manifest = {"format":1,"base_revision":git("rev-parse","HEAD").decode().strip(),
                "branch":git("rev-parse","--abbrev-ref","HEAD").decode().strip(),
                "source_state":"working-tree-candidate", "files":[
                    {"path":name,"bytes":len(raw),"sha256":hashlib.sha256(raw).hexdigest(),"mode":mode}
                    for name,raw,mode in entries]}
    data = json.dumps(manifest, indent=2, sort_keys=True).encode()+b"\n"
    os.umask(0o077)
    with target.open("xb") as out:
        with tarfile.open(fileobj=out,mode="w:gz") as archive:
            for name,raw,mode in entries+[("RELEASE-MANIFEST.json",data,0o644)]:
                info=tarfile.TarInfo(name)
                info.size=len(raw); info.mode=mode; info.mtime=0
                archive.addfile(info,io.BytesIO(raw))
    # Read the actual artifact back, not just source files.
    with tarfile.open(target,"r:gz") as archive:
        assert set(archive.getnames()) == set(names) | {"RELEASE-MANIFEST.json"}
        for row in manifest["files"]:
            raw=archive.extractfile(row["path"]).read()
            assert hashlib.sha256(raw).hexdigest()==row["sha256"]
    print(json.dumps({"archive":str(target),"files":len(entries),
        "sha256":hashlib.sha256(target.read_bytes()).hexdigest(),
        "base_revision":manifest["base_revision"]}))

if __name__ == "__main__":
    main()
