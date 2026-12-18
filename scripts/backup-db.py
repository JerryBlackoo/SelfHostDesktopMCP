"""Make an exclusive, consistent SQLite backup; do not mutate the source."""
import argparse
import os
from pathlib import Path
import sqlite3

def backup(source, target):
    source = source.resolve(strict=True)
    if not source.is_file():
        raise ValueError("Source is not a file")
    os.umask(0o077)
    # Reserve the destination without following a symlink or overwriting a file.
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.close(fd)
    try:
        src = sqlite3.connect(source.as_uri()+"?mode=ro", uri=True, timeout=5)
        try:
            dst = sqlite3.connect(target)
            try:
                src.backup(dst)
                if dst.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise RuntimeError("Backup integrity check failed")
            finally:
                dst.close()
        finally:
            src.close()
    except BaseException:
        target.unlink(missing_ok=True)
        raise

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("source",type=Path)
    p.add_argument("destination",type=Path)
    args=p.parse_args()
    backup(args.source,args.destination)
    print("Backup integrity check passed")

if __name__=="__main__":
    main()
