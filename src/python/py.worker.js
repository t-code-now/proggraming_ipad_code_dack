// Executes user code. Runs on its own thread so the editor never freezes.
// stdin / interrupt use SharedArrayBuffer + Atomics (page is cross-origin isolated
// by the service worker), so input() and the Stop button behave like a real terminal.
import { bootPyodide, writeProjectFiles, PROJECT_DIR, PYODIDE_BASE } from "./pyodide-loader.js";

let py = null;
let lockNames = null;
let ctrl = null; // Int32Array [state, length]  state: 0 waiting, 1 data ready, 2 interrupted
let stdinData = null; // Uint8Array
let interrupt = null; // Uint8Array(1)

const enc = new TextEncoder();
const out = { out: "", err: "", last: 0 };

function post(msg) {
  self.postMessage(msg);
}
function flush() {
  if (out.out) post({ type: "out", text: out.out });
  if (out.err) post({ type: "err", text: out.err });
  out.out = out.err = "";
  out.last = performance.now();
}
function write(kind, text) {
  out[kind] += text;
  if (out.out.length + out.err.length > 8192 || performance.now() - out.last > 30) flush();
}

function readLine(prompt) {
  if (prompt) write("out", prompt);
  flush();
  if (!ctrl) {
    post({ type: "err", text: "\n[input() needs a reload of the app to enable the interactive terminal]\n" });
    return null;
  }
  Atomics.store(ctrl, 0, 0);
  post({ type: "stdin" });
  Atomics.wait(ctrl, 0, 0);
  const state = Atomics.load(ctrl, 0);
  if (state === 2) return null;
  const len = Atomics.load(ctrl, 1);
  const text = new TextDecoder().decode(stdinData.slice(0, len));
  return text;
}

