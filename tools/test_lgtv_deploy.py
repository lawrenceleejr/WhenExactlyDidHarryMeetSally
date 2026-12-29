#!/usr/bin/env python3
"""
Tests for tools/lgtv_deploy.py against a fake rooted TV.

The fake TV is a local telnet server that runs a real interactive shell in a
pseudo-terminal (so there is terminal echo, prompts and telnet option
negotiation, like the real thing), with a stand-in `luna-send` that unpacks
the .ipk the way webOS's install service does and a stand-in `id` that says
root. All TV paths live under a temp directory (--tv-root).

    python3 tools/test_lgtv_deploy.py
"""
import importlib.util
import io
import json
import os
import pty
import select
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEPLOY = HERE / "lgtv_deploy.py"
spec = importlib.util.spec_from_file_location("lgtv_deploy", DEPLOY)
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)

APP_ID = "com.example.midnight"
APPS = "media/developer/apps/usr/palm/applications"

FAKE_LUNA = r'''#!/usr/bin/env python3
import io, json, os, shutil, sys, tarfile, time
root = os.environ["FAKE_TV_ROOT"]
args = sys.argv[1:]
uri = next(a for a in args if a.startswith("luna://"))
payload = json.loads(args[-1])
apps = os.path.join(root, "media/developer/apps")
def say(o): print(json.dumps(o), flush=True)
if uri.endswith("/dev/install"):
    data = open(payload["ipkUrl"], "rb").read()
    assert data[:8] == b"!<arch>\n", "not an ar archive"
    i, members, order = 8, {}, []
    while i < len(data):
        hdr = data[i:i + 60]
        assert hdr[58:60] == b"`\n", "bad ar header"
        name, size = hdr[:16].decode().strip(), int(hdr[48:58])
        members[name] = data[i + 60:i + 60 + size]; order.append(name)
        i += 60 + size + (size % 2)
    assert order == ["debian-binary", "control.tar.gz", "data.tar.gz"], order
    assert members["debian-binary"] == b"2.0\n"
    control = tarfile.open(fileobj=io.BytesIO(members["control.tar.gz"])).extractfile("control").read().decode()
    pkg = dict(l.split(": ", 1) for l in control.strip().split("\n"))["Package"]
    say({"returnValue": True, "details": {"state": "installing", "packageId": pkg}})
    shutil.rmtree(os.path.join(apps, "usr/palm/applications", pkg), ignore_errors=True)  # reinstall wipes the app dir
    t = tarfile.open(fileobj=io.BytesIO(members["data.tar.gz"]))
    if hasattr(tarfile, "data_filter"): t.extractall(apps, filter="data")
    else: t.extractall(apps)
    time.sleep(0.5)
    say({"returnValue": True, "details": {"state": "installed", "packageId": pkg}})
    time.sleep(60)   # like `luna-send -i`: stays subscribed until its -w timeout
elif uri.endswith("/dev/remove"):
    shutil.rmtree(os.path.join(apps, "usr/palm/applications", payload["id"]), ignore_errors=True)
    say({"returnValue": True})
elif uri.endswith("/launch"):
    open(os.path.join(root, "launched"), "w").write(payload["id"])
    say({"returnValue": True})
else:
    say({"returnValue": False, "errorText": "unknown"})
'''


