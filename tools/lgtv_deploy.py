#!/usr/bin/env python3
"""
Install Midnight Player on a rooted LG webOS TV over telnet — from a Mac (or
any machine with Python 3.8+), with nothing else to install.

    tools/lgtv_deploy.py install --tv 192.168.1.50 --anchor 1:26:13.42
    tools/lgtv_deploy.py status  --tv 192.168.1.50
    tools/lgtv_deploy.py launch  --tv 192.168.1.50
    tools/lgtv_deploy.py uninstall --tv 192.168.1.50
    tools/lgtv_deploy.py build --anchor 1:26:13.42      # just write dist/<id>.ipk

How it works
  * Telnet carries commands only, so this script also runs a tiny HTTP server
    and the TV *pulls* the files from it with curl/wget.
  * The app is packaged as an .ipk (built here, same layout as LG's
    ares-package) WITHOUT the movie, and installed with the developer install
    service — on a rooted TV this needs no Developer Mode and never expires.
  * The movie is stored once in /media/developer/midnight/ (it survives
    reinstalling the app) and hard-linked into the app, where the app plays
    it as movie/movie.mp4. Re-running skips the upload if it's unchanged.
    With --usb the app plays the movie straight off a USB stick instead.
"""
from __future__ import annotations

import argparse
import gzip
import http.server
import io
import json
import os
import re
import secrets
import shlex
import socket
import socketserver
import sys
import tarfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP_SRC = ROOT / "lgtv"
APP_FILES = ["appinfo.json", "index.html", "style.css", "icon.png", "largeIcon.png",
             "keepawake.mp4", "js/core.js", "js/app.js"]
DEFAULT_MOVIE = APP_SRC / "movie" / "movie.mp4"

# Paths on the TV (prefixed by --tv-root in tests).
TV_APPS = "/media/developer/apps/usr/palm/applications"
TV_STORE = "/media/developer/midnight"
TV_DEVMODE_FLAG = "/var/luna/preferences/devmode_enabled"
TV_DEVMODE_APP = "/media/cryptofs/apps/usr/palm/applications/com.palmdts.devmode"
TV_USB_ROOTS = ["/tmp/usb", "/mnt/media", "/media/usb"]


def log(msg: str = "") -> None:
    print(msg, flush=True)


def die(msg: str) -> None:
    print(f"\nERROR: {msg}", file=sys.stderr, flush=True)
    sys.exit(1)


# ─── Timecodes (same rules as lgtv/js/core.js) ──────────────────────────────

def parse_timecode(text: str):
    parts = text.strip().split(":")
    if not 1 <= len(parts) <= 3:
        return None
    total = 0.0
    for i, p in enumerate(parts):
        last = i == len(parts) - 1
        if not re.fullmatch(r"\d+(\.\d+)?", p):
            return None
        if not last and "." in p:
            return None
        v = float(p)
        if i > 0 and v >= 60:
            return None
        total = total * 60 + v
    return total


# ─── .ipk builder ───────────────────────────────────────────────────────────

APP_ID_RE = re.compile(r"^[a-z0-9][a-z0-9.\-]*[a-z0-9]$")


def _tar_bytes(entries, mtime: int) -> bytes:
    """entries: list of (name, bytes|None) — None means directory. gzip'd ustar."""
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        for name, data in entries:
            info = tarfile.TarInfo(name)
            info.mtime = mtime
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            if data is None:
                info.type = tarfile.DIRTYPE
                info.mode = 0o777
                tar.addfile(info)
            else:
                info.size = len(data)
                info.mode = 0o644
                tar.addfile(info, io.BytesIO(data))
    out = io.BytesIO()
    with gzip.GzipFile(fileobj=out, mode="wb", mtime=mtime) as gz:
        gz.write(raw.getvalue())
    return out.getvalue()