const PRELUDE = String.raw`
import sys, os, io, builtins, traceback, codeop, base64, time, types
import ipadcode

PROJECT = "${PROJECT_DIR}"

def _input(prompt=""):
    line = ipadcode.read_line(str(prompt))
    if line is None:
        raise KeyboardInterrupt
    return line
builtins.input = _input

class _Stdin(io.TextIOBase):
    def readable(self): return True
    def readline(self, size=-1):
        line = ipadcode.read_line("")
        if line is None:
            raise KeyboardInterrupt
        return line + "\n"
    def read(self, size=-1):
        return self.readline()
sys.stdin = _Stdin()

# Real sleeping (Pyodide's default time.sleep is a no-op in workers)
def _sleep(secs):
    if secs > 0:
        if ipadcode.sleep(float(secs)):
            raise KeyboardInterrupt
time.sleep = _sleep

# Inline matplotlib backend -> images in the Plots panel (loaded lazily by matplotlib)
os.makedirs("/home/pyodide/.pycode", exist_ok=True)
with open("/home/pyodide/.pycode/ipadcode_backend.py", "w") as _f:
    _f.write('''
import io, base64
from matplotlib.backends.backend_agg import FigureCanvasAgg as FigureCanvas
from matplotlib.backend_bases import FigureManagerBase as FigureManager
from matplotlib._pylab_helpers import Gcf
import ipadcode
def show(*args, **kwargs):
    for manager in Gcf.get_all_fig_managers():
        buf = io.BytesIO()
        manager.canvas.figure.savefig(buf, format="png", dpi=110, bbox_inches="tight")
        ipadcode.image(base64.b64encode(buf.getvalue()).decode())
    Gcf.destroy_all()
''')
sys.path.append("/home/pyodide/.pycode")

# asyncio.run() with a synchronous event loop (browsers without JS stack switching, e.g. Safari)
import asyncio as _asyncio
class _NoSelector:
    def select(self, timeout):
        if timeout is None:
            timeout = 0.01
        if timeout > 0:
            time.sleep(timeout)
        return []
    def close(self):
        pass
class _SyncLoop(_asyncio.BaseEventLoop):
    def __init__(self):
        super().__init__()
        self._selector = _NoSelector()
    def _process_events(self, events):
        pass
    def _write_to_self(self):
        pass
    def run_until_complete(self, future):
        outer = _asyncio.events._get_running_loop()
        _asyncio.events._set_running_loop(None)
        try:
            return super().run_until_complete(future)
        finally:
            _asyncio.events._set_running_loop(outer)
    def run_forever(self):
        outer = _asyncio.events._get_running_loop()
        _asyncio.events._set_running_loop(None)
        try:
            return super().run_forever()
        finally:
            _asyncio.events._set_running_loop(outer)
def _asyncio_run(main, *, debug=None, loop_factory=None):
    loop = (loop_factory or _SyncLoop)()
    try:
        _asyncio.set_event_loop(loop)
        return loop.run_until_complete(main)
    finally:
        try:
            loop.run_until_complete(loop.shutdown_asyncgens())
        finally:
            _asyncio.set_event_loop(None)
            loop.close()
_asyncio.run = _asyncio_run
_asyncio.new_event_loop = _SyncLoop

_repl_ns = {"__name__": "__main__"}
_repl_buf = []

def _user_frames(tb):
    # Drop our own runner frames so tracebacks look like plain "python file.py"
    while tb is not None and not tb.tb_frame.f_code.co_filename.startswith(PROJECT) \
            and tb.tb_frame.f_code.co_filename != "<stdin>":
        tb = tb.tb_next
    return tb

def _report(exc):
    tb = _user_frames(exc.__traceback__)
    exc = exc.with_traceback(tb)
    sys.stderr.write("".join(traceback.format_exception(type(exc), exc, tb)).replace(PROJECT + "/", ""))
    loc = None
    if isinstance(exc, SyntaxError) and exc.filename and exc.filename.startswith(PROJECT):
        loc = (exc.filename, exc.lineno or 1, exc.offset or 1)
    else:
        for fs in reversed(traceback.extract_tb(tb)):
            if fs.filename.startswith(PROJECT):
                loc = (fs.filename, fs.lineno or 1, (fs.colno or 0) + 1)
                break
    if loc:
        ipadcode.error(loc[0][len(PROJECT) + 1:], loc[1], loc[2], f"{type(exc).__name__}: {exc}")

def _finish_figures():
    mpl = sys.modules.get("matplotlib.pyplot")
    if mpl is not None and mpl.get_fignums():
        mpl.show()

def _run_file(rel, args):
    global _repl_ns
    path = os.path.join(PROJECT, rel)
    os.chdir(os.path.dirname(path))
    sys.argv = [rel] + list(args)
    for p in (os.path.dirname(path), PROJECT):
        if p not in sys.path:
            sys.path.insert(0, p)
    # make edited modules re-import on every run
    for name, mod in list(sys.modules.items()):
        f = getattr(mod, "__file__", None) or ""
        if f.startswith(PROJECT):
            del sys.modules[name]
    ns = {"__name__": "__main__", "__file__": path, "__builtins__": builtins}
    _repl_ns = ns
    code = 0
    try:
        with open(path, encoding="utf-8") as fh:
            src = fh.read()
        exec(compile(src, path, "exec"), ns)
        _finish_figures()
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
        if e.code not in (None, 0) and not isinstance(e.code, int):
            sys.stderr.write(str(e.code) + "\n")
    except KeyboardInterrupt:
        sys.stderr.write("\nKeyboardInterrupt\n")
        code = 130
    except BaseException as e:
        _report(e)
        code = 1
    finally:
        sys.stdout.flush(); sys.stderr.flush()
    return code

def _repl_line(line):
    """Returns True when more input is needed (like the '...' prompt)."""
    _repl_buf.append(line)
    src = "\n".join(_repl_buf)
    try:
        code = codeop.compile_command(src, "<stdin>", "single")
    except (SyntaxError, OverflowError, ValueError) as e:
        _repl_buf.clear()
        _report(e)
        return False
    if code is None:
        return True
    _repl_buf.clear()
    try:
        exec(code, _repl_ns)
        _finish_figures()
    except SystemExit:
        pass
    except KeyboardInterrupt:
        sys.stderr.write("\nKeyboardInterrupt\n")
    except BaseException as e:
        _report(e)
    return False

def _repl_reset():
    _repl_buf.clear()

_IMPORT_MAP = {
    "sklearn": "scikit-learn", "cv2": "opencv-python", "PIL": "pillow", "bs4": "beautifulsoup4",
    "yaml": "pyyaml", "dateutil": "python-dateutil", "skimage": "scikit-image", "Crypto": "pycryptodome",
    "dotenv": "python-dotenv", "jwt": "PyJWT", "attr": "attrs", "docx": "python-docx", "pptx": "python-pptx",
    "fitz": "pymupdf", "serial": "pyserial", "telegram": "python-telegram-bot", "discord": "discord.py",
    "github": "PyGithub", "magic": "python-magic", "Levenshtein": "python-Levenshtein", "sentencepiece": "sentencepiece",
    "google.protobuf": "protobuf", "OpenGL": "PyOpenGL", "wx": "wxPython", "gi": "PyGObject", "usb": "pyusb",
}

def _missing_imports(code, extra_paths=()):
    """Top-level third-party imports that are not importable yet (optional imports in try/except are skipped)."""
    import ast, importlib.util
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return []
    optional = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Try):
            for sub in node.body:
                for n in ast.walk(sub):
                    optional.add(id(n))
    names = set()
    for n in ast.walk(tree):
        if id(n) in optional:
            continue
        if isinstance(n, ast.Import):
            names |= {a.name.split(".")[0] for a in n.names}
        elif isinstance(n, ast.ImportFrom) and n.level == 0 and n.module:
            names.add(n.module.split(".")[0])
    for p in extra_paths:
        if p not in sys.path:
            sys.path.insert(0, p)
    importlib.invalidate_caches()
    out = []
    for name in sorted(names):
        if name in sys.builtin_module_names or name in sys.stdlib_module_names or name.startswith("_"):
            continue
        try:
            if importlib.util.find_spec(name) is not None:
                continue
        except Exception:
            continue
        out.append(_IMPORT_MAP.get(name, name))
    return out

def _snapshot(since):
    files = {}
    listing = []
    for dirpath, dirnames, filenames in os.walk(PROJECT):
        dirnames[:] = [d for d in dirnames if d != "__pycache__"]
        for fn in filenames:
            full = os.path.join(dirpath, fn)
            rel = full[len(PROJECT) + 1:]
            listing.append(rel)
            st = os.stat(full)
            if st.st_mtime >= since and st.st_size < 5_000_000:
                with open(full, "rb") as fh:
                    files[rel] = fh.read()
    return listing, files
`;

