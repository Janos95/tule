"""The CLI and connector use the same frozen view-only links."""
import json

import pytest

import tule_cli


@pytest.fixture
def calls(monkeypatch):
    sent = []

    def api(method, path, body=None, timeout=60):
        sent.append((method, path, body, timeout))
        if method == "PUT":
            return {"preview": "https://example.org/cover.png"}
        if method == "DELETE":
            return {"shared": False}
        return {"shared": True, "url": "https://example.org/s/test"}

    monkeypatch.setattr(tule_cli, "api", api)
    monkeypatch.setattr(tule_cli, "load", lambda: {"project": "part"})
    monkeypatch.delenv("TULE_PROJECT", raising=False)
    return sent


def test_share_current_link_and_status(calls, capsys):
    tule_cli.main(["share", "-p", "part"])
    assert capsys.readouterr().out.strip() == "https://example.org/s/test"
    tule_cli.main(["share", "--status", "--json"])
    assert json.loads(capsys.readouterr().out)["shared"] is True
    assert calls == [
        ("POST", "/api/projects/part/share", {"action": "create"}, 650),
        ("GET", "/api/projects/part/share", None, 60),
    ]


def test_update_and_revoke_are_explicit(calls):
    tule_cli.main(["share", "--update", "--machine", "cloud"])
    tule_cli.main(["share", "--revoke"])
    assert calls == [
        ("POST", "/api/projects/part/share", {"action": "update", "machine": "cloud"}, 650),
        ("DELETE", "/api/projects/part/share", None, 60),
    ]


def test_local_preview_is_sent_as_png(calls, tmp_path, capsys):
    png = tmp_path / "cover.png"
    image = b"\x89PNG\r\n\x1a\n" + bytes(range(256))
    png.write_bytes(image)
    tule_cli.main(["share", "--preview", str(png)])
    assert calls == [("PUT", "/api/projects/part/share/preview", image, 60)]
    assert capsys.readouterr().out.strip() == "https://example.org/cover.png"


def test_invalid_options_never_publish(calls, tmp_path):
    path = tmp_path / "file"
    path.write_text("private")
    for args in (["--status", "--machine", "cloud"], ["--status", "--update"], ["--preview", str(path)]):
        with pytest.raises(SystemExit):
            tule_cli.main(["share", *args])
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(2 << 20))
    with pytest.raises(SystemExit):
        tule_cli.main(["share", "--preview", str(path)])
    assert calls == []
