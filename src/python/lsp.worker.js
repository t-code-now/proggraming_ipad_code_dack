// Language intelligence (a small Python language server) on a dedicated thread:
// Jedi for completion / hover / signatures / definitions / references / rename,
// pyflakes + compile() for diagnostics, black (installed on demand) for formatting.
import { bootPyodide, writeProjectFiles, PROJECT_DIR } from "./pyodide-loader.js";

let py = null;
let api = null;

const SERVER = String.raw`
import jedi, sys, os, ast, io
import pyflakes.checker, pyflakes.messages

PROJECT = "${PROJECT_DIR}"
sys.path.insert(0, PROJECT)
_project = jedi.Project(PROJECT, added_sys_path=[], smart_sys_path=True)
_env = jedi.InterpreterEnvironment()
jedi.settings.case_insensitive_completion = True
jedi.settings.add_bracket_after_function = False

def _script(code, path):
    return jedi.Script(code, path=os.path.join(PROJECT, path), project=_project, environment=_env)

def read_module(p):
    if ".zip/" in p:
        import zipfile
        archive, inner = p.split(".zip/", 1)
        return zipfile.ZipFile(archive + ".zip").read(inner).decode("utf-8", "replace")
    with open(p, encoding="utf-8", errors="replace") as f:
        return f.read()

def _rel(p):
    p = str(p) if p else ""
    return p[len(PROJECT) + 1:] if p.startswith(PROJECT + "/") else None

def complete(code, path, line, col):
    out = []
    for c in _script(code, path).complete(line, col)[:250]:
        out.append({"name": c.name, "type": c.type, "complete": c.complete or "",
                    "module": c.module_name or ""})
    return out

def resolve(code, path, line, col, name):
    for c in _script(code, path).complete(line, col):
        if c.name == name:
            try:
                sigs = c.get_signatures()
                detail = sigs[0].to_string() if sigs else c.description
            except Exception:
                detail = c.description
            return {"detail": detail, "doc": c.docstring(raw=True)[:4000]}
    return None

def hover(code, path, line, col):
    s = _script(code, path)
    names = s.help(line, col) or s.infer(line, col)
    if not names:
        return None
    n = names[0]
    try:
        sigs = n.get_signatures()
        head = sigs[0].to_string() if sigs else n.description
    except Exception:
        head = n.description
    kind = n.type if n.type not in ("statement",) else "variable"
    if n.type == "instance":
        head = f"{n.name}: {n.name if n.name[:1].isupper() else n.description}"
    return {"head": head, "kind": kind, "doc": n.docstring(raw=True)[:6000], "module": n.module_name}

def signatures(code, path, line, col):
    out = []
    for sig in _script(code, path).get_signatures(line, col):
        params = [p.to_string() for p in sig.params]
        out.append({"label": sig.to_string(), "params": params, "index": sig.index,
                    "doc": sig.docstring(raw=True)[:3000]})
    return out

def _locs(names):
    out = []
    for n in names:
        if n.line is None:
            continue
        rel = _rel(n.module_path)
        out.append({"path": rel, "module": str(n.module_path or ""), "line": n.line,
                    "col": n.column + 1, "len": len(n.name)})
    return out

def definition(code, path, line, col):
    s = _script(code, path)
    names = s.goto(line, col, follow_imports=True, follow_builtin_imports=True)
    return _locs(names)

def references(code, path, line, col):
    return _locs(_script(code, path).get_references(line, col))

def highlights(code, path, line, col):
    return [l for l in _locs(_script(code, path).get_references(line, col, scope="file"))]

def symbols(code, path):
    out = []
    for n in _script(code, path).get_names(all_scopes=True, definitions=True):
        if n.type in ("function", "class") or (n.type == "statement" and n.parent().type == "module"):
            out.append({"name": n.name, "type": n.type, "line": n.line, "col": n.column + 1,
                        "container": n.parent().name if n.parent().type != "module" else ""})
    return out

def rename(code, path, line, col, new_name):
    refactor = _script(code, path).rename(line, col, new_name=new_name)
    edits = []
    for p, ch in refactor.get_changed_files().items():
        rel = _rel(p)
        if rel is not None:
            edits.append({"path": rel, "text": ch.get_new_code()})
    return edits

_SEVERE = (pyflakes.messages.UndefinedName, pyflakes.messages.UndefinedLocal,
           pyflakes.messages.UndefinedExport, pyflakes.messages.ReturnOutsideFunction,
           pyflakes.messages.YieldOutsideFunction, pyflakes.messages.ContinueOutsideLoop,
           pyflakes.messages.BreakOutsideLoop, pyflakes.messages.DuplicateArgument)
_UNUSED = (pyflakes.messages.UnusedImport, pyflakes.messages.UnusedVariable)

def diagnostics(code, path):
    try:
        tree = ast.parse(code, filename=path)
    except SyntaxError as e:
        line = e.lineno or 1
        return [{"line": line, "col": e.offset or 1, "endLine": e.end_lineno or line,
                 "endCol": (e.end_offset or (e.offset or 1) + 1), "message": f"SyntaxError: {e.msg}",
                 "severity": "error"}]
    out = []
    w = pyflakes.checker.Checker(tree, filename=path)
    lines = code.split("\n")
    for m in w.messages:
        line = m.lineno
        col = (m.col or 0) + 1
        text = m.message % m.message_args
        length = 1
        if m.message_args:
            arg = str(m.message_args[0]).strip("'")
            seg = lines[line - 1] if line - 1 < len(lines) else ""
            idx = seg.find(arg.split(".")[-1], col - 1)
            if idx >= 0:
                col, length = idx + 1, len(arg.split(".")[-1])
        sev = "error" if isinstance(m, _SEVERE) else ("unused" if isinstance(m, _UNUSED) else "warning")
        out.append({"line": line, "col": col, "endLine": line, "endCol": col + length,
                    "message": text, "severity": sev})
    # a function named on its own line (main instead of main()) does nothing
    funcs = {n.name for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
    for n in ast.walk(tree):
        if isinstance(n, ast.Expr) and isinstance(n.value, ast.Name) and n.value.id in funcs:
            out.append({"line": n.lineno, "col": n.col_offset + 1, "endLine": n.end_lineno,
                        "endCol": n.end_col_offset + 1, "severity": "warning",
                        "message": f"'{n.value.id}' is not called: add parentheses, {n.value.id}()"})
    return out

def format_code(code, line_length):
    import black
    return black.format_str(code, mode=black.Mode(line_length=line_length))
`;