class FakeTV:
    def __init__(self, root: Path, bindir: Path):
        self.root, self.bindir = root, bindir
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(5)
        self.port = self.sock.getsockname()[1]
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._session, args=(conn,), daemon=True).start()

    def _session(self, conn):
        env = {k: v for k, v in os.environ.items() if "proxy" not in k.lower()}
        env.update(PATH=f"{self.bindir}:/usr/bin:/bin", FAKE_TV_ROOT=str(self.root),
                   PS1="root@LGwebOSTV:~# ", HOME=str(self.root), ENV="")
        pid, fd = pty.fork()
        if pid == 0:
            os.execvpe("sh", ["sh", "-i"], env)
        # Like a real telnetd: negotiate options, then a banner.
        conn.sendall(bytes([255, 253, 24, 255, 251, 1, 255, 251, 3]) + b"\r\nwebOS TV\r\n")
        try:
            while True:
                r, _, _ = select.select([conn, fd], [], [])
                if conn in r:
                    data = conn.recv(65536)
                    if not data:
                        break
                    # Drop the client's IAC replies (3-byte WONT/DONT).
                    out, i = bytearray(), 0
                    while i < len(data):
                        if data[i] == 255 and i + 2 < len(data) and data[i + 1] in (251, 252, 253, 254):
                            i += 3
                        else:
                            out.append(data[i]); i += 1
                    os.write(fd, bytes(out))
                if fd in r:
                    try:
                        data = os.read(fd, 65536)
                    except OSError:
                        break
                    if not data:
                        break
                    conn.sendall(data)
        finally:
            conn.close()
            try:
                os.kill(pid, 9)
                os.waitpid(pid, 0)
            except OSError:
                pass

    def close(self):
        self.sock.close()


class DeployAgainstFakeTV(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="fake-tv-"))
        cls.root = cls.tmp / "tv"
        for d in [APPS, "var/luna/preferences/devmode_enabled", "tmp", "tmp/usb/sda/sda1", "media/developer"]:
            (cls.root / d).mkdir(parents=True, exist_ok=True)
        cls.bindir = cls.tmp / "bin"
        cls.bindir.mkdir()
        (cls.bindir / "luna-send").write_text(FAKE_LUNA)
        (cls.bindir / "id").write_text("#!/bin/sh\necho 0\n")
        for f in cls.bindir.iterdir():
            f.chmod(0o755)
        cls.movie = cls.tmp / "movie.mp4"
        cls.movie.write_bytes(os.urandom(3 * 1024 * 1024 + 17))
        cls.usb_movie = cls.root / "tmp/usb/sda/sda1/movie.mp4"
        cls.usb_movie.write_bytes(b"usb movie")
        cls.tv = FakeTV(cls.root, cls.bindir)

    @classmethod
    def tearDownClass(cls):
        cls.tv.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def run_deploy(self, *args, expect_ok=True):
        cmd = [sys.executable, str(DEPLOY), args[0], "--tv", "127.0.0.1", "--telnet-port", str(self.tv.port),
               "--tv-root", str(self.root), *args[1:]]
        env = {k: v for k, v in os.environ.items() if "proxy" not in k.lower()}
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=180, env=env)
        out = p.stdout + p.stderr
        if expect_ok and p.returncode != 0:
            self.fail(f"deploy {args[0]} failed:\n{out}")
        return out

    @property
    def app(self):
        return self.root / APPS / APP_ID

    def test_1_install_uploads_links_and_launches(self):
        out = self.run_deploy("install", "--movie", str(self.movie), "--anchor", "1:26:13.42", "--launch")
        self.assertIn("installed in", out)
        self.assertTrue((self.app / "appinfo.json").is_file())
        self.assertIn("DEFAULT_ANCHOR = '1:26:13.42'", (self.app / "js/core.js").read_text())
        store = self.root / "media/developer/midnight/movie.mp4"
        self.assertEqual(store.read_bytes(), self.movie.read_bytes())
        link = self.app / "movie/movie.mp4"
        self.assertEqual(os.stat(link).st_ino, os.stat(store).st_ino, "movie should be hard-linked into the app")
        self.assertIn("hard link", out)
        self.assertEqual((self.root / "launched").read_text(), APP_ID)
        self.assertFalse(list((self.root / "tmp").glob("midnight-*.ipk")), "temp ipk should be cleaned up")

    def test_2_reinstall_skips_upload_and_relinks(self):
        out = self.run_deploy("install", "--movie", str(self.movie))
        self.assertIn("already on the TV", out)
        store = self.root / "media/developer/midnight/movie.mp4"
        self.assertEqual(os.stat(self.app / "movie/movie.mp4").st_ino, os.stat(store).st_ino)

    def test_3_changed_movie_is_uploaded_again(self):
        self.movie.write_bytes(os.urandom(1024 * 1024))
        out = self.run_deploy("install", "--movie", str(self.movie))
        self.assertIn("uploading", out)
        self.assertEqual((self.root / "media/developer/midnight/movie.mp4").read_bytes(), self.movie.read_bytes())

    def test_4_status(self):
        out = self.run_deploy("status")
        self.assertIn("app: installed", out)
        self.assertIn("TV clock vs this computer", out)
        self.assertNotIn("is missing", out)

    def test_5_usb_mode_symlinks(self):
        out = self.run_deploy("install", "--usb")
        link = self.app / "movie/movie.mp4"
        self.assertTrue(link.is_symlink())
        self.assertEqual(os.readlink(link), str(self.usb_movie))
        self.assertIn("playing from USB", out)

    def test_6_bad_anchor_rejected(self):
        out = self.run_deploy("install", "--no-movie", "--anchor", "1:99:00", expect_ok=False)
        self.assertIn("not a timecode", out)

    def test_7_uninstall(self):
        self.run_deploy("uninstall")
        self.assertFalse(self.app.exists())
        self.assertFalse((self.root / "media/developer/midnight").exists())


