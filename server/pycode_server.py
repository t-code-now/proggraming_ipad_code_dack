#!/usr/bin/env python3
"""
PyCode server — run your iPad code on this computer's real Python.

    python pycode_server.py

Your code is edited on the iPad (no lag) and only runs here, so every library
works: PyTorch, TensorFlow, GPU, OpenCV, databases, sockets, threads, subprocess…

Only the Python standard library is needed (Python 3.9+). Because the PyCode app is
served over HTTPS, Safari only allows an encrypted connection (wss://). The server
therefore starts a free Cloudflare tunnel when `cloudflared` is installed:
    macOS:   brew install cloudflared
    Windows: winget install --id Cloudflare.cloudflared
    Linux:   https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
Options: --port, --projects DIR, --no-tunnel, --app-url URL, --python PATH, --new-token
"""
import argparse
import ast
import asyncio
import base64
import hashlib
import hmac
import json
import os
import platform
import re
import secrets
import shutil
import signal
import socket
import struct
import subprocess
import sys
import time
from pathlib import Path

APP_URL = "https://t-code-now.github.io/proggraming_ipad_code_dack/"
CONFIG_DIR = Path.home() / ".pycode"
IS_WINDOWS = os.name == "nt"
MAX_SYNC_BYTES = 20_000_000
IGNORED_DIRS = {"__pycache__", ".git", ".venv", "venv", "env", "node_modules", ".mypy_cache", ".pytest_cache", ".ipynb_checkpoints"}
IMAGE_START = b"\x1b]pycode-image;"
IMAGE_END = b"\x07"

# import name -> pip name for common packages whose names differ
IMPORT_MAP = {
    "sklearn": "scikit-learn", "cv2": "opencv-python", "PIL": "pillow", "bs4": "beautifulsoup4", "yaml": "pyyaml",
    "dateutil": "python-dateutil", "skimage": "scikit-image", "Crypto": "pycryptodome", "dotenv": "python-dotenv",
    "jwt": "PyJWT", "attr": "attrs", "docx": "python-docx", "pptx": "python-pptx", "fitz": "pymupdf",
    "serial": "pyserial", "telegram": "python-telegram-bot", "discord": "discord.py", "github": "PyGithub",
    "magic": "python-magic", "OpenGL": "PyOpenGL", "wx": "wxPython", "gi": "PyGObject", "usb": "pyusb",
    "google.generativeai": "google-generativeai", "torch": "torch", "tf": "tensorflow", "Levenshtein": "python-Levenshtein",
}

MPL_BACKEND = '''
import base64, io, sys
from matplotlib.backends.backend_agg import FigureCanvasAgg as FigureCanvas
from matplotlib.backend_bases import FigureManagerBase as FigureManager
from matplotlib._pylab_helpers import Gcf
def show(*args, **kwargs):
    for manager in Gcf.get_all_fig_managers():
        buf = io.BytesIO()
        manager.canvas.figure.savefig(buf, format="png", dpi=110, bbox_inches="tight")
        out = sys.__stdout__.buffer if hasattr(sys.__stdout__, "buffer") else None
        data = b"\\x1b]pycode-image;" + base64.b64encode(buf.getvalue()) + b"\\x07"
        if out:
            sys.__stdout__.flush(); out.write(data); out.flush()
    Gcf.destroy_all()
'''

# runs before the user's program: show remaining figures at exit (like the iPad runtime)
SITE_CUSTOMIZE = '''
import atexit, sys, signal
try:  # make Stop (Ctrl+C) raise KeyboardInterrupt even if the server was started in the background
    signal.signal(signal.SIGINT, signal.default_int_handler)
except (ValueError, OSError):
    pass
def _pycode_show_figures():
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is not None and plt.get_fignums():
        try:
            plt.show()
        except Exception:
            pass
atexit.register(_pycode_show_figures)
'''


def log(msg):
    print(time.strftime("%H:%M:%S"), msg, flush=True)