async function init() {
  py = await bootPyodide();
  await py.loadPackage(["jedi", "pyflakes"], { messageCallback: () => {} });
  py.runPython(SERVER);
  api = py.globals;
  // warm-up so the first real completion is fast
  py.runPython("complete('import os\\nos.', 'warm.py', 2, 3)");
  return { ok: true };
}

function call(name, ...args) {
  const fn = api.get(name);
  const res = fn(...args);
  fn.destroy();
  if (res && typeof res.toJs === "function") {
    const js = res.toJs({ dict_converter: Object.fromEntries });
    res.destroy();
    return js;
  }
  return res ?? null;
}

let blackReady = null;
async function format({ code, lineLength }) {
  if (!blackReady) {
    blackReady = (async () => {
      await py.loadPackage("micropip");
      await py.runPythonAsync("import micropip\nawait micropip.install('black')");
    })().catch((e) => {
      blackReady = null;
      throw new Error("Formatting needs internet the first time (installs black): " + e.message);
    });
  }
  await blackReady;
  return call("format_code", code, lineLength ?? 88);
}

const methods = {
  init,
  // only changed files are sent; `paths` lists every project file so deleted ones are pruned
  sync: ({ files, paths }) => (writeProjectFiles(py, files, { keep: paths }), true),
  complete: (p) => call("complete", p.code, p.path, p.line, p.col),
  resolve: (p) => call("resolve", p.code, p.path, p.line, p.col, p.name),
  hover: (p) => call("hover", p.code, p.path, p.line, p.col),
  signatures: (p) => call("signatures", p.code, p.path, p.line, p.col),
  definition: (p) => call("definition", p.code, p.path, p.line, p.col),
  references: (p) => call("references", p.code, p.path, p.line, p.col),
  highlights: (p) => call("highlights", p.code, p.path, p.line, p.col),
  symbols: (p) => call("symbols", p.code, p.path),
  rename: (p) => call("rename", p.code, p.path, p.line, p.col, p.newName),
  diagnostics: (p) => call("diagnostics", p.code, p.path),
  format,
  readModule: ({ path }) => call("read_module", path),
};

// Requests are handled one by one. Interactive requests (completion, signatures, hover…) jump
// ahead of background work (diagnostics, file sync), and stale requests of the same kind are skipped.
const BACKGROUND = new Set(["diagnostics", "sync", "symbols"]);
const pending = [];
let busy = false;
function next() {
  let i = pending.findIndex((m) => !BACKGROUND.has(m.method));
  if (i < 0) i = 0;
  return pending.splice(i, 1)[0];
}
async function pump() {
  if (busy) return;
  busy = true;
  while (pending.length) {
    const msg = next();
    const stale =
      (msg.cancellable && pending.some((m) => m.method === msg.method && m.cancellable)) ||
      (msg.method === "diagnostics" && pending.some((m) => m.method === "diagnostics" && m.params?.path === msg.params?.path));
    if (stale) {
      self.postMessage({ id: msg.id, cancelled: true });
      continue;
    }
    try {
      const result = await methods[msg.method](msg.params ?? {});
      self.postMessage({ id: msg.id, result });
    } catch (e) {
      self.postMessage({ id: msg.id, error: String(e?.message ?? e).split("\n").filter(Boolean).slice(-1)[0] });
    }
    // let newer messages arrive before choosing the next one
    await new Promise((r) => setTimeout(r, 0));
  }
  busy = false;
}
self.onmessage = (e) => {
  pending.push(e.data);
  pump();
};