async function init(msg) {
  if (msg.ctrl) {
    ctrl = new Int32Array(msg.ctrl);
    stdinData = new Uint8Array(msg.stdin);
    interrupt = new Uint8Array(msg.interrupt);
  }
  py = await bootPyodide();
  py.setStdout({ write: (buf) => (write("out", new TextDecoder().decode(buf)), buf.length), isatty: true });
  py.setStderr({ write: (buf) => (write("err", new TextDecoder().decode(buf)), buf.length), isatty: true });
  if (interrupt) py.setInterruptBuffer(interrupt);
  py.registerJsModule("ipadcode", {
    read_line: (prompt) => readLine(prompt),
    image: (b64) => (flush(), post({ type: "image", data: b64 })),
    error: (file, line, col, message) => post({ type: "error", file, line, col, message }),
    sleep: (secs) => {
      flush();
      const end = performance.now() + secs * 1000;
      if (!ctrl) {
        while (performance.now() < end) {}
        return false;
      }
      // Atomics.wait on a slot nobody touches == an interruptible sleep
      const s = new Int32Array(new SharedArrayBuffer(4));
      while (performance.now() < end) {
        if (interrupt && interrupt[0] === 2) {
          interrupt[0] = 0;
          return true;
        }
        Atomics.wait(s, 0, 0, Math.min(50, end - performance.now()));
      }
      return false;
    },
  });
  py.runPython(PRELUDE);
  const v = py.runPython("import sys; sys.version.split()[0]");
  post({ type: "ready", version: v, isolated: !!ctrl });
}

/** Code of the entry file plus every project module it (transitively) imports. */
function reachableCode(files, entry) {
  const byModule = new Map();
  for (const f of files) {
    if (!f.path.endsWith(".py") || typeof f.content !== "string") continue;
    const mod = f.path.slice(0, -3).replace(/\/__init__$/, "").split("/");
    // importable by full dotted path and by name relative to its folder
    byModule.set(mod.join("."), f);
    byModule.set(mod[mod.length - 1], f);
  }
  const seen = new Set();
  const queue = [files.find((f) => f.path === entry)].filter(Boolean);
  const parts = [];
  while (queue.length) {
    const f = queue.shift();
    if (seen.has(f.path)) continue;
    seen.add(f.path);
    parts.push(f.content);
    for (const m of f.content.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w., ]+))/gm)) {
      const names = m[1] ? [m[1]] : m[2].split(",").map((s) => s.trim().split(/\s+/)[0]);
      for (const n of names) {
        const hit = byModule.get(n) ?? byModule.get(n.split(".").pop());
        if (hit) queue.push(hit);
      }
    }
  }
  return parts.join("\n");
}