# ---------------------------------------------------------------- WebSocket (RFC 6455)
class WebSocket:
    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer
        self.lock = asyncio.Lock()
        self.closed = False

    async def recv(self):
        """Returns a text message, or None when the connection closes."""
        message = b""
        while True:
            head = await self.reader.readexactly(2)
            fin, opcode = head[0] & 0x80, head[0] & 0x0F
            masked, length = head[1] & 0x80, head[1] & 0x7F
            if length == 126:
                length = struct.unpack(">H", await self.reader.readexactly(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", await self.reader.readexactly(8))[0]
            if length > 512 * 1024 * 1024:
                raise ConnectionError("message too large")
            mask = await self.reader.readexactly(4) if masked else b"\0\0\0\0"
            payload = bytearray(await self.reader.readexactly(length))
            for i in range(length):
                payload[i] ^= mask[i % 4]
            if opcode == 8:
                await self.close()
                return None
            if opcode == 9:
                await self._send_frame(10, bytes(payload))
                continue
            if opcode == 10:
                continue
            message += payload
            if fin:
                return message.decode("utf-8", "replace")

    async def _send_frame(self, opcode, data):
        if self.closed:
            return
        n = len(data)
        if n < 126:
            header = struct.pack(">BB", 0x80 | opcode, n)
        elif n < 65536:
            header = struct.pack(">BBH", 0x80 | opcode, 126, n)
        else:
            header = struct.pack(">BBQ", 0x80 | opcode, 127, n)
        async with self.lock:
            self.writer.write(header + data)
            await self.writer.drain()

    async def send(self, obj):
        try:
            await self._send_frame(1, json.dumps(obj).encode())
        except (ConnectionError, RuntimeError):
            self.closed = True

    async def close(self):
        if not self.closed:
            try:
                await self._send_frame(8, b"")
            except Exception:
                pass
            self.closed = True
        try:
            self.writer.close()
        except Exception:
            pass


async def handshake(reader, writer):
    request = await reader.readuntil(b"\r\n\r\n")
    lines = request.decode("latin-1").split("\r\n")
    headers = {k.strip().lower(): v.strip() for k, v in (l.split(":", 1) for l in lines[1:] if ":" in l)}
    if headers.get("upgrade", "").lower() != "websocket":
        body = b"PyCode server is running. Connect from the PyCode app on your iPad.\n"
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: "
                     + str(len(body)).encode() + b"\r\nConnection: close\r\n\r\n" + body)
        await writer.drain()
        writer.close()
        return None
    accept = base64.b64encode(hashlib.sha1((headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
    writer.write(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
    await writer.drain()
    return WebSocket(reader, writer)


# ---------------------------------------------------------------- helpers
def safe_join(root: Path, rel: str) -> Path:
    p = (root / rel).resolve()
    if p != root and root not in p.parents:
        raise ValueError(f"path outside project: {rel}")
    return p


def missing_imports(code_by_file, project: Path, python: str):
    """Third-party top-level imports that the chosen interpreter cannot import yet."""
    names = set()
    local = {Path(p).stem for p in code_by_file} | {Path(p).parts[0] for p in code_by_file if len(Path(p).parts) > 1}
    for code in code_by_file.values():
        try:
            tree = ast.parse(code)
        except SyntaxError:
            continue
        optional = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Try):
                for sub in node.body:
                    optional.update(id(n) for n in ast.walk(sub))
        for n in ast.walk(tree):
            if id(n) in optional:
                continue
            if isinstance(n, ast.Import):
                names.update(a.name.split(".")[0] for a in n.names)
            elif isinstance(n, ast.ImportFrom) and n.level == 0 and n.module:
                names.add(n.module.split(".")[0])
    names -= local
    if not names:
        return []
    probe = ("import importlib.util, sys, json\n"
             "names = json.loads(sys.argv[1])\n"
             "std = set(getattr(sys, 'stdlib_module_names', ())) | set(sys.builtin_module_names)\n"
             "print(json.dumps([n for n in names if n not in std and importlib.util.find_spec(n) is None]))")
    try:
        out = subprocess.run([python, "-c", probe, json.dumps(sorted(names))], capture_output=True, text=True, cwd=project, timeout=60)
        return [IMPORT_MAP.get(n, n) for n in json.loads(out.stdout or "[]")]
    except Exception:
        return []


TRACE_RE = re.compile(r'File "([^"]+)", line (\d+)')
ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


class Session:
    """One connected iPad."""

    def __init__(self, ws, args):
        self.ws, self.args = ws, args
        self.proc = None
        self.helper_dir = CONFIG_DIR / "helpers"
        self.helper_dir.mkdir(parents=True, exist_ok=True)
        (self.helper_dir / "pycode_mpl.py").write_text(MPL_BACKEND)
        (self.helper_dir / "sitecustomize.py").write_text(SITE_CUSTOMIZE)
        self.project = None
        self.starting = False
        self.stdin_queue = []

    def project_dir(self, workspace):
        name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", workspace or "default").strip(". ") or "default"
        d = (Path(self.args.projects).expanduser() / name).resolve()
        d.mkdir(parents=True, exist_ok=True)
        return d

    def write_files(self, msg):
        self.project = self.project_dir(msg.get("workspace"))
        for f in msg.get("files", []):
            p = safe_join(self.project, f["path"])
            p.parent.mkdir(parents=True, exist_ok=True)
            if "data" in f:
                p.write_bytes(base64.b64decode(f["data"]))
            else:
                p.write_text(f["content"], encoding="utf-8", newline="")
        # files deleted on the iPad are deleted here too (only inside the PyCode project folder)
        listing = set(msg.get("listing", []))
        if listing:
            for p in self.walk():
                rel = p.relative_to(self.project).as_posix()
                if rel not in listing and p.stat().st_mtime < self.last_sync:
                    p.unlink(missing_ok=True)

    def walk(self):
        for dirpath, dirnames, filenames in os.walk(self.project):
            dirnames[:] = [d for d in dirnames if d not in IGNORED_DIRS and not d.startswith(".")]
            for fn in filenames:
                if not fn.startswith(".pycode"):
                    yield Path(dirpath) / fn

    async def sync_back(self, since):
        listing, changed, total = [], [], 0
        for p in self.walk():
            rel = p.relative_to(self.project).as_posix()
            listing.append(rel)
            st = p.stat()
            if st.st_mtime >= since - 1 and total + st.st_size <= MAX_SYNC_BYTES and rel.split("/")[-1] != ".DS_Store":
                total += st.st_size
                changed.append({"path": rel, "data": base64.b64encode(p.read_bytes()).decode()})
        self.last_sync = time.time()
        await self.ws.send({"type": "files", "listing": listing, "changed": changed})

    def env(self):
        env = dict(os.environ)
        env["PYTHONUNBUFFERED"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        env["MPLBACKEND"] = "module://pycode_mpl"
        env["PYTHONPATH"] = os.pathsep.join([str(self.helper_dir), str(self.project)] + ([env["PYTHONPATH"]] if env.get("PYTHONPATH") else []))
        env["FORCE_COLOR"] = "1"
        env.pop("PYTHONSTARTUP", None)
        return env

    async def stream(self, pipe, kind):
        buf = b""
        decoder = __import__("codecs").getincrementaldecoder("utf-8")("replace")
        while True:
            chunk = await pipe.read(65536)
            if not chunk:
                break
            buf += chunk
            # pull out matplotlib images sent by the backend
            while True:
                start = buf.find(IMAGE_START)
                if start < 0:
                    # keep a possible partial marker at the end
                    keep = 0
                    for k in range(1, len(IMAGE_START)):
                        if buf.endswith(IMAGE_START[:k]):
                            keep = k
                    text, buf = (buf[:-keep], buf[-keep:]) if keep else (buf, b"")
                    break
                end = buf.find(IMAGE_END, start)
                if end < 0:
                    text, buf = buf[:start], buf[start:]
                    break
                if start:
                    await self.emit_text(kind, decoder.decode(buf[:start]))
                await self.ws.send({"type": "image", "data": buf[start + len(IMAGE_START):end].decode()})
                buf = buf[end + 1:]
            else:
                text = b""
            if text:
                await self.emit_text(kind, decoder.decode(text))
        if buf:
            await self.emit_text(kind, decoder.decode(buf, final=True))

    async def emit_text(self, kind, text):
        if not text:
            return
        if self.project:
            text = text.replace(str(self.project) + os.sep, "")
        if kind == "err":
            self.stderr_tail = (self.stderr_tail + ANSI_RE.sub("", text))[-20000:]
        await self.ws.send({"type": kind, "text": text})

    async def run_process(self, cmd, cwd, msg_id, report_errors=True):
        self.stderr_tail = ""
        start = time.time()
        kwargs = {}
        if IS_WINDOWS:
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        else:
            kwargs["start_new_session"] = True
        self.proc = await asyncio.create_subprocess_exec(
            *cmd, cwd=str(cwd), env=self.env(),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, **kwargs)
        self.starting = False
        for data, eof in self.stdin_queue:
            self.write_stdin(data, eof)
        self.stdin_queue.clear()
        await asyncio.gather(self.stream(self.proc.stdout, "out"), self.stream(self.proc.stderr, "err"))
        code = await self.proc.wait()
        self.proc = None
        if report_errors and code not in (0, None):
            await self.report_error()
        return code, int((time.time() - start) * 1000)

    async def report_error(self):
        tail = self.stderr_tail
        if "Traceback" not in tail and "Error" not in tail:
            return
        hits = [(f, int(l)) for f, l in TRACE_RE.findall(tail)]
        for f, line in reversed(hits):
            try:
                p = Path(f)
                p = (self.project / p) if not p.is_absolute() else p
                rel = p.resolve().relative_to(self.project).as_posix()
            except (ValueError, OSError):
                continue
            last = [l for l in tail.strip().splitlines() if l.strip()][-1]
            await self.ws.send({"type": "error", "file": rel, "line": line, "col": 1, "message": last.strip()})
            return

    async def pip(self, pip_args, msg_id=None):
        cmd = [self.args.python, "-m", "pip", *pip_args, "--disable-pip-version-check"]
        await self.ws.send({"type": "info", "text": "$ pip " + " ".join(pip_args)})
        code, _ = await self.run_process(cmd, self.project or Path.home(), msg_id, report_errors=False)
        return code

    async def handle(self, msg):
        t = msg.get("type")
        mid = msg.get("id")
        if t in ("run", "repl"):
            self.starting = True
            self.stdin_queue.clear()
        if t == "run":
            self.write_files(msg)
            path = safe_join(self.project, msg["path"])
            req = self.project / "requirements.txt"
            if req.exists():
                digest = hashlib.sha256(req.read_bytes()).hexdigest()
                marker = self.project / ".pycode-requirements"
                if not marker.exists() or marker.read_text() != digest:
                    await self.ws.send({"type": "info", "text": "Installing requirements.txt…"})
                    if await self.pip(["install", "-r", "requirements.txt"]) == 0:
                        marker.write_text(digest)
            if msg.get("autoInstall", True):
                code_by_file = {f.relative_to(self.project).as_posix(): f.read_text("utf-8", "replace") for f in self.walk() if f.suffix == ".py"}
                missing = missing_imports(code_by_file, self.project, self.args.python)
                if missing:
                    await self.ws.send({"type": "info", "text": "Auto-installing missing packages: " + ", ".join(missing)})
                    await self.pip(["install", *missing])
            started = time.time()
            code, ms = await self.run_process([self.args.python, "-u", str(path), *msg.get("args", [])], path.parent, mid)
            await self.sync_back(started)
            await self.ws.send({"type": "done", "id": mid, "code": code, "ms": ms})
        elif t == "repl":
            self.write_files(msg)
            started = time.time()
            code, _ = await self.run_process([self.args.python, "-u", "-i", "-q"], self.project, mid, report_errors=False)
            await self.sync_back(started)
            await self.ws.send({"type": "done", "id": mid, "code": code})
        elif t == "pip":
            code = await self.pip(msg.get("args", []))
            await self.ws.send({"type": "done", "id": mid, "code": code})
        elif t == "packages":
            out = await asyncio.to_thread(subprocess.run, [self.args.python, "-m", "pip", "list", "--format", "json", "--disable-pip-version-check"], capture_output=True, text=True)
            try:
                lst = [[p["name"], p["version"]] for p in json.loads(out.stdout)]
            except Exception:
                lst = []
            await self.ws.send({"type": "done", "id": mid, "list": lst})
        elif t == "show":
            out = await asyncio.to_thread(subprocess.run, [self.args.python, "-m", "pip", "show", msg.get("name", ""), "--disable-pip-version-check"], capture_output=True, text=True)
            await self.ws.send({"type": "done", "id": mid, "text": out.stdout.strip()})

    def write_stdin(self, data: bytes, eof=False):
        if self.starting and not self.proc:
            self.stdin_queue.append((data, eof))
            return
        if self.proc and self.proc.stdin and not self.proc.stdin.is_closing():
            if data:
                self.proc.stdin.write(data)
            if eof:
                self.proc.stdin.close()

    def interrupt(self, force=False):
        proc = self.proc
        if not proc or proc.returncode is not None:
            return
        try:
            if force:
                if IS_WINDOWS:
                    proc.kill()
                else:
                    os.killpg(proc.pid, signal.SIGKILL)
            elif IS_WINDOWS:
                proc.send_signal(signal.CTRL_BREAK_EVENT)
            else:
                os.killpg(proc.pid, signal.SIGINT)
        except (ProcessLookupError, OSError):
            pass
        if not force:
            asyncio.get_running_loop().call_later(2.5, lambda: self.proc is proc and self.interrupt(force=True))


# ---------------------------------------------------------------- real terminal (for nvim etc.)
def shell_argv(command=None):
    """The user's shell; with command, run it first and stay in the shell afterwards."""
    if IS_WINDOWS:
        ps = shutil.which("pwsh") or shutil.which("powershell")
        if ps:
            return [ps, "-NoLogo"] + (["-NoExit", "-Command", command] if command else [])
        return ["cmd.exe"] + (["/k", command] if command else [])
    sh = os.environ.get("SHELL") or shutil.which("bash") or "/bin/sh"
    return [sh, "-lc", f"{command}; exec {sh} -l"] if command else [sh, "-l"]


class PtyTerminal:
    """A pseudo-terminal on this computer, shown full-screen on the iPad (xterm.js)."""

    def __init__(self, ws, cwd, cols, rows, command=None):
        self.ws, self.cwd, self.cols, self.rows = ws, cwd, max(cols, 10), max(rows, 4)
        self.command = command
        self.proc = None  # Windows (pywinpty)
        self.pid = self.fd = None  # POSIX
        self.closed = False

    def env(self):
        env = dict(os.environ)
        env.update(TERM="xterm-256color", COLORTERM="truecolor", PYCODE_TERMINAL="1")
        return env

    async def start(self):
        argv = shell_argv(self.command)
        if IS_WINDOWS:
            try:
                from winpty import PtyProcess
            except ImportError:
                await self.out("\x1b[90mInstalling pywinpty (needed for the terminal on Windows)…\x1b[0m\r\n")
                r = await asyncio.to_thread(subprocess.run, [sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "pywinpty"], capture_output=True, text=True)
                if r.returncode != 0:
                    await self.out(f"Could not install pywinpty:\r\n{r.stderr}\r\nRun: {sys.executable} -m pip install pywinpty\r\n")
                    return False
                from winpty import PtyProcess
            self.proc = PtyProcess.spawn(argv, cwd=str(self.cwd), env=self.env(), dimensions=(self.rows, self.cols))
            asyncio.ensure_future(self.pump_windows())
        else:
            import pty
            self.pid, self.fd = pty.fork()
            if self.pid == 0:  # child
                try:
                    os.chdir(self.cwd)
                    os.execvpe(argv[0], argv, self.env())
                finally:
                    os._exit(127)
            self.resize(self.cols, self.rows)
            asyncio.ensure_future(self.pump_posix())
        log(f"terminal started: {' '.join(argv)}")
        return True

    async def out(self, text):
        if text:
            await self.ws.send({"type": "pty-out", "data": text})

    async def pump_posix(self):
        import codecs
        loop = asyncio.get_running_loop()
        dec = codecs.getincrementaldecoder("utf-8")("replace")
        q = asyncio.Queue()

        def readable():
            try:
                data = os.read(self.fd, 65536)
            except OSError:
                data = b""
            q.put_nowait(data)
            if not data:
                loop.remove_reader(self.fd)

        loop.add_reader(self.fd, readable)
        while True:
            data = await q.get()
            if not data:
                break
            # merge what is already queued into one message (fast output, e.g. nvim redraws)
            while not q.empty() and data:
                more = q.get_nowait()
                if not more:
                    q.put_nowait(b"")
                    break
                data += more
            await self.out(dec.decode(data))
        code = 0
        try:
            _, status = os.waitpid(self.pid, 0)
            code = os.waitstatus_to_exitcode(status)
        except ChildProcessError:
            pass
        await self.exited(code)

    async def pump_windows(self):
        while True:
            try:
                data = await asyncio.to_thread(self.proc.read, 65536)
            except EOFError:
                break
            except Exception:
                if not self.proc.isalive():
                    break
                await asyncio.sleep(0.01)
                continue
            await self.out(data)
        await self.exited(self.proc.exitstatus or 0)

    async def exited(self, code):
        if not self.closed:
            self.closed = True
            await self.ws.send({"type": "pty-exit", "code": code})

    def write(self, data):
        if self.closed:
            return
        try:
            if self.proc is not None:
                self.proc.write(data)
            elif self.fd is not None:
                os.write(self.fd, data.encode())
        except OSError:
            pass

    def resize(self, cols, rows):
        self.cols, self.rows = max(int(cols), 10), max(int(rows), 4)
        try:
            if self.proc is not None:
                self.proc.setwinsize(self.rows, self.cols)
            elif self.fd is not None:
                import fcntl, termios
                fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", self.rows, self.cols, 0, 0))
        except Exception:
            pass

    def close(self):
        try:
            if self.proc is not None:
                self.proc.terminate(force=True)
            elif self.pid:
                os.kill(self.pid, signal.SIGHUP)
                os.close(self.fd)
        except Exception:
            pass


async def client(reader, writer, args, token):
    peer = writer.get_extra_info("peername")
    try:
        ws = await HOOKS["handshake"](reader, writer)
    except Exception:
        writer.close()
        return
    if ws is None:
        return
    try:
        first = json.loads(await asyncio.wait_for(ws.recv(), 15) or "{}")
    except Exception:
        await ws.close()
        return
    if first.get("type") != "auth" or not hmac.compare_digest(str(first.get("token", "")), token):
        log(f"rejected connection (wrong token) from {peer}")
        await ws.send({"type": "auth-failed"})
        await asyncio.sleep(1)
        await ws.close()
        return
    await ws.send({"type": "hello", **HOOKS["hello"](args)})
    log(f"iPad connected ({peer[0] if peer else '?'})")
    session = HOOKS["session"](ws, args)
    session.last_sync = time.time()
    tasks = set()
    pty_term = None
    try:
        while True:
            raw = await ws.recv()
            if raw is None:
                break
            msg = json.loads(raw)
            t = msg.get("type")
            if t == "stdin":
                session.write_stdin(msg.get("text", "").encode())
            elif t == "eof":
                session.write_stdin(b"", eof=True)
            elif t == "interrupt":
                session.interrupt()
            elif t == "kill":
                session.interrupt(force=True)
            elif t == "pty-open":
                if HOOKS.get("pty") is None:
                    await ws.send({"type": "pty-out", "data": "The terminal is available when connected to a computer.\r\n"})
                    await ws.send({"type": "pty-exit", "code": 1})
                    continue
                if pty_term:
                    pty_term.close()
                cwd = session.project_dir(msg.get("workspace")) if msg.get("workspace") and msg.get("inProject") else Path.home()
                pty_term = HOOKS["pty"](ws, cwd, int(msg.get("cols", 80)), int(msg.get("rows", 24)), msg.get("command"))
                try:
                    ok = await pty_term.start()
                except Exception as e:
                    import traceback
                    log("terminal failed:\n" + traceback.format_exc())
                    await ws.send({"type": "pty-out", "data": f"Could not start the terminal: {type(e).__name__}: {e}\r\n"})
                    ok = False
                if not ok:
                    pty_term = None
                    await ws.send({"type": "pty-exit", "code": 1})
            elif t == "pty-in":
                if pty_term:
                    pty_term.write(msg.get("data", ""))
            elif t == "pty-resize":
                if pty_term:
                    pty_term.resize(msg.get("cols", 80), msg.get("rows", 24))
            elif t == "pty-close":
                if pty_term:
                    pty_term.close()
                    pty_term = None
            else:
                async def run(m=msg):
                    try:
                        await session.handle(m)
                    except Exception as e:  # report instead of dropping the connection
                        await ws.send({"type": "err", "text": f"[PyCode server] {type(e).__name__}: {e}\n"})
                        await ws.send({"type": "done", "id": m.get("id"), "code": 1})
                task = asyncio.ensure_future(run())
                tasks.add(task)
                task.add_done_callback(tasks.discard)
    except (asyncio.IncompleteReadError, ConnectionError):
        pass
    finally:
        session.interrupt(force=True)
        if pty_term:
            pty_term.close()
        await ws.close()
        log("iPad disconnected")


def tailscale_addresses():
    """Tailscale (100.64.0.0/10) addresses: direct, encrypted connections from any network."""
    exe = shutil.which("tailscale")
    if not exe and IS_WINDOWS:
        c = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Tailscale" / "tailscale.exe"
        exe = str(c) if c.is_file() else None
    if not exe and Path("/Applications/Tailscale.app/Contents/MacOS/Tailscale").exists():
        exe = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    if not exe:
        return []
    try:
        out = subprocess.run([exe, "ip", "-4"], capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return []
    return [ip for ip in out.split() if re.match(r"^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.", ip)]


def lan_addresses():
    """This computer's addresses on the home network and on Tailscale (direct, low-latency connections)."""
    ips = set(tailscale_addresses())
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("192.0.2.1", 9))  # no packet is sent; picks the outgoing interface
            ips.add(sock.getsockname()[0])
    except OSError:
        pass
    private = re.compile(r"^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)")
    return sorted(ip for ip in ips if private.match(ip))


def default_hello(args):
    version = subprocess.run([args.python, "-c", "import sys;print(sys.version.split()[0])"], capture_output=True, text=True).stdout.strip()
    hello = {"version": version, "host": socket.gethostname(), "platform": f"{platform.system()} {platform.machine()}"}
    if getattr(args, "lan", False):
        hello["lan"] = [f"ws://{ip}:{args.port}" for ip in getattr(args, "lan_ips", [])]
    return hello


# Replaceable pieces, so the same server can run embedded in the iPad app (no subprocesses there).
HOOKS = {"hello": default_hello, "session": lambda ws, args: Session(ws, args), "handshake": handshake, "pty": PtyTerminal}


def load_token(new=False):
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    f = CONFIG_DIR / "token"
    if new or not f.exists():
        f.write_text(secrets.token_urlsafe(24))
        try:
            f.chmod(0o600)
        except OSError:
            pass
    return f.read_text().strip()


def find_cloudflared():
    exe = shutil.which("cloudflared")
    if exe:
        return exe
    # A terminal opened before installing (e.g. winget) has a stale PATH: look in the usual places.
    candidates = []
    for var in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
        base = os.environ.get(var)
        if base:
            candidates += [Path(base) / "cloudflared" / "cloudflared.exe",
                           Path(base) / "Microsoft" / "WinGet" / "Links" / "cloudflared.exe"]
    candidates += [Path("/opt/homebrew/bin/cloudflared"), Path("/usr/local/bin/cloudflared")]
    for c in candidates:
        if c.is_file():
            return str(c)
    return None


async def start_tunnel(port):
    exe = find_cloudflared()
    if not exe:
        return None, None
    proc = await asyncio.create_subprocess_exec(
        exe, "tunnel", "--no-autoupdate", "--url", f"http://127.0.0.1:{port}",
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
    deadline = time.time() + 45
    url = None
    while time.time() < deadline:
        try:
            line = await asyncio.wait_for(proc.stderr.readline(), deadline - time.time())
        except asyncio.TimeoutError:
            break
        if not line:
            break
        m = re.search(rb"https://[a-z0-9-]+\.trycloudflare\.com", line)
        if m:
            url = m.group(0).decode().replace("https://", "wss://")
            break

    async def drain():
        while await proc.stderr.readline():
            pass
    asyncio.ensure_future(drain())
    return proc, url


def print_pairing(url, token, app_url):
    from urllib.parse import quote
    link = f"{app_url}#remote={quote(url, safe='')}&token={quote(token, safe='')}"
    print("\n" + "=" * 70)
    print(" PyCode server is ready")
    print("=" * 70)
    print(f" Server address: {url}")
    print(f" Token:          {token}")
    print("\n Open this link on the iPad (AirDrop / Messages / Mail it to yourself):")
    print(f"\n   {link}\n")
    try:
        import qrcode  # optional: pip install qrcode
        qr = qrcode.QRCode(border=1)
        qr.add_data(link)
        qr.make()
        print(" …or scan this QR code with the iPad camera:\n")
        qr.print_ascii(invert=True)
    except ImportError:
        print(" (tip: `pip install qrcode` to show a QR code you can scan with the iPad)")
    print("=" * 70 + "\n", flush=True)


def setup_nvchad():
    """One-time install of Neovim + NvChad and what its plugins need (git, ripgrep, node, a C compiler)."""
    def run(cmd):
        print("\n$ " + " ".join(cmd), flush=True)
        try:
            return subprocess.run(cmd).returncode
        except FileNotFoundError:
            print(f"  {cmd[0]} not found")
            return 127
    if IS_WINDOWS:
        if not shutil.which("winget"):
            print("winget is missing: install 'App Installer' from the Microsoft Store, then run this again.")
            return 1
        failed = []
        for pkg in ["Neovim.Neovim", "Git.Git", "BurntSushi.ripgrep.MSVC", "OpenJS.NodeJS.LTS", "zig.zig"]:
            # (winget exits non-zero also when the package is already installed)
            if run(["winget", "install", "--id", pkg, "-e", "--accept-source-agreements", "--accept-package-agreements"]) not in (0, -1978335189):
                failed.append(pkg)
        if failed:
            print("\n! Not installed: " + ", ".join(failed))
            print("  Some packages install only for a regular user: if this window runs as administrator,")
            print("  open a normal PowerShell (not 'Run as administrator') and run:")
            for pkg in failed:
                print(f"    winget install --id {pkg} -e")
        config = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "nvim"
        git = shutil.which("git") or r"C:\Program Files\Git\cmd\git.exe"
    elif sys.platform == "darwin":
        if not shutil.which("brew"):
            print("Homebrew is missing: install it from https://brew.sh, then run this again.")
            return 1
        run(["brew", "install", "neovim", "git", "ripgrep", "node"])
        config = Path.home() / ".config" / "nvim"
        git = "git"
    else:
        print("Install Neovim 0.10+, git, ripgrep, node and gcc with your package manager, then run this again.")
        config = Path.home() / ".config" / "nvim"
        git = "git"
    if config.exists():
        print(f"\n{config} already exists: keeping your Neovim configuration.")
    elif run([git, "clone", "https://github.com/NvChad/starter", str(config)]) == 0:
        shutil.rmtree(config / ".git", ignore_errors=True)
        print(f"\nNvChad installed in {config}.")
    print("\nDone. Open a NEW terminal window (so the new programs are found), start the server,")
    print("then on the iPad open the computer terminal and type: nvim")
    print("The first start downloads NvChad's plugins (about a minute).")
    return 0


async def main():
    ap = argparse.ArgumentParser(description="Run PyCode (iPad) programs on this computer.")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1", help="bind address (default: local only; the tunnel connects locally)")
    ap.add_argument("--projects", default=str(Path.home() / "PyCodeProjects"), help="folder where iPad projects are stored")
    ap.add_argument("--python", default=sys.executable, help="Python interpreter used to run programs (e.g. a venv/conda python)")
    ap.add_argument("--no-tunnel", action="store_true", help="do not start a cloudflared tunnel")
    ap.add_argument("--app-url", default=APP_URL)
    ap.add_argument("--new-token", action="store_true", help="generate a new secret token (disconnects paired iPads)")
    ap.add_argument("--lan", action="store_true",
                    help="also accept direct connections from the home network (no lag in the terminal; "
                         "unencrypted on the local network, so use it only on a network you trust)")
    ap.add_argument("--setup-nvchad", action="store_true", help="install Neovim + NvChad on this computer (one time) and exit")
    args = ap.parse_args()
    if args.setup_nvchad:
        setup_nvchad()
        return
    if args.lan and args.host == "127.0.0.1":
        args.host = "0.0.0.0"
    args.lan_ips = lan_addresses() if args.lan else []
    token = load_token(args.new_token)
    Path(args.projects).expanduser().mkdir(parents=True, exist_ok=True)

    try:
        server = await asyncio.start_server(lambda r, w: client(r, w, args, token), args.host, args.port, limit=2**26)
    except OSError as e:
        if e.errno in (98, 48, 10048):  # address in use (Linux, macOS, Windows)
            print(f"\n! Port {args.port} is already in use: a PyCode server is probably still running in another window.")
            print("  Close that window (or press Ctrl+C in it) and run this again.")
            if IS_WINDOWS:
                print(f"  Or stop it with: Get-NetTCPConnection -LocalPort {args.port} -State Listen | "
                      "ForEach-Object {{ Stop-Process -Id $_.OwningProcess -Force }}")
            print(f"  (Or use another port: --port {args.port + 1})\n")
            return
        raise
    log(f"listening on {args.host}:{args.port} — projects in {Path(args.projects).expanduser()} — python {args.python}")

    tunnel = None
    url = f"ws://{'127.0.0.1' if args.host == '0.0.0.0' else args.host}:{args.port}"
    if not args.no_tunnel:
        tunnel, turl = await start_tunnel(args.port)
        if turl:
            url = turl
        elif tunnel is None:
            print("\n! cloudflared is not installed, so the iPad cannot reach this computer yet.")
            print("  Safari only allows encrypted (wss://) connections from the PyCode app. Install it and run again:")
            print("    macOS:   brew install cloudflared")
            print("    Windows: winget install --id Cloudflare.cloudflared")
            print("    Linux:   see https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/")
            print("  (Or put this server behind any HTTPS tunnel/proxy, e.g. Tailscale serve, and use --no-tunnel.)\n")
        else:
            print("! cloudflared started but did not report an address; check your internet connection.")
    if url.startswith("ws://127.0.0.1") and args.lan_ips:
        # no tunnel: pair with the Tailscale / home-network address (fixed, so pairing once is enough)
        best = sorted(args.lan_ips, key=lambda ip: not ip.startswith("100."))[0]
        url = f"ws://{best}:{args.port}"
    print_pairing(url, token, args.app_url)
    if args.lan:
        addrs = args.lan_ips
        print(" Direct addresses (used automatically by the iPad app's terminal):", ", ".join(f"ws://{a}:{args.port}" for a in addrs) or "none found")
        if not any(a.startswith("100.") for a in addrs):
            print(" Tip: install Tailscale on this computer and the iPad for a direct connection from any network.")
        if IS_WINDOWS:
            print(" If Windows asks whether to allow Python on private networks, choose Allow.")
        print()
    try:
        async with server:
            await server.serve_forever()
    finally:
        if tunnel and tunnel.returncode is None:
            tunnel.terminate()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nPyCode server stopped.")