def _ar(members, mtime: int) -> bytes:
    out = io.BytesIO()
    out.write(b"!<arch>\n")
    for name, data in members:
        header = (f"{name:<16}{mtime:<12}{0:<6}{0:<6}{'100644':<8}{len(data):<10}").encode() + b"`\n"
        assert len(header) == 60
        out.write(header)
        out.write(data)
        if len(data) % 2:
            out.write(b"\n")
    return out.getvalue()


def build_ipk(app_id: str, anchor: str | None, stamp: str):
    """Returns (ipk_bytes, version). The movie is NOT included."""
    if not APP_ID_RE.match(app_id):
        die(f"app id {app_id!r} must be lowercase letters, digits, dots and dashes")
    files = {}
    for rel in APP_FILES:
        files[rel] = (APP_SRC / rel).read_bytes()
    info = json.loads(files["appinfo.json"])
    info["id"] = app_id
    files["appinfo.json"] = (json.dumps(info, indent=2) + "\n").encode()
    if anchor:
        if parse_timecode(anchor) is None:
            die(f"--anchor {anchor!r} is not a timecode like 1:26:13.42")
        core = files["js/core.js"].decode()
        core, n = re.subn(r"var DEFAULT_ANCHOR = '[^']*';", f"var DEFAULT_ANCHOR = '{anchor}';", core)
        if n != 1:
            die("couldn't find DEFAULT_ANCHOR in lgtv/js/core.js")
        files["js/core.js"] = core.encode()
    files["build.txt"] = (stamp + "\n").encode()     # lets us verify the install really happened
    version = info["version"]

    app_dir = f"usr/palm/applications/{app_id}/"
    pkg_dir = f"usr/palm/packages/{app_id}/"
    entries = [("usr/", None), ("usr/palm/", None), ("usr/palm/applications/", None),
               ("usr/palm/packages/", None), (app_dir, None), (pkg_dir, None),
               (app_dir + "js/", None), (app_dir + "movie/", None)]
    entries += [(app_dir + rel, data) for rel, data in sorted(files.items())]
    pkginfo = json.dumps({"id": app_id, "version": version, "app": app_id}, indent=2).encode()
    entries.append((pkg_dir + "packageinfo.json", pkginfo))

    mtime = int(time.time())
    installed = sum(len(d) for _, d in entries if d is not None)
    control = (f"Package: {app_id}\nVersion: {version}\nSection: misc\nPriority: optional\n"
               f"Architecture: all\nInstalled-Size: {installed}\nMaintainer: N/A <nobody@example.com>\n"
               f"Description: Midnight Player\nwebOS-Package-Format-Version: 2\n"
               f"webOS-Packager-Version: x.y.x\n").encode()
    ipk = _ar([("debian-binary", b"2.0\n"),
               ("control.tar.gz", _tar_bytes([("control", control)], mtime)),
               ("data.tar.gz", _tar_bytes(entries, mtime))], mtime)
    return ipk, version


# ─── Minimal telnet client (telnetlib is gone from Python 3.13) ─────────────

IAC, DONT, DO, WONT, WILL, SB, SE = 255, 254, 253, 252, 251, 250, 240


class Telnet:
    def __init__(self, host: str, port: int, timeout: float = 10):
        try:
            self.sock = socket.create_connection((host, port), timeout)
        except OSError as e:
            die(f"can't reach telnet on {host}:{port} ({e}). Is the TV on, rooted, and telnet enabled "
                f"in Homebrew Channel settings?")
        self._pending = b""

    def _clean(self, data: bytes) -> bytes:
        """Strip telnet negotiation, refusing every option."""
        data = self._pending + data
        self._pending = b""
        out = bytearray()
        i = 0
        while i < len(data):
            b = data[i]
            if b != IAC:
                out.append(b)
                i += 1
                continue
            if i + 1 >= len(data):
                self._pending = data[i:]
                break
            cmd = data[i + 1]
            if cmd == IAC:
                out.append(IAC)
                i += 2
            elif cmd in (DO, DONT, WILL, WONT):
                if i + 2 >= len(data):
                    self._pending = data[i:]
                    break
                opt = data[i + 2]
                if cmd == DO:
                    self.sock.sendall(bytes([IAC, WONT, opt]))
                elif cmd == WILL:
                    self.sock.sendall(bytes([IAC, DONT, opt]))
                i += 3
            elif cmd == SB:
                end = data.find(bytes([IAC, SE]), i + 2)
                if end < 0:
                    self._pending = data[i:]
                    break
                i = end + 2
            else:
                i += 2
        return bytes(out)

    def read_some(self, timeout: float) -> bytes:
        self.sock.settimeout(timeout)
        try:
            data = self.sock.recv(65536)
        except socket.timeout:
            return b""
        if not data:
            raise EOFError("telnet connection closed")
        return self._clean(data)

    def write(self, text: str) -> None:
        self.sock.sendall(text.replace("\xff", "\xff\xff").encode())

    def close(self) -> None:
        try:
            self.sock.close()
        except OSError:
            pass


