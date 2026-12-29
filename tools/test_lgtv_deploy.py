#!/usr/bin/env python3
"""
Tests for tools/lgtv_deploy.py against a fake rooted TV.

The fake TV is a real OpenSSH server on localhost (like Homebrew Channel's
SSH server on the TV), whose commands run with a stand-in `luna-send` that
unpacks the .ipk the way webOS's install service does and a stand-in `id`
that says root. All TV paths live under a temp directory (--tv-root).

    python3 tools/test_lgtv_deploy.py        (needs ssh, ssh-keygen and sshd)
"""
import getpass
import importlib.util
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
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
def event(name):
    with open(os.path.join(root, "events"), "a") as f: f.write(f"{name} {time.time():.3f}\n")
if uri.endswith("/closeByAppId"):
    event("close")
    say({"returnValue": True})
elif uri.endswith("/dev/install"):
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
    event("installed")
    say({"returnValue": True, "details": {"state": "installed", "packageId": pkg}})
    time.sleep(60)   # like `luna-send -i`: stays subscribed until its -w timeout
elif uri.endswith("/dev/remove"):
    shutil.rmtree(os.path.join(apps, "usr/palm/applications", payload["id"]), ignore_errors=True)
    say({"returnValue": True})
elif uri.endswith("/launch"):
    event("launch")
    open(os.path.join(root, "launched"), "w").write(payload["id"])
    say({"returnValue": True})
else:
    say({"returnValue": False, "errorText": "unknown"})
'''


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class FakeTV:
    """An sshd on 127.0.0.1 that runs every command inside the fake TV environment."""

    def __init__(self, tmp: Path, root: Path, bindir: Path):
        sshd = shutil.which("sshd") or "/usr/sbin/sshd"
        if not os.path.exists(sshd):
            raise unittest.SkipTest("sshd not installed")
        self.tmp = tmp
        for name in ("host_key", "client_key"):
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(tmp / name)], check=True)
        self.client_key = tmp / "client_key"
        wrapper = tmp / "tv-shell"
        wrapper.write_text(
            "#!/bin/sh\n"
            f'export PATH="{bindir}:/usr/bin:/bin" FAKE_TV_ROOT="{root}" HOME="{root}"\n'
            'if [ -n "$SSH_ORIGINAL_COMMAND" ]; then exec /bin/sh -c "$SSH_ORIGINAL_COMMAND"; fi\n'
            "exec /bin/sh\n")
        wrapper.chmod(0o755)
        pub = (tmp / "client_key.pub").read_text().strip()
        (tmp / "authorized_keys").write_text(f'command="{wrapper}",no-agent-forwarding,no-X11-forwarding {pub}\n')
        self.port = free_port()
        cfg = tmp / "sshd_config"
        cfg.write_text(f"""Port {self.port}
ListenAddress 127.0.0.1
HostKey {tmp / "host_key"}
PidFile {tmp / "sshd.pid"}
AuthorizedKeysFile {tmp / "authorized_keys"}
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
UsePAM no
StrictModes no
""")
        if os.geteuid() == 0:
            os.makedirs("/run/sshd", exist_ok=True)
        self.proc = subprocess.Popen([sshd, "-D", "-e", "-f", str(cfg)],
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        for _ in range(100):
            try:
                socket.create_connection(("127.0.0.1", self.port), 0.2).close()
                return
            except OSError:
                if self.proc.poll() is not None:
                    raise RuntimeError("sshd exited:\n" + self.proc.stdout.read().decode())
                time.sleep(0.05)
        raise RuntimeError("sshd didn't start")

    def ssh_args(self):
        return ["--user", getpass.getuser(), "--ssh-port", str(self.port), "-i", str(self.client_key),
                "-o", f"UserKnownHostsFile={self.tmp / 'known_hosts'}", "-o", "IdentitiesOnly=yes"]

    def close(self):
        self.proc.terminate()
        try:
            self.proc.wait(5)
        except subprocess.TimeoutExpired:
            self.proc.kill()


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
        cls.tv = FakeTV(cls.tmp, cls.root, cls.bindir)

    @classmethod
    def tearDownClass(cls):
        cls.tv.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def run_deploy(self, *args, expect_ok=True, override=()):
        cmd = [sys.executable, str(DEPLOY), args[0], "--tv", "127.0.0.1", *self.tv.ssh_args(),
               "--tv-root", str(self.root), *args[1:], *override]
        env = {k: v for k, v in os.environ.items() if "proxy" not in k.lower()}
        env["MIDNIGHT_LAUNCH_DELAY"] = "2.5"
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
        # Closed before installing; launched only after a pause, so the home screen can't end up on top.
        ev = [l.split() for l in (self.root / "events").read_text().splitlines()]
        names = [e[0] for e in ev]
        self.assertEqual(names[:3], ["close", "installed", "launch"], names)
        t = {e[0]: float(e[1]) for e in ev}
        self.assertGreaterEqual(t["launch"] - t["installed"], 2.0, "waits before launching")
        self.assertIn("Waiting", out)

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

    def test_3b_app_only_update_keeps_and_relinks_movie(self):
        out = self.run_deploy("install", "--no-movie")
        self.assertIn("keeping the one already on the TV", out)
        self.assertNotIn("uploading", out)
        store = self.root / "media/developer/midnight/movie.mp4"
        self.assertEqual(os.stat(self.app / "movie/movie.mp4").st_ino, os.stat(store).st_ino)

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

    def test_6b_unreachable_ssh_explains_itself(self):
        out = self.run_deploy("status", "-o", "ConnectTimeout=3", expect_ok=False,
                              override=["--ssh-port", str(free_port())])
        self.assertIn("couldn't SSH into", out)
        self.assertIn("alpine", out)

    def test_7_uninstall(self):
        self.run_deploy("uninstall")
        self.assertFalse(self.app.exists())
        self.assertFalse((self.root / "media/developer/midnight").exists())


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