async function loadImports(files, entry) {
  const code = entry ? reachableCode(files, entry) : files.map((f) => f.content ?? "").join("\n");
  // 1) packages from the Pyodide distribution (numpy, pandas, matplotlib, scipy, sklearn…)
  try {
    await py.loadPackagesFromImports(code, {
      messageCallback: (m) => /^Load(ing|ed)/.test(m) && post({ type: "info", text: m }),
      errorCallback: (m) => post({ type: "info", text: m }),
    });
  } catch (e) {
    post({ type: "info", text: `Could not load some packages (offline?): ${e.message}` });
  }
  // 2) anything else that is imported but missing: install it from PyPI automatically
  const dirs = [PROJECT_DIR, entry ? `${PROJECT_DIR}/${entry}`.replace(/\/[^/]*$/, "") : PROJECT_DIR];
  const fn = py.globals.get("_missing_imports");
  const res = fn(code, py.toPy(dirs));
  const missing = res.toJs();
  res.destroy();
  fn.destroy();
  if (missing.length) await installPackages(missing, { auto: true });
}

function cleanError(e) {
  const lines = String(e?.message ?? e).split("\n").map((l) => l.trim()).filter(Boolean);
  const last = lines.filter((l) => !l.startsWith("File ") && !l.startsWith("^") && !l.startsWith("Traceback")).pop() ?? lines.pop() ?? "unknown error";
  return last.replace(/^ValueError: /, "");
}