class Shell:
    """Runs commands in the TV's root shell and returns (exit code, output)."""

    def __init__(self, tn: Telnet, password: str | None = None):
        self.tn = tn
        greeting = self._drain(1.5)
        if re.search(rb"login:\s*$", greeting):
            tn.write("root\n")
            if re.search(rb"[Pp]assword:\s*$", self._drain(1.5)):
                tn.write((password or "") + "\n")
                self._drain(1.5)
        # Quiet the shell: no echo, no prompts, so output is just output.
        tn.write("stty -echo 2>/dev/null; export PS1='' PS2=''\n")
        self._drain(0.8)
        rc, out = self.run("echo ok", timeout=10)
        if out.strip() != "ok":
            die(f"the telnet session didn't behave like a shell (got {out!r})")

    def _drain(self, quiet: float) -> bytes:
        buf = b""
        while True:
            chunk = self.tn.read_some(quiet)
            if not chunk:
                return buf
            buf += chunk

    def run(self, cmd: str, timeout: float = 30):
        tag = secrets.token_hex(4)
        # The quotes split the markers in the *typed* text, so terminal echo can't fake them.
        self.tn.write(f'echo "@@B""EG{tag}"\n{cmd}\necho "@@E""ND{tag} $?"\n')
        buf = b""
        end_re = re.compile(rb"@@END" + tag.encode() + rb" (\d+)\r?\n")
        deadline = time.time() + timeout
        while True:
            m = end_re.search(buf)
            if m:
                break
            left = deadline - time.time()
            if left <= 0:
                die(f"TV didn't finish `{cmd[:60]}` within {timeout:.0f}s")
            buf += self.tn.read_some(min(left, 1.0))
        start = buf.find(b"@@BEG" + tag.encode())
        body = buf[start:m.start()] if start >= 0 else buf[:m.start()]
        body = body.split(b"\n", 1)[1] if b"\n" in body else b""
        text = body.decode("utf-8", "replace").replace("\r", "")
        return int(m.group(1)), text

    def ok(self, cmd: str, timeout: float = 30) -> str:
        rc, out = self.run(cmd, timeout)
        if rc != 0:
            die(f"`{cmd}` failed on the TV (exit {rc}):\n{out.strip()}")
        return out


# ─── HTTP server the TV downloads from ──────────────────────────────────────

