"""Upload a geometry recording once and keep just its descriptor in git."""
import base64
import gzip
import hashlib
import io
import json
import os
import re
import sys
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from http.client import IncompleteRead
from pathlib import Path

from . import CliError

_MAX = 12 << 20


def _request(method, path, data, credentials, **kw):
    # Every operation here is a read or an immutable, content-addressed
    # write. A lost response is safe to repeat, including a TLS read error.
    from . import api
    for i in range(4):
        try:
            return api(method, path, data, timeout=120, credentials=credentials, **kw)
        except (CliError, OSError, IncompleteRead) as e:
            if i == 3:
                raise CliError(str(e)) from None
            time.sleep(0.5 * 2**i)


def _project(args):
    from . import load, project_of
    from .gitremote import MACHINE
    if os.path.isfile(MACHINE):
        machine = json.loads(Path(MACHINE).read_text())
        name = machine.get("project", "")
        if args.project and args.project != name:
            raise CliError("on a Tule machine leave out -p to upload to its own project")
        if not re.fullmatch("p_[a-z0-9]{8,32}", name):
            raise CliError("invalid machine project")
        return name, machine
    cfg = load()
    name = args.project or project_of(args, cfg)
    if not re.fullmatch("[a-z0-9-]+", name):
        raise CliError("invalid project name")
    return name, cfg


def _read(file, size=None):
    if file.is_symlink() or not file.is_file() or not 16 < file.stat().st_size <= _MAX:
        raise CliError(f"expected a regular replay file up to 12 MiB: {file}")
    with file.open("rb") as f:
        data = f.read(_MAX+1)
    if len(data) > _MAX or (size is not None and len(data) != size):
        raise CliError(f"replay packet length does not match index: {file}")
    return data


def machine_reader():
    """Read immutable packets with the current machine's project credentials."""
    from types import SimpleNamespace
    from .gitremote import MACHINE
    if not os.path.isfile(MACHINE):
        raise ValueError("open this archive on a Tule machine or supply fetch=")
    project, credentials = _project(SimpleNamespace(project=None))

    def fetch(archive, i):
        if not re.fullmatch("[a-f0-9]{64}", archive) or type(i) is not int or not 0 <= i < 100_000:
            raise CliError("invalid replay packet reference")
        return _request("GET", f"/api/projects/{project}/replays/{archive}/{i}",
                        None, credentials, binary_limit=_MAX)

    return fetch


def push(args):
    try:
        _push(args)
    except (OSError, EOFError, ValueError, zlib.error) as e:
        raise CliError(str(e)) from None


def _push(args):
    folder = Path(args.directory)
    out = Path(args.output)
    if out.suffix != ".json" or out.name == "output.json":
        raise CliError("choose a descriptor file ending in .json, separate from output.json")
    scene = _read(folder/"scene.tgr")
    with gzip.GzipFile(fileobj=io.BytesIO(scene)) as f:
        raw = f.read((20 << 20)+1)
    if len(raw) > 20 << 20:
        raise CliError("replay index too large")
    info = json.loads(raw)
    sizes = info.get("sizes") if isinstance(info, dict) else None
    if (not isinstance(sizes, list) or not 0 < len(sizes) <= 100_000 or info.get("version") != 1
            or not all(type(n) is int and 16 < n <= _MAX for n in sizes)):
        raise CliError("unsupported replay index")
    project, credentials = _project(args)
    base = f"/api/projects/{project}/replays"

    def request(method, path, data):
        return _request(method, base+path, data, credentials)

    files, hashes = {}, []
    for i, size in enumerate(sizes):
        path = folder / f"p{i:06d}.tgd"
        data = _read(path, size)
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as f:
            if f.read(4) not in (b"TGD1", b"TGM1"):
                raise CliError(f"unknown geometry packet: {path}")
        digest = hashlib.sha256(data).hexdigest()
        files[digest] = path
        hashes.append(digest)

    def upload(digest):
        data = _read(files[digest])
        if hashlib.sha256(data).hexdigest() != digest:
            raise CliError("recording changed during upload, try again after the build finishes")
        reply = request("PUT", "/packets/"+digest, data)
        if reply.get("stored") != digest:
            raise CliError("packet was not stored")

    keys = list(files)
    stored = 0
    with ThreadPoolExecutor(max_workers=6) as pool:
        for start in range(0, len(keys), 256):
            batch = keys[start:start+256]
            needed = request("POST", "/missing", {"hashes": batch})["missing"]
            if not set(needed).issubset(batch):
                raise CliError("unexpected packet list")
            list(pool.map(upload, needed))
            stored += len(needed)
            print(f"tule: {start+len(batch)}/{len(keys)} packets ready, {stored} uploaded", file=sys.stderr)
    reply = request("POST", "", {"hashes": hashes})
    archive = hashlib.sha256(json.dumps(hashes, separators=(",", ":")).encode()).hexdigest()
    if reply.get("archive") != archive or reply.get("count") != len(hashes):
        raise CliError("server did not confirm the replay archive")
    descriptor = {"version": 1, "archive": archive, "index": base64.b64encode(scene).decode()}
    out.parent.mkdir(exist_ok=True, parents=True)
    tmp = out.with_name(out.name + ".tule-tmp")
    tmp.write_text(json.dumps(descriptor) + "\n")
    tmp.replace(out)
    print(f"tule: wrote {out} ({len(hashes)} packets, {sum(sizes):,} bytes)")
