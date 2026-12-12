"""
PyCode for iPad — the embedded side of the native app.

The app starts this module on a background thread. It serves the PyCode web interface
from the app bundle on http://127.0.0.1:<port>/ (with the COOP/COEP headers the editor
needs) and speaks the same WebSocket protocol as server/pycode_server.py, so the editor
uses it exactly like "run on computer" — but the code runs here, natively, on the iPad.

iOS does not allow child processes, so programs, the REPL and pip run in-process on a
worker thread with redirected stdin/stdout/stderr. Stop raises KeyboardInterrupt in that
thread (PyThreadState_SetAsyncExc); blocking sleep()/input() wake up in small slices so
Stop is immediate.
"""
import asyncio
import builtins
import code as codemod
import ctypes
import importlib
import importlib.metadata
import importlib.util
import io
import mimetypes
import os
import platform
import queue
import runpy
import site
import sys
import threading
import time
import traceback
from pathlib import Path
from types import SimpleNamespace

import pycode_server as srv

PORT = 8765
SITE_DIR = None
_real_sleep = time.sleep


def log(msg):
    try:
        sys.__stderr__.write(f"[pycode] {msg}\n")
        sys.__stderr__.flush()
    except Exception:
        pass


srv.log = log


# ---------------------------------------------------------------- static files (the web app)
WEBROOT = None
DATA_DIR = None
SECURITY_HEADERS = (
    b"Cross-Origin-Opener-Policy: same-origin\r\n"
    b"Cross-Origin-Embedder-Policy: require-corp\r\n"
    b"Cross-Origin-Resource-Policy: cross-origin\r\n"
)
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("application/manifest+json", ".webmanifest")