/** micropip install with clear messages. Returns the names that were installed. */
async function installPackages(packages, { auto = false, upgrade = false } = {}) {
  await py.loadPackage("micropip", { messageCallback: () => {} });
  const micropip = py.pyimport("micropip");
  const ok = [];
  for (const pkg of packages) {
    write("out", `\x1b[90m${auto ? "Auto-installing" : "Collecting"} ${pkg}…\x1b[0m\n`);
    flush();
    try {
      await micropip.install.callKwargs(pkg, { keep_going: true, reinstall: upgrade });
      write("out", `\x1b[32mSuccessfully installed ${pkg}\x1b[0m\n`);
      ok.push(pkg);
      post({ type: "installed", name: pkg });
    } catch (e) {
      const full = String(e?.message ?? e);
      let msg = cleanError(e);
      const reason = full.match(/(Can't find a pure Python 3 wheel[^\n]*|No matching distribution[^\n]*)/);
      if (reason) msg = reason[1];
      write("err", `ERROR: Could not install '${pkg}': ${msg}\n`);
      let kind = "other";
      if (/pure Python 3 wheel|compatible wheel|No matching distribution/i.test(full)) {
        // micropip reports network problems as "no wheel": check what really happened
        const name = pkg.split(/[<>=!~\[ ;]/)[0];
        try {
          const r = await fetch(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
          kind = r.status === 404 ? "missing" : "native";
        } catch {
          kind = "network";
        }
      } else if (/fetch|network|Failed to|NetworkError/i.test(full)) kind = "network";
      if (kind === "native")
        write("err", `  '${pkg}' contains compiled (C/C++/Rust) code and has no WebAssembly build, so it cannot run in the browser.\n  Look for a pure-Python alternative (see 'Packages' in the README).\n`);
      else if (kind === "network") write("err", "  No internet connection. Installing needs internet once; afterwards the package works offline.\n");
      else if (kind === "missing") write("err", `  No package named '${pkg}' exists on PyPI. Check the spelling.\n`);
    }
    flush();
  }
  micropip.destroy();
  return ok;
}

function syncBack(start) {
  const res = py.globals.get("_snapshot")(start / 1000 - 1);
  const [listing, files] = res.toJs({ dict_converter: Object.fromEntries });
  res.destroy();
  const changed = Object.entries(files).map(([path, data]) => ({ path, data: new Uint8Array(data) }));
  post({ type: "files", listing, changed }, changed.map((c) => c.data.buffer));
}

async function run(msg) {
  writeProjectFiles(py, msg.files);
  await loadImports(msg.files, msg.path);
  if (interrupt) interrupt[0] = 0;
  const start = Date.now();
  let code = 1;
  try {
    code = py.globals.get("_run_file")(msg.path, msg.args ?? []);
  } catch (e) {
    write("err", String(e.message ?? e) + "\n");
  }
  flush();
  syncBack(start);
  post({ type: "exit", code, ms: Date.now() - start });
}

async function repl(msg) {
  if (interrupt) interrupt[0] = 0;
  if (msg.files) {
    writeProjectFiles(py, msg.files);
  }
  if (/^\s*(import|from)\s/m.test(msg.line)) await loadImports([{ path: "<stdin>.py", content: msg.line.trim() }]);
  const start = Date.now();
  let more = false;
  try {
    more = py.globals.get("_repl_line")(msg.line);
  } catch (e) {
    write("err", String(e.message ?? e) + "\n");
  }
  flush();
  if (!more) syncBack(start);
  post({ type: "repl-done", more });
}

async function pip(msg) {
  try {
    if (msg.uninstall) {
      await py.loadPackage("micropip", { messageCallback: () => {} });
      const micropip = py.pyimport("micropip");
      for (const pkg of msg.packages) {
        try {
          micropip.uninstall(pkg);
          write("out", `Successfully uninstalled ${pkg}\n`);
        } catch (e) {
          write("err", `WARNING: Skipping ${pkg} as it is not installed.\n`);
        }
      }
      micropip.destroy();
    } else {
      // Pyodide-distribution packages first (fast, compiled for WebAssembly), then PyPI
      lockNames ??= Object.keys((await (await fetch(`${PYODIDE_BASE}pyodide-lock.json`)).json()).packages);
      const names = lockNames;
      const fromDist = [];
      const rest = [];
      for (const p of msg.packages) {
        const bare = p.split(/[<>=!~\[ ;]/)[0].toLowerCase().replace(/_/g, "-");
        const hit = names.find((n) => n.toLowerCase() === bare);
        (hit && !msg.upgrade ? fromDist : rest).push(hit ?? p);
      }
      if (fromDist.length) {
        await py.loadPackage(fromDist, {
          messageCallback: (m) => (/^Loaded/.test(m) ? write("out", `\x1b[32mSuccessfully installed ${m.replace(/^Loaded /, "")}\x1b[0m\n`) : write("out", `\x1b[90m${m}\x1b[0m\n`)),
          errorCallback: (m) => write("err", m + "\n"),
        });
        for (const p of fromDist) post({ type: "installed", name: p });
      }
      if (rest.length) await installPackages(rest, { upgrade: msg.upgrade });
    }
  } catch (e) {
    write("err", `ERROR: ${cleanError(e)}\n`);
  }
  flush();
  post({ type: "pip-done" });
}

function showPackage(msg) {
  const r = py.runPython(`
import importlib.metadata as m
def _show(n):
    try:
        d = m.distribution(n)
    except m.PackageNotFoundError:
        return None
    md = d.metadata
    return "\\n".join(f"{k}: {md.get(k) or ''}" for k in ("Name", "Version", "Summary", "Home-page", "Author", "License")) + "\\nRequires: " + ", ".join(d.requires or [])
_show(${JSON.stringify(msg.name)})
`);
  post({ type: "packages", list: r ?? null });
}

function listPackages() {
  const r = py.runPython(`
import importlib.metadata as m
sorted({(d.metadata["Name"], d.version) for d in m.distributions()}, key=lambda x: x[0].lower())
`);
  const list = r.toJs();
  r.destroy();
  post({ type: "packages", list });
}

const handlers = {
  init,
  run,
  repl,
  pip,
  packages: listPackages,
  show: showPackage,
  "repl-reset": () => py.runPython("_repl_reset()"),
};

let queue = Promise.resolve();
self.onmessage = (e) => {
  const msg = e.data;
  queue = queue.then(async () => {
    try {
      await handlers[msg.type]?.(msg);
    } catch (err) {
      flush();
      post({ type: "err", text: `\n[internal error] ${err?.message ?? err}\n` });
      if (msg.type === "run") post({ type: "exit", code: 1 });
      if (msg.type === "repl") post({ type: "repl-done", more: false });
      if (msg.type === "init") post({ type: "fatal", text: String(err?.message ?? err) });
    }
  });
};
