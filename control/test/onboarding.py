"""Smoke test against a local Worker (npm run dev). No production login or machine needed."""
import html
import http.cookiejar
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import urllib.parse
import urllib.request

origin = "http://127.0.0.1:8787"
client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def page(path, form=None):
    data = urllib.parse.urlencode(form).encode() if form is not None else None
    req = urllib.request.Request(origin + path, data, {"Sec-Fetch-Mode": "navigate", "Origin": origin})
    with client.open(req, timeout=10) as response:
        return response.read().decode()


def test_setup():
    command = f"curl -fsSL {origin}/cli.sh | sh"
    for path in ("/", "/start", "/settings"):
        doc = page(path)
        prompt = html.unescape(re.search(r'data-prompt="([^"]+)"', doc)[1])
        assert command in prompt and f"{origin}/guide.md" in prompt
        setup = html.unescape(re.search(r'data-setup="([^"]+)"', doc)[1])
        assert command in setup and "Build and verify" not in setup
        assert "tulel_" not in prompt + setup and "tule_" not in prompt + setup
        assert f'data-copy="{command}"' in doc and f'data-copy="{origin}/mcp"' in doc
    guide = page("/guide.md")
    script = guide.split("```sh\n")[1].split("```")[0]
    subprocess.run(["sh", "-n"], text=True, input=script, check=True)
    assert "outputs.part" in script and "tule save" in script

    # Install the served wheel into an isolated home, including its bundled guides.
    with tempfile.TemporaryDirectory() as tmp:
        assert shutil.which("uv"), "install uv before running this test"
        env = dict(HOME=tmp, PATH=os.environ["PATH"], BROWSER="/usr/bin/true",
                   UV_TOOL_DIR=tmp + "/tools", UV_TOOL_BIN_DIR=tmp + "/bin",
                   UV_PYTHON_INSTALL_DIR=subprocess.check_output(["uv", "python", "dir"], text=True).strip())
        installer = page("/cli.sh")
        assert f'URL="{origin}"' in installer
        with subprocess.Popen(["sh", "-c", command], env=env, stderr=subprocess.PIPE, text=True) as process:
            try:
                for line in process.stderr:
                    match = re.search(re.escape(origin) + r"(/device\?code=([A-Z0-9-]+))", line)
                    if match:
                        break
                else:
                    raise AssertionError("installer never reached browser approval")
                assert "Approve as guest" in page(match[1])
                assert "CLI signed in" in page("/device", {"code": match[2]})
                assert process.wait(timeout=15) == 0
            finally:
                if process.poll() is None:
                    process.kill()
        cli = Path(tmp) / "bin" / "tule"
        subprocess.run([cli, "ls"], env=env, check=True)
        assert "Tule" in subprocess.check_output([cli, "docs", "index"], env=env, text=True)
        assert "data-prompt=" not in page("/")
        assert "data-prompt=" in page("/settings")
    print("Passed: setup pages, guide, clean install, guest approval, CLI access and onboarding completion")


if __name__ == "__main__":
    test_setup()
