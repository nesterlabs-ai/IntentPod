"""Print the exact policy checksum for an operator-owned checks directory."""
import hashlib
import json
from pathlib import Path
import sys

def manifest(directory):
    root=Path(directory)
    if not root.is_dir() or root.is_symlink():raise ValueError('checks must be an ordinary directory')
    files=[]
    for path in sorted(root.rglob('*')):
        if path.is_symlink():raise ValueError('checks cannot contain symlinks')
        if path.is_file():files.append([str(path.relative_to(root)),hashlib.sha256(path.read_bytes()).hexdigest()])
    if not files:raise ValueError('checks cannot be empty')
    return hashlib.sha256(json.dumps(files,separators=(',',':')).encode()).hexdigest()

if __name__=='__main__':
    if len(sys.argv)!=2:raise SystemExit('Usage: python3 checks_manifest.py CHECKS_DIRECTORY')
    print(manifest(sys.argv[1]))
