"""A project replay can resume without resending unchanged geometry."""
import base64
import gzip
import hashlib
import json

import pytest
import tule_cli


def test_push(tmp_path, monkeypatch):
    monkeypatch.setattr(tule_cli, "load", lambda: {"url": "https://example.org", "token": "local-only"})
    monkeypatch.setattr("tule_cli.gitremote.MACHINE", str(tmp_path/"absent"))
    saved = {}
    calls = []

    def api(method, path, body, **kw):
        assert path.startswith("/api/projects/sample/replays")
        assert kw["credentials"]["token"] == "local-only"
        calls.append(method)
        if method == "PUT":
            digest = hashlib.sha256(body).hexdigest()
            assert path.endswith("/"+digest)
            saved[digest] = body
            return {"stored": digest}
        if path.endswith("/missing"):
            return {"missing": [h for h in body["hashes"] if h not in saved]}
        encoded = json.dumps(body["hashes"], separators=(",", ":")).encode()
        return {"archive": hashlib.sha256(encoded).hexdigest(), "count": len(body["hashes"])}

    monkeypatch.setattr(tule_cli, "api", api)
    packet = gzip.compress(b"TGD1example")
    scene = gzip.compress(json.dumps({"version": 1, "sizes": [len(packet)]*2}).encode())
    (tmp_path/"scene.tgr").write_bytes(scene)
    for i in range(2):
        (tmp_path/f"p{i:06d}.tgd").write_bytes(packet)
    descriptor = tmp_path/"lib/ref.json"
    args = ["replay", "push", str(tmp_path), "-o", str(descriptor), "-p", "sample"]
    tule_cli.main(args)
    tule_cli.main(args)
    assert calls == ["POST", "PUT", "POST", "POST", "POST"]
    assert "local-only" not in descriptor.read_text()
    assert base64.b64decode(json.loads(descriptor.read_text())["index"]) == scene
    (tmp_path/"p000001.tgd").write_bytes(b"partial")
    with pytest.raises(SystemExit):
        tule_cli.main(args)
    assert calls.count("PUT") == 1


def test_machine_reads_only_its_archive(tmp_path, monkeypatch):
    from tule_cli.replay import machine_reader
    credentials = tmp_path/"machine.json"
    monkeypatch.setattr("tule_cli.gitremote.MACHINE", str(credentials))
    with pytest.raises(ValueError, match="on a Tule machine"):
        machine_reader()
    credentials.write_text(json.dumps({"project": "p_1234abcd", "token": "machine"}))
    seen = []

    def get(method, url, data, **kwargs):
        assert data is None
        assert method == "GET" and kwargs["binary_limit"] == 12 << 20
        assert kwargs["credentials"]["token"] == "machine"
        seen.append(url)
        return b"packet"

    monkeypatch.setattr(tule_cli, "api", get)
    fetch = machine_reader()
    assert fetch("0"*64, 3) == b"packet"
    with pytest.raises(tule_cli.CliError):
        fetch("../anything", 3)
    assert seen == ["/api/projects/p_1234abcd/replays/"+"0"*64+"/3"]


def test_retry_lost_replay_response(monkeypatch):
    from ssl import SSLError
    from tule_cli.replay import _request
    attempts = []

    def api(method, path, data, **kwargs):
        attempts.append((method, path, data))
        if len(attempts) == 1:
            raise SSLError("interrupted response")
        return {"stored": True}

    monkeypatch.setattr(tule_cli, "api", api)
    monkeypatch.setattr("tule_cli.replay.time.sleep", lambda _: None)
    assert _request("PUT", "/packets/1", b"test", {}) == {"stored": True}
    assert attempts == [("PUT", "/packets/1", b"test")]*2


def test_replay_screenshot(tmp_path, monkeypatch):
    from tule import outputs, box
    monkeypatch.setenv("TULE_OUTPUTS", str(tmp_path))
    with outputs.replay("motion", window=2) as movie:
        movie.add(box(1))
        movie.add(box(3))
    path = tmp_path/"frame.png"
    tule_cli.main(["screenshot", str(tmp_path/"motion"), "--frame", "1", "-o", str(path)])
    assert path.read_bytes().startswith(b"\x89PNG")