class FileServer:
    def __init__(self, tv_ip: str, port: int = 0):
        self.items = {}              # name → bytes | Path
        self.sent = {}               # name → bytes sent so far
        self.token = secrets.token_urlsafe(9)
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                parts = self.path.lstrip("/").split("/", 1)
                if len(parts) != 2 or parts[0] != owner.token or parts[1] not in owner.items:
                    self.send_error(404)
                    return
                name = parts[1]
                item = owner.items[name]
                size = len(item) if isinstance(item, bytes) else item.stat().st_size
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(size))
                self.end_headers()
                owner.sent[name] = 0
                src = io.BytesIO(item) if isinstance(item, bytes) else open(item, "rb")
                try:
                    while True:
                        chunk = src.read(1 << 20)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        owner.sent[name] += len(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    pass
                finally:
                    src.close()

        class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True
            allow_reuse_address = True

        self.httpd = Server(("0.0.0.0", port), Handler)
        # The address the TV can reach us on: whichever interface routes to it.
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            probe.connect((tv_ip, 9))
            self.host = probe.getsockname()[0]
        finally:
            probe.close()
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def add(self, name: str, item) -> str:
        self.items[name] = item
        return f"http://{self.host}:{self.port}/{self.token}/{name}"

    def close(self) -> None:
        self.httpd.shutdown()


class Progress:
    """Progress for a TV download, measured on our side of the connection."""

    def __init__(self, server: FileServer, name: str, total: int):
        self.server, self.name, self.total = server, name, total
        self._stop = threading.Event()
        self._t = threading.Thread(target=self._loop, daemon=True)

    def __enter__(self):
        self._t.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        self._t.join()

    def _loop(self):
        try:
            from tqdm import tqdm  # optional nicety
            bar = tqdm(total=self.total, unit="B", unit_scale=True, desc=f"  {self.name}", leave=True)
            last = 0
            while not self._stop.wait(0.5):
                now = self.server.sent.get(self.name, 0)
                bar.update(now - last)
                last = now
            bar.update(self.server.sent.get(self.name, 0) - last)
            bar.close()
            return
        except ImportError:
            pass
        tty = sys.stdout.isatty()
        start = time.time()
        last_print = 0.0
        while True:
            stopping = self._stop.wait(0.5)
            done = self.server.sent.get(self.name, 0)
            el = max(time.time() - start, 1e-6)
            rate = done / el
            eta = (self.total - done) / rate if rate > 0 else 0
            line = (f"  {self.name}  {done / 1e9:5.2f}/{self.total / 1e9:.2f} GB  "
                    f"{100 * done / max(self.total, 1):5.1f}%  {rate / 1e6:5.1f} MB/s  ETA {int(eta) // 60}:{int(eta) % 60:02d}")
            if tty:
                print("\r" + line, end="", flush=True)
            elif stopping or time.time() - last_print >= 10:
                print(line, flush=True)
                last_print = time.time()
            if stopping:
                if tty:
                    print()
                return


# ─── The deploy steps ───────────────────────────────────────────────────────

class TV:
    def __init__(self, args):
        self.args = args
        r = args.tv_root.rstrip("/") if args.tv_root else ""
        self.apps, self.store = r + TV_APPS, r + TV_STORE
        self.devmode_flag, self.devmode_app = r + TV_DEVMODE_FLAG, r + TV_DEVMODE_APP
        self.usb_roots = [r + u for u in TV_USB_ROOTS]
        self.tmp = (r or "") + "/tmp"
        self.app_dir = f"{self.apps}/{args.app_id}"
        log(f"Connecting to {args.tv}:{args.telnet_port} …")
        self.tn = Telnet(args.tv, args.telnet_port)
        self.sh = Shell(self.tn, args.password)
        uid = self.sh.ok("id -u").strip()
        if uid != "0":
            die(f"the telnet shell isn't root (uid {uid}). This script expects a rooted TV.")

    def fetch_cmd(self, url: str, dest: str) -> str:
        q = shlex.quote
        return (f"if command -v curl >/dev/null 2>&1; then curl -fsS -o {q(dest)} {q(url)}; "
                f"else wget -q -O {q(dest)} {q(url)}; fi")

    def free_kb(self, path: str) -> int | None:
        rc, out = self.sh.run(f"df -k {shlex.quote(path)} 2>/dev/null | tail -n 1")
        nums = [int(x) for x in out.split() if x.isdigit()]
        return nums[2] if rc == 0 and len(nums) >= 3 else None

    def checks(self) -> None:
        sh = self.sh
        _, ver = sh.run("cat /var/run/nyx/os_info.json 2>/dev/null | grep -o '\"webos_release\"[^,]*' ; "
                        "grep -h -o 'webOS[^ ]* [0-9.]*' /etc/starfish-release 2>/dev/null | head -n 1")
        if ver.strip():
            log("  webOS: " + " ".join(ver.split()))
        rc, _ = sh.run(f"test -e {shlex.quote(self.devmode_flag)}")
        if rc != 0:
            log(f"  ! {TV_DEVMODE_FLAG} is missing. Homebrew Channel normally creates it on rooted TVs;\n"
                f"    without it webOS may refuse or later remove developer-installed apps.")
        rc, _ = sh.run(f"test -d {shlex.quote(self.devmode_app)}")
        if rc == 0:
            log("  ! LG's Developer Mode app is installed. On a rooted TV, uninstall it: when its\n"
                "    timer runs out it can remove developer-installed apps (this one included).")
        rc, _ = sh.run("command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1")
        if rc != 0:
            die("neither curl nor wget exists on the TV, so it can't download the files.")
        _, out = sh.run("date +%s; date +%Z")
        lines = out.split()
        if lines and lines[0].isdigit():
            skew = int(round(int(lines[0]) - time.time()))
            zone = lines[1] if len(lines) > 1 else "?"
            log(f"  TV clock vs this computer: {skew:+d} s (1 s resolution), TV time zone {zone}")
            if abs(skew) > 5:
                log("  ! The TV clock looks off. The app corrects small errors from internet time,\n"
                    "    but check Settings › General › Time & Date › Set automatically.")

    def install_app(self, server: FileServer) -> None:
        a = self.args
        stamp = f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {secrets.token_hex(4)}"
        ipk, version = build_ipk(a.app_id, a.anchor, stamp)
        log(f"Installing {a.app_id} {version} ({len(ipk) // 1024} KB, movie not included) …")
        if a.anchor:
            log(f"  anchor built in: {a.anchor}")
        ipk_tv = f"{self.tmp}/midnight-{secrets.token_hex(3)}.ipk"
        self.sh.ok(self.fetch_cmd(server.add("midnight.ipk", ipk), ipk_tv), timeout=120)

        payload = json.dumps({"id": "com.ares.defaultName", "ipkUrl": ipk_tv, "subscribe": True})
        logf = f"{self.tmp}/midnight-install.log"
        self.sh.ok(f"rm -f {logf}; (luna-send -w 120000 -i 'luna://com.webos.appInstallService/dev/install' "
                   f"{shlex.quote(payload)} > {logf} 2>&1 &); true")
        deadline = time.time() + 150
        out = ""
        while time.time() < deadline:
            time.sleep(1)
            _, out = self.sh.run(f"cat {logf} 2>/dev/null")
            if re.search(r'"state"\s*:\s*"installed"', out):
                break
            if re.search(r'"returnValue"\s*:\s*false|"state"\s*:\s*"[^"]*fail', out, re.I):
                die(f"the TV refused the install:\n{out.strip()}")
        _, got = self.sh.run(f"cat {shlex.quote(self.app_dir)}/build.txt 2>/dev/null")
        self.sh.run(f"rm -f {ipk_tv}")
        if got.strip() != stamp:
            die(f"install didn't take (no matching {self.app_dir}/build.txt). Installer said:\n{out.strip()}")
        log(f"  installed in {TV_APPS}/{a.app_id}")

    def place_movie(self, server: FileServer) -> None:
        a, sh, q = self.args, self.sh, shlex.quote
        link = f"{self.app_dir}/movie/movie.mp4"
        sh.ok(f"mkdir -p {q(self.app_dir)}/movie")

        if a.usb:
            if a.usb_path:
                src = a.usb_path
            else:
                roots = " ".join(q(r) for r in self.usb_roots)
                _, out = sh.run(f"for d in {roots}; do [ -d \"$d\" ] && find \"$d\" -maxdepth 5 -name movie.mp4 "
                                f"2>/dev/null; done | head -n 1", timeout=60)
                src = out.strip()
                if not src:
                    die("no movie.mp4 found on a USB drive. Copy it to the stick's top folder, plug it in, "
                        "or pass --usb-path.")
            sh.ok(f"test -f {q(src)}")
            sh.ok(f"rm -f {q(link)} && ln -s {q(src)} {q(link)}")
            log(f"Movie: playing from USB ({src}). If the app says it can't load it, re-run without --usb.")
            return

        movie = Path(a.movie)
        if not movie.is_file():
            die(f"{movie} not found. Run tools/prepare_movie.sh first, or pass --movie.")
        st = movie.stat()
        signature = f"{movie.name} {st.st_size} {int(st.st_mtime)}"
        stored = f"{self.store}/movie.mp4"
        _, have = sh.run(f"cat {q(stored)}.src 2>/dev/null; echo; stat -c %s {q(stored)} 2>/dev/null")
        have_lines = have.strip().split("\n")
        if len(have_lines) >= 2 and have_lines[0] == signature and have_lines[-1].strip() == str(st.st_size):
            log(f"Movie: already on the TV ({st.st_size / 1e9:.2f} GB), skipping upload.")
        else:
            sh.ok(f"mkdir -p {q(self.store)}")
            free = self.free_kb(self.store)
            _, cur = sh.run(f"stat -c %s {q(stored)} 2>/dev/null || echo 0")
            reclaim = int(cur.strip() or 0) if cur.strip().isdigit() else 0
            if free is not None and (free * 1024 + reclaim) < st.st_size + 64 * 1024 * 1024:
                die(f"not enough space on the TV: {(free * 1024 + reclaim) / 1e9:.2f} GB free, movie is "
                    f"{st.st_size / 1e9:.2f} GB. Use tools/prepare_movie.sh --small, or --usb.")
            log(f"Movie: uploading {st.st_size / 1e9:.2f} GB to the TV …")
            url = server.add("movie.mp4", movie)
            part = stored + ".part"
            with Progress(server, "movie.mp4", st.st_size):
                sh.ok(f"rm -f {q(stored)} {q(stored)}.src; " + self.fetch_cmd(url, part), timeout=4 * 3600)
            _, got = sh.run(f"stat -c %s {q(part)}")
            if got.strip() != str(st.st_size):
                die(f"upload incomplete ({got.strip()} of {st.st_size} bytes). Try again.")
            sh.ok(f"mv {q(part)} {q(stored)} && echo {q(signature)} > {q(stored)}.src")

        # Hard link (no extra space, survives app reinstalls); else symlink; else copy.
        rc, mode = sh.run(f"rm -f {q(link)}; "
                          f"if ln {q(stored)} {q(link)} 2>/dev/null; then echo hard link; "
                          f"elif ln -s {q(stored)} {q(link)}; then echo symlink; "
                          f"else cp {q(stored)} {q(link)} && echo copy; fi", timeout=1800)
        if rc != 0:
            die(f"couldn't place the movie in the app: {mode.strip()}")
        log(f"  movie in the app via {mode.strip()} → {TV_STORE}/movie.mp4")

    def launch(self) -> None:
        payload = json.dumps({"id": self.args.app_id})
        out = self.sh.ok(f"luna-send -n 1 -w 10000 'luna://com.webos.applicationManager/launch' {shlex.quote(payload)}")
        if '"returnValue": false' in out.replace("\t", " ") or '"returnValue":false' in out:
            die(f"launch failed: {out.strip()}")
        log(f"Launched {self.args.app_id} on the TV.")

    def status(self) -> None:
        sh, q = self.sh, shlex.quote
        _, build = sh.run(f"cat {q(self.app_dir)}/build.txt 2>/dev/null")
        log(f"  app: {'installed (build ' + build.strip() + ')' if build.strip() else 'not installed'}")
        _, anchor = sh.run(f"grep -o \"DEFAULT_ANCHOR = '[^']*'\" {q(self.app_dir)}/js/core.js 2>/dev/null")
        if anchor.strip():
            log(f"  built-in anchor: {anchor.strip().split('=', 1)[1].strip()}")
        _, mv = sh.run(f"ls -lL {q(self.app_dir)}/movie/movie.mp4 2>/dev/null; readlink {q(self.app_dir)}/movie/movie.mp4")
        log(f"  movie: {' '.join(mv.split()) if mv.strip() else 'missing'}")
        free = self.free_kb(self.store) or self.free_kb("/media/developer")
        if free is not None:
            log(f"  free space for apps: {free / 1e6:.2f} GB")

    def uninstall(self) -> None:
        q = shlex.quote
        payload = json.dumps({"id": self.args.app_id, "subscribe": False})
        self.sh.run(f"luna-send -n 1 -w 20000 'luna://com.webos.appInstallService/dev/remove' {q(payload)}", timeout=40)
        if not self.args.keep_movie:
            self.sh.run(f"rm -rf {q(self.store)}")
        log(f"Removed {self.args.app_id}" + ("" if self.args.keep_movie else f" and {TV_STORE}") + ".")


def main(argv=None) -> None:
    default_id = json.loads((APP_SRC / "appinfo.json").read_text())["id"]
    p = argparse.ArgumentParser(description="Install Midnight Player on a rooted LG TV over telnet.")
    sub = p.add_subparsers(dest="cmd", required=True)

    def common(sp):
        sp.add_argument("--tv", required=True, help="TV IP address")
        sp.add_argument("--telnet-port", type=int, default=23)
        sp.add_argument("--password", help="root password, if your telnet asks for one")
        sp.add_argument("--app-id", default=default_id, help=f"default {default_id}")
        sp.add_argument("--tv-root", default="", help=argparse.SUPPRESS)   # tests: prefix for TV paths

    sp = sub.add_parser("install", help="install/update the app and the movie")
    common(sp)
    sp.add_argument("--anchor", help="build in the measured anchor, e.g. 1:26:13.42")
    sp.add_argument("--movie", default=str(DEFAULT_MOVIE), help="movie file (default lgtv/movie/movie.mp4)")
    sp.add_argument("--usb", action="store_true", help="play the movie from a USB stick instead of internal storage")
    sp.add_argument("--usb-path", help="exact path of the movie on the TV's USB drive")
    sp.add_argument("--no-movie", action="store_true", help="update the app only")
    sp.add_argument("--launch", action="store_true", help="open the app afterwards")
    sp.add_argument("--http-port", type=int, default=0, help="port for the download server (default: any)")

    for name, desc in [("status", "show what's on the TV"), ("launch", "open the app on the TV")]:
        common(sub.add_parser(name, help=desc))
    sp = sub.add_parser("build", help="only build dist/<app id>.ipk (no TV needed)")
    sp.add_argument("--anchor", help="build in the measured anchor, e.g. 1:26:13.42")
    sp.add_argument("--app-id", default=default_id, help=f"default {default_id}")

    sp = sub.add_parser("uninstall", help="remove the app (and the stored movie)")
    common(sp)
    sp.add_argument("--keep-movie", action="store_true")

    args = p.parse_args(argv)
    if args.cmd == "build":
        ipk, version = build_ipk(args.app_id, args.anchor, time.strftime("%Y-%m-%dT%H:%M:%S") + " manual")
        out = ROOT / "dist" / f"{args.app_id}_{version}_all.ipk"
        out.parent.mkdir(exist_ok=True)
        out.write_bytes(ipk)
        log(f"wrote {out} ({len(ipk) // 1024} KB, movie not included)")
        return
    tv = TV(args)
    try:
        if args.cmd == "install":
            tv.checks()
            server = FileServer(args.tv, args.http_port)
            try:
                tv.install_app(server)
                if not args.no_movie:
                    tv.place_movie(server)
            finally:
                server.close()
            if args.launch:
                tv.launch()
            log("\nDone. On the TV: open Midnight. ▼ › Test: countdown in 3 min to check timing.")
        elif args.cmd == "status":
            tv.checks()
            tv.status()
        elif args.cmd == "launch":
            tv.launch()
        elif args.cmd == "uninstall":
            tv.uninstall()
    finally:
        tv.tn.close()


if __name__ == "__main__":
    main()