async def app_handshake(reader, writer):
    request = await reader.readuntil(b"\r\n\r\n")
    lines = request.decode("latin-1").split("\r\n")
    headers = {k.strip().lower(): v.strip() for k, v in (l.split(":", 1) for l in lines[1:] if ":" in l)}
    if headers.get("upgrade", "").lower() == "websocket":
        import base64, hashlib
        accept = base64.b64encode(hashlib.sha1((headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
        writer.write(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
        await writer.drain()
        return srv.WebSocket(reader, writer)
    # plain HTTP: serve the web app
    try:
        method, target, _ = lines[0].split(" ", 2)
    except ValueError:
        writer.close()
        return None
    from urllib.parse import unquote, urlsplit
    if method == "POST" and urlsplit(target).path == "/__log":
        # diagnostics from the web interface (errors in workers etc.), kept in Documents
        n = min(int(headers.get("content-length", "0") or 0), 256 * 1024)
        body = await reader.readexactly(n) if n else b""
        text = body.decode("utf-8", "replace")
        log("web: " + text)
        if DATA_DIR is not None:
            try:
                with open(DATA_DIR / "PyCode-log.txt", "a", encoding="utf-8") as f:
                    f.write(time.strftime("%H:%M:%S ") + text + "\n")
            except OSError:
                pass
        writer.write(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        try:
            await writer.drain()
        finally:
            writer.close()
        return None
    rel = unquote(urlsplit(target).path).lstrip("/") or "index.html"
    root = WEBROOT.resolve()
    path = (root / rel).resolve()
    if root not in path.parents and path != root or not path.is_file():
        path = root / "index.html" if "." not in rel.rsplit("/", 1)[-1] else None
    if path is None or not path.is_file():
        body, status, ctype = b"Not found", b"404 Not Found", "text/plain"
    else:
        body, status = path.read_bytes(), b"200 OK"
        ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    head = (b"HTTP/1.1 " + status + b"\r\nContent-Type: " + ctype.encode() + b"\r\nContent-Length: " + str(len(body)).encode() +
            b"\r\nCache-Control: no-cache\r\n" + SECURITY_HEADERS + b"Connection: close\r\n\r\n")
    writer.write(head + (body if method != "HEAD" else b""))
    try:
        await writer.drain()
    finally:
        writer.close()
    return None


# ---------------------------------------------------------------- redirected stdio
class StreamOut(io.TextIOBase):
    """stdout/stderr of the user's program: buffered and sent to the iPad terminal."""

    def __init__(self, sink, kind):
        self.sink, self.kind = sink, kind

    def writable(self):
        return True

    def isatty(self):
        return False

    @property
    def encoding(self):
        return "utf-8"

    def write(self, s):
        if not isinstance(s, str):
            s = str(s)
        if s:
            self.sink.push(self.kind, s)
        return len(s)

    def flush(self):
        pass


class StreamIn(io.TextIOBase):
    """stdin of the user's program, fed by the terminal. Wakes up often so Stop works while waiting."""

    def __init__(self):
        self.q = queue.Queue()
        self.buf = ""
        self.eof = False

    def readable(self):
        return True

    def isatty(self):
        return False

    @property
    def encoding(self):
        return "utf-8"

    def feed(self, text, eof=False):
        if text:
            self.q.put(text)
        if eof:
            self.q.put(None)

    def _more(self):
        while True:
            try:
                item = self.q.get(timeout=0.05)
            except queue.Empty:
                continue
            if item is None:
                self.eof = True
                return False
            self.buf += item
            return True

    def readline(self, size=-1):
        while "\n" not in self.buf and not self.eof:
            if not self._more():
                break
        if "\n" in self.buf:
            i = self.buf.index("\n") + 1
        else:
            i = len(self.buf)
        line, self.buf = self.buf[:i], self.buf[i:]
        return line

    def read(self, size=-1):
        while not self.eof and (size < 0 or len(self.buf) < size):
            if not self._more():
                break
        if size < 0:
            out, self.buf = self.buf, ""
        else:
            out, self.buf = self.buf[:size], self.buf[size:]
        return out


def interruptible_sleep(seconds):
    end = time.monotonic() + max(0.0, float(seconds))
    while True:
        left = end - time.monotonic()
        if left <= 0:
            return
        _real_sleep(min(left, 0.05))


# ---------------------------------------------------------------- in-process session
class InProcessSession(srv.Session):
    def __init__(self, ws, args):
        self.ws, self.args = ws, args
        self.project = None
        self.thread = None
        self.stdin = None
        self.starting = False
        self.stdin_queue = []
        self.stderr_tail = ""
        self.loop = asyncio.get_running_loop()
        self.pending = []  # [(kind, text)]
        self.pending_size = 0
        self.lock = threading.Lock()
        self.wake = asyncio.Event()

    # ---- output pump (worker thread -> websocket), batched for speed
    def push(self, kind, text):
        with self.lock:
            if self.pending and self.pending[-1][0] == kind:
                self.pending[-1] = (kind, self.pending[-1][1] + text)
            else:
                self.pending.append((kind, text))
            self.pending_size += len(text)
            big = self.pending_size > 2_000_000
        self.loop.call_soon_threadsafe(self.wake.set)
        if big:  # back-pressure for programs that print faster than the screen can show
            while self.pending_size > 500_000 and self.thread is not None:
                _real_sleep(0.01)

    async def drain_output(self):
        with self.lock:
            items, self.pending, self.pending_size = self.pending, [], 0
        for kind, text in items:
            await self.emit_text(kind, text)

    async def pump(self, thread):
        while thread.is_alive():
            self.wake.clear()
            try:
                await asyncio.wait_for(self.wake.wait(), 0.03)
            except asyncio.TimeoutError:
                pass
            await asyncio.sleep(0.015)  # batch bursts of output into one message
            await self.drain_output()
        await self.drain_output()

    # ---- running code on the worker thread
    async def in_thread(self, fn, msg_id, report_errors=True):
        self.stderr_tail = ""
        self.stdin = StreamIn()
        for data, eof in self.stdin_queue:
            self.stdin.feed(data.decode("utf-8", "replace"), eof)
        self.stdin_queue.clear()
        result = {"code": 1}
        out, err = StreamOut(self, "out"), StreamOut(self, "err")

        def target():
            saved = sys.stdin, sys.stdout, sys.stderr, sys.argv[:], os.getcwd(), time.sleep, builtins.input
            sys.stdin, sys.stdout, sys.stderr = self.stdin, out, err
            time.sleep = interruptible_sleep
            try:
                result["code"] = fn()
            except KeyboardInterrupt:
                err.write("\nKeyboardInterrupt\n")
                result["code"] = 130
            except BaseException as e:  # never let a user error kill the server thread
                err.write(f"{type(e).__name__}: {e}\n")
                result["code"] = 1
            finally:
                sys.stdin, sys.stdout, sys.stderr, sys.argv[:], cwd, time.sleep, builtins.input = saved
                try:
                    os.chdir(cwd)
                except OSError:
                    pass

        start = time.time()
        self.thread = threading.Thread(target=target, name="pycode-user", daemon=True)
        self.starting = False
        self.thread.start()
        await self.pump(self.thread)
        self.thread = None
        code = result["code"]
        if report_errors and code not in (0, None, 130):
            await self.report_error()
        return code, int((time.time() - start) * 1000)

    def run_file(self, path, args):
        project = str(self.project)
        for name, mod in list(sys.modules.items()):  # fresh project modules on every run
            f = getattr(mod, "__file__", None) or ""
            if f.startswith(project + os.sep):
                del sys.modules[name]
        importlib.invalidate_caches()
        sys.argv[:] = [str(path), *args]
        os.chdir(path.parent)
        added = [p for p in (str(path.parent), project) if p not in sys.path]
        for p in reversed(added):
            sys.path.insert(0, p)
        try:
            runpy.run_path(str(path), run_name="__main__")
            return 0
        except SystemExit as e:
            if e.code is None:
                return 0
            if isinstance(e.code, int):
                return e.code
            print(e.code, file=sys.stderr)
            return 1
        except KeyboardInterrupt:
            raise
        except BaseException as e:
            tb = traceback.TracebackException.from_exception(e)
            # hide runpy / PyCode frames, like a normal `python file.py` traceback
            tb.stack = traceback.StackSummary.from_list(
                [f for f in tb.stack if not (f.filename.endswith("runpy.py") or f.filename.endswith("pycode_ios.py") or "<frozen runpy>" in f.filename)]
            )
            sys.stderr.write("".join(tb.format()))
            return 1
        finally:
            for p in added:
                try:
                    sys.path.remove(p)
                except ValueError:
                    pass

    def repl(self):
        os.chdir(self.project)
        if str(self.project) not in sys.path:
            sys.path.insert(0, str(self.project))
        console = codemod.InteractiveConsole(locals={"__name__": "__main__", "__builtins__": builtins})

        def raw_input(prompt=""):
            sys.stderr.write(prompt)
            line = sys.stdin.readline()
            if not line:
                raise EOFError
            return line.rstrip("\n")

        console.raw_input = raw_input
        try:
            console.interact(banner="", exitmsg="")
        except SystemExit:
            pass
        return 0

    # ---- pip (in-process, into a writable user site)
    def pip_main(self, pip_args):
        from pip._internal.cli.main import main as pip_entry  # noqa
        args = list(pip_args)
        if args and args[0] == "install" and "--user" not in args and "--target" not in args:
            args[1:1] = ["--target", SITE_DIR, "--upgrade"]  # iOS has no pip "user" scheme
        os.environ.setdefault("PIP_ONLY_BINARY", ":all:")  # building from source needs a compiler and subprocesses
        os.environ["PIP_DISABLE_PIP_VERSION_CHECK"] = "1"
        os.environ["PIP_NO_INPUT"] = "1"
        os.environ["PIP_ROOT_USER_ACTION"] = "ignore"
        code = pip_entry(args)
        importlib.invalidate_caches()
        return code or 0

    async def pip(self, pip_args, msg_id=None):
        await self.ws.send({"type": "info", "text": "$ pip " + " ".join(pip_args)})
        code, _ = await self.in_thread(lambda: self.pip_main(pip_args), msg_id, report_errors=False)
        if code not in (0, None) and pip_args and pip_args[0] == "install":
            await self.ws.send({"type": "err", "text":
                "\nNote: in the iPad app pip can install pure-Python packages. Packages with compiled code "
                "(numpy, pandas, …) cannot be loaded by iOS — switch to Pyodide (status bar ▸ iPad) for those.\n"})
        return code

    def missing(self, entry):
        """Third-party modules imported by the entry file or the project modules it imports
        (not by every file in the project), which aren't installed."""
        import ast
        names = set()
        seen = set()
        todo = [Path(entry)]
        while todo:
            f = todo.pop()
            if f in seen or not f.is_file():
                continue
            seen.add(f)
            try:
                tree = ast.parse(f.read_text("utf-8", "replace"))
            except SyntaxError:
                continue
            optional = set()
            for node in ast.walk(tree):
                if isinstance(node, ast.Try):
                    for sub in node.body:
                        optional.update(id(n) for n in ast.walk(sub))
            found = []
            for n in ast.walk(tree):
                if id(n) in optional:
                    continue
                if isinstance(n, ast.Import):
                    found += [a.name for a in n.names]
                elif isinstance(n, ast.ImportFrom) and n.level == 0 and n.module:
                    found.append(n.module)
            for name in found:
                parts = name.split(".")
                local = [base / Path(*parts).with_suffix(".py") for base in (f.parent, self.project)]
                local += [base / Path(*parts) / "__init__.py" for base in (f.parent, self.project)]
                local += [base / (parts[0] + ".py") for base in (f.parent, self.project)]
                local += [base / parts[0] / "__init__.py" for base in (f.parent, self.project)]
                hit = next((p for p in local if p.is_file()), None)
                if hit:
                    todo.append(hit)
                elif not (f.parent / parts[0]).is_dir() and not (self.project / parts[0]).is_dir():
                    names.add(parts[0])
        std = set(getattr(sys, "stdlib_module_names", ())) | set(sys.builtin_module_names)
        out = []
        for n in sorted(names - std):
            try:
                if importlib.util.find_spec(n) is None:
                    out.append(srv.IMPORT_MAP.get(n, n))
            except (ImportError, ValueError):
                out.append(srv.IMPORT_MAP.get(n, n))
        return out

    async def handle(self, msg):
        t = msg.get("type")
        mid = msg.get("id")
        if t in ("run", "repl"):
            self.starting = True
            self.stdin_queue.clear()
        if t == "run":
            self.write_files(msg)
            path = srv.safe_join(self.project, msg["path"])
            if msg.get("autoInstall", True):
                missing = self.missing(path)
                if missing:
                    await self.ws.send({"type": "info", "text": "Auto-installing missing packages: " + ", ".join(missing)})
                    await self.pip(["install", *missing])
            started = time.time()
            code, ms = await self.in_thread(lambda: self.run_file(path, msg.get("args", [])), mid)
            await self.sync_back(started)
            await self.ws.send({"type": "done", "id": mid, "code": code, "ms": ms})
        elif t == "repl":
            self.write_files(msg)
            started = time.time()
            code, _ = await self.in_thread(self.repl, mid, report_errors=False)
            await self.sync_back(started)
            await self.ws.send({"type": "done", "id": mid, "code": code})
        elif t == "pip":
            code = await self.pip(msg.get("args", []))
            await self.ws.send({"type": "done", "id": mid, "code": code})
        elif t == "packages":
            seen, lst = set(), []
            for d in importlib.metadata.distributions():
                name = d.metadata.get("Name")
                if name and name.lower() not in seen:
                    seen.add(name.lower())
                    lst.append([name, d.version])
            await self.ws.send({"type": "done", "id": mid, "list": sorted(lst, key=lambda x: x[0].lower())})
        elif t == "show":
            try:
                d = importlib.metadata.distribution(msg.get("name", ""))
                m = d.metadata
                text = "\n".join(f"{k}: {m.get(k, '')}" for k in ("Name", "Version", "Summary", "Home-page", "Author", "License")) + f"\nLocation: {d.locate_file('')}"
            except importlib.metadata.PackageNotFoundError:
                text = ""
            await self.ws.send({"type": "done", "id": mid, "text": text})

    def write_stdin(self, data: bytes, eof=False):
        if self.thread is None:
            if self.starting:
                self.stdin_queue.append((data, eof))
            return
        self.stdin.feed(data.decode("utf-8", "replace"), eof)

    def interrupt(self, force=False):
        th = self.thread
        if th is None or not th.is_alive():
            return
        ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(th.ident), ctypes.py_object(KeyboardInterrupt))
        if force:  # a thread cannot be killed; detach from it so the terminal is usable again
            self.loop.call_later(1.5, lambda: self.thread is th and th.is_alive() and self._abandon(th))

    def _abandon(self, th):
        log("user thread did not stop; detaching")
        self.thread = None


# ---------------------------------------------------------------- entry point
def hello(args):
    return {"version": platform.python_version(), "host": "iPad (native)", "platform": f"iOS {platform.machine()}"}


async def serve(port, token, args):
    server = await asyncio.start_server(lambda r, w: srv.client(r, w, args, token), "127.0.0.1", port)
    log(f"listening on 127.0.0.1:{port}")
    async with server:
        await server.serve_forever()


def main_from_env():
    """Entry point used by the app (main.m), which passes its folders in environment variables.
    A startup failure is written to Documents/.pycode-startup.log so the app can show it."""
    report = Path(os.environ.get("PYCODE_DATA", ".")) / ".pycode-startup.log"
    try:
        report.unlink(missing_ok=True)
        main(os.environ["PYCODE_WEBROOT"], os.environ["PYCODE_DATA"], os.environ["PYCODE_TOKEN"], int(os.environ.get("PYCODE_PORT", PORT)))
    except BaseException:
        text = traceback.format_exc()
        log(text)
        try:
            report.write_text(text)
        except OSError:
            pass
        raise


def main(webroot, data_dir, token, port=PORT):
    """Called by the app (on a background thread)."""
    global WEBROOT, DATA_DIR
    try:
        threading.stack_size(16 * 1024 * 1024)  # iOS secondary threads default to 512 KB
    except (ValueError, RuntimeError):
        pass
    WEBROOT = Path(webroot)
    data = Path(data_dir)
    DATA_DIR = data
    projects = data / "PyCodeProjects"
    projects.mkdir(parents=True, exist_ok=True)
    srv.CONFIG_DIR = data / ".pycode"
    srv.CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    # pip installs go to a writable "user site" inside the app's Library folder
    userbase = data.parent / "Library" / "PyCodePackages" if (data.parent / "Library").exists() else data / ".packages"
    os.environ["PYTHONUSERBASE"] = str(userbase)
    user_site = userbase / "lib" / f"python{sys.version_info[0]}.{sys.version_info[1]}" / "site-packages"
    user_site.mkdir(parents=True, exist_ok=True)
    site.ENABLE_USER_SITE = True
    site.USER_BASE, site.USER_SITE = str(userbase), str(user_site)
    site.addsitedir(str(user_site))
    global SITE_DIR
    SITE_DIR = str(user_site)
    # pip itself comes from the wheel bundled with ensurepip (zip-importable)
    try:
        import ensurepip
        bundled = Path(ensurepip.__file__).parent / "_bundled"
        for whl in sorted(bundled.glob("pip-*.whl")):
            sys.path.append(str(whl))
    except Exception as e:
        log(f"pip unavailable: {e}")
    os.environ.setdefault("HOME", str(data))
    args = SimpleNamespace(projects=str(projects), python=sys.executable or "python3")
    srv.HOOKS.update(hello=hello, session=lambda ws, a: InProcessSession(ws, a), handshake=app_handshake, pty=None)  # iOS: no processes
    asyncio.run(serve(port, token, args))
