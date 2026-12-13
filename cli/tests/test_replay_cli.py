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