class TelnetNegotiation(unittest.TestCase):
    def test_strips_and_refuses_options_across_chunk_boundaries(self):
        sent = []

        class Sock:
            def sendall(self, b):
                sent.append(bytes(b))

        t = object.__new__(deploy.Telnet)
        t.sock, t._pending = Sock(), b""
        out = t._clean(b"hi\xff\xfd")          # IAC DO … split mid-sequence
        out += t._clean(b"\x18there\xff\xfb\x01!\xff\xff\xff\xfa\x18\x01\xff\xf0.")
        self.assertEqual(out, b"hithere!\xff.")
        self.assertEqual(sent, [bytes([255, 252, 24]), bytes([255, 254, 1])])


class IpkFormat(unittest.TestCase):
    def test_matches_ares_package_layout(self):
        ours, _ = deploy.build_ipk(APP_ID, "1:00:00", "stamp")
        members = self._ar(ours)
        self.assertEqual(list(members), ["debian-binary", "control.tar.gz", "data.tar.gz"])
        names = tarfile.open(fileobj=io.BytesIO(members["data.tar.gz"])).getnames()
        self.assertIn(f"usr/palm/applications/{APP_ID}/appinfo.json", names)
        self.assertIn(f"usr/palm/packages/{APP_ID}/packageinfo.json", names)
        if not shutil.which("npx"):
            self.skipTest("npx not available to build a reference ipk with ares-package")
        dist = HERE.parent / "dist"
        shutil.rmtree(dist, ignore_errors=True)
        subprocess.run([str(HERE / "package_lg.sh")], check=True, capture_output=True,
                       env={**os.environ, "ALLOW_NO_MOVIE": "1"})
        ref = self._ar(next(dist.glob("*.ipk")).read_bytes())
        shutil.rmtree(dist, ignore_errors=True)
        ref_names = tarfile.open(fileobj=io.BytesIO(ref["data.tar.gz"])).getnames()
        norm = lambda ns: sorted(n.rstrip("/") for n in ns if not n.endswith("build.txt"))
        self.assertEqual(norm(names), norm(ref_names))
        keys = lambda m: [l.split(":")[0] for l in tarfile.open(fileobj=io.BytesIO(m["control.tar.gz"]))
                          .extractfile("control").read().decode().strip().split("\n")]
        self.assertEqual(keys(members), keys(ref))
        self.assertEqual(json.loads(tarfile.open(fileobj=io.BytesIO(members["data.tar.gz"]))
                                    .extractfile(f"usr/palm/packages/{APP_ID}/packageinfo.json").read()),
                         json.loads(tarfile.open(fileobj=io.BytesIO(ref["data.tar.gz"]))
                                    .extractfile(f"usr/palm/packages/{APP_ID}/packageinfo.json").read()))

    @staticmethod
    def _ar(data):
        assert data[:8] == b"!<arch>\n"
        i, out = 8, {}
        while i < len(data):
            hdr = data[i:i + 60]
            name, size = hdr[:16].decode().strip(), int(hdr[48:58])
            out[name] = data[i + 60:i + 60 + size]
            i += 60 + size + (size % 2)
        return out


if __name__ == "__main__":
    unittest.main(verbosity=2)
