import gzip
import io
from pathlib import Path
import sys
import tarfile
import zipfile

root, archive, output = map(Path, sys.argv[1:4])
upstream = sys.argv[4]
temporary = output.with_suffix(".tmp")
entries = {
    "bin/xray-proxy": (root.joinpath("bin/xray-proxy").read_bytes(), 0o755),
    "LICENSE": (root.joinpath("LICENSE").read_bytes(), 0o644),
}
with zipfile.ZipFile(archive) as source:
    entries["bin/nas-xray-core"] = (source.read("xray"), 0o755)
    entries["licenses/Xray-core.txt"] = (source.read("LICENSE"), 0o644)
    for asset in ("geoip.dat", "geosite.dat"):
        entries["bin/" + asset] = (source.read(asset), 0o644)

for notice_path in sorted(root.joinpath("licenses/xray-rules-dat").iterdir()):
    entries["licenses/xray-rules-dat/" + notice_path.name] = (notice_path.read_bytes(), 0o644)

notice = f"Xray-core {upstream}\nSource: https://github.com/XTLS/Xray-core/tree/{upstream}\n"
entries["licenses/Xray-core-source.txt"] = (notice.encode(), 0o644)
for file in sorted(root.joinpath("src").rglob("*")):
    if file.is_symlink():
        raise ValueError("Symbolic links are not supported in release source")
    if file.is_file():
        entries[file.relative_to(root).as_posix()] = (file.read_bytes(), 0o644)

try:
    with temporary.open("wb") as raw:
        with gzip.GzipFile(fileobj=raw, filename="", mode="wb", mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode="w", format=tarfile.USTAR_FORMAT) as package:
                for path, (contents, mode) in sorted(entries.items()):
                    entry = tarfile.TarInfo(path)
                    entry.size = len(contents)
                    entry.mode = mode
                    package.addfile(entry, io.BytesIO(contents))
    temporary.replace(output)
finally:
    temporary.unlink(missing_ok=True)
