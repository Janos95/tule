"""The project viewer must hear about build transitions even with unchanged geometry."""

import os
from pathlib import Path

from tule_cli import build


def test_finished_replay_clears_building_when_only_the_stage_disappears(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "runtime"))
    from tule_agent import Outputs

    # publish() moves the finished output out of the stage. During the
    # cache upload, the record is current but the empty stage still exists.
    (tmp_path / "src").mkdir()
    (tmp_path / "src/rim.py").write_text("")
    dest = tmp_path / "outputs/rim"
    dest.mkdir(parents=True)
    (dest / "scene.tgr").write_bytes(b"replay")
    stage = dest.parent / ".build" / f"stage-rim-{os.getpid()}"
    stage.mkdir(parents=True)
    build.write_record(str(tmp_path), "rim", {"env": build.env_stamp(), "reads": {}})

    outputs = Outputs(str(tmp_path))
    assert outputs.changed()
    (active,) = outputs.index()
    assert active["build"]["state"] == "building"
    assert not outputs.changed()

    stage.rmdir()
    assert outputs.changed()
    (finished,) = outputs.index()
    assert finished["build"]["state"] == "ok"
    assert finished["files"] == active["files"]
    assert not outputs.changed()

    stage.mkdir()
    assert outputs.changed()
    assert outputs.index()[0]["build"]["state"] == "building"
