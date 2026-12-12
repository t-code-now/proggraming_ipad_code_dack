// Python language features for the CodeMirror editor, backed by the Jedi/pyflakes worker:
// instant local completion + Jedi completion, hover, signature help, go to definition,
// references, rename, diagnostics, formatting and "remove unused import".
import LspWorker from "./lsp.worker.js?worker";
import { StateField, StateEffect } from "@codemirror/state";
import { EditorView, keymap, hoverTooltip, showTooltip } from "@codemirror/view";
import { autocompletion } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { localCompletionSource, globalCompletion } from "@codemirror/lang-python";
import { editors, isPython } from "../editor/editor.js";
import { vfs } from "../vfs.js";
import { settings } from "../settings.js";
import { el, notify, prompt, quickPick } from "../ui.js";

class LspClient extends EventTarget {
  constructor() {
    super();
    this.seq = 0;
    this.calls = new Map();
    this.ready = null;
    this.sent = new Map(); // path -> text the worker has
  }

  start() {
    this.worker = new LspWorker({ name: "python-language-server" });
    this.worker.onmessage = (e) => {
      const { id, result, error, cancelled } = e.data;
      const c = this.calls.get(id);
      if (!c) return;
      this.calls.delete(id);
      if (error) c.reject(new Error(error));
      else c.resolve(cancelled ? null : result);
    };
    this.ready = this.call("init").then(() => {
      this.dispatchEvent(new Event("ready"));
      this.syncFiles(0);
    });
    return this.ready;
  }

  call(method, params, cancellable = false) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.worker.postMessage({ id, method, params, cancellable });
    });
  }
  async request(method, params, cancellable = true) {
    await this.ready;
    return this.call(method, params, cancellable);
  }

  /** Project files are mirrored into the worker so imports between modules resolve. Only changes are sent. */
  syncFiles(delay = 800) {
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      const all = vfs.files().filter((f) => typeof f.content === "string" && /\.(py|pyi|txt|json|csv)$/.test(f.path));
      const files = [];
      for (const f of all) {
        const content = editors.text(f.path) ?? f.content;
        if (this.sent.get(f.path) !== content) {
          files.push({ path: f.path, content });
          this.sent.set(f.path, content);
        }
      }
      const paths = all.map((f) => f.path);
      for (const p of [...this.sent.keys()]) if (!paths.includes(p)) this.sent.delete(p);
      this.request("sync", { files, paths }, false).catch(() => {});
    }, delay);
  }
}

export const lsp = new LspClient();

/* ---------------- helpers ---------------- */
const activePath = () => editors.shown?.path ?? null;
function params(state, pos) {
  const line = state.doc.lineAt(pos);
  const path = activePath();
  return { code: state.doc.toString(), path: path?.startsWith("lib:") ? "lib.py" : path ?? "untitled.py", line: line.number, col: pos - line.from };
}
function inCommentOrString(state, pos) {
  const node = syntaxTree(state).resolveInner(pos, -1);
  for (let n = node; n; n = n.parent) {
    if (n.name === "Comment") return "comment";
    if (n.name === "String" || n.name === "FormatString") return "string";
  }
  return null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TYPE = {
  module: "namespace", class: "class", instance: "variable", function: "function", param: "variable",
  path: "text", keyword: "keyword", property: "property", statement: "variable",
};

function docNode(signature, doc) {
  const box = el("div", { class: "py-doc" });
  if (signature) box.append(el("pre", { class: "py-sig" }, signature));
  if (doc?.trim()) box.append(el("div", { class: "py-doc-text" }, doc.trim().slice(0, 3000)));
  return box.childNodes.length ? box : null;
}

/* ---------------- completion ---------------- */
// Instant: names defined in the file + builtins + keywords (no worker round trip).
function localSource(ctx) {
  const a = localCompletionSource(ctx);
  const b = globalCompletion(ctx);
  if (!a && !b) return null;
  const seen = new Set();
  const options = [];
  for (const o of [...(a?.options ?? []), ...(b?.options ?? [])]) {
    if (seen.has(o.label)) continue;
    seen.add(o.label);
    options.push(o);
  }
  return { from: (a ?? b).from, options, validFor: /^\w*$/ };
}

// Jedi: members after ".", imports, and everything the local source cannot know.
async function jediSource(ctx) {
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = line.text.slice(0, ctx.pos - line.from);
  const word = ctx.matchBefore(/\w*$/);
  const afterDot = /\.\w*$/.test(before);
  const importCtx = /^\s*(from|import)\s/.test(before);
  const where = inCommentOrString(ctx.state, ctx.pos);
  if (where === "comment") return null;
  if (where === "string" && !importCtx) return null;
  if (!ctx.explicit && !afterDot && !importCtx && word.from === word.to) return null;
  // tiny debounce: fast typing does not flood the worker
  await sleep(afterDot ? 0 : 40);
  if (ctx.aborted) return null;
  const list = await lsp.request("complete", params(ctx.state, ctx.pos)).catch(() => null);
  if (ctx.aborted || !list) return null;
  const local = !afterDot && !importCtx ? new Set((localSource(ctx)?.options ?? []).map((o) => o.label)) : new Set();
  const base = params(ctx.state, ctx.pos);
  const options = list
    .filter((c) => !local.has(c.name))
    .map((c) => ({
      label: c.name,
      type: TYPE[c.type] ?? "text",
      detail: c.type === "module" ? "module" : c.module || c.type,
      boost: c.name.startsWith("__") ? -2 : c.name.startsWith("_") ? -1 : 0,
      info: async () => {
        const r = await lsp.request("resolve", { ...base, name: c.name }, true).catch(() => null);
        return r ? docNode(r.detail, r.doc) : null;
      },
    }));
  return { from: word.from, options, validFor: /^\w*$/ };
}

/* ---------------- signature help ---------------- */
const setSig = StateEffect.define();
const sigField = StateField.define({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setSig)) return e.value;
    if (!v) return v;
    if (tr.docChanged) v = { ...v, pos: tr.changes.mapPos(v.pos) };
    const head = tr.state.selection.main.head;
    if (tr.state.doc.lineAt(head).number !== tr.state.doc.lineAt(Math.min(v.pos, tr.state.doc.length)).number) return null;
    return v;
  },
  provide: (f) => showTooltip.from(f, (v) => (v ? { pos: v.pos, above: true, strictSide: false, arrow: false, create: () => ({ dom: v.dom }) } : null)),
});

function sigDom(sig) {
  const dom = el("div", { class: "py-signature" });
  const label = sig.label;
  const active = sig.params[Math.max(0, sig.index ?? 0)];
  const at = active ? label.indexOf(active, label.indexOf("(")) : -1;
  if (at >= 0) dom.append(label.slice(0, at), el("b", {}, active), label.slice(at + active.length));
  else dom.append(label);
  if (sig.doc) dom.append(el("div", { class: "py-signature-doc" }, sig.doc.split("\n\n")[0].slice(0, 300)));
  return dom;
}

let sigTimer = null;
function requestSignature(view) {
  clearTimeout(sigTimer);
  sigTimer = setTimeout(async () => {
    const pos = view.state.selection.main.head;
    const p = params(view.state, pos);
    const sigs = await lsp.request("signatures", p).catch(() => null);
    if (view.state.selection.main.head !== pos) return;
    view.dispatch({ effects: setSig.of(sigs?.length ? { pos, dom: sigDom(sigs[0]) } : null) });
  }, 60);
}
const sigTrigger = EditorView.updateListener.of((u) => {
  if (!u.docChanged) return;
  const active = !!u.state.field(sigField, false);
  let typed = "";
  for (const tr of u.transactions) {
    if (!tr.isUserEvent("input") && !tr.isUserEvent("delete")) continue;
    tr.changes.iterChanges((fa, ta, fb, tb, ins) => (typed += ins.toString() || "\b"));
  }
  if (!typed) return;
  if (/[(,]/.test(typed) || (active && /[)\b]/.test(typed))) requestSignature(u.view);
});

/* ---------------- hover ---------------- */
const hover = hoverTooltip(
  async (view, pos) => {
    const w = view.state.wordAt(pos);
    if (!w || inCommentOrString(view.state, pos)) return null;
    const h = await lsp.request("hover", params(view.state, w.from + 1)).catch(() => null);
    if (!h) return null;
    const label = { function: "(function)", class: "(class)", module: "(module)", param: "(parameter)", variable: "(variable)", instance: "(variable)", keyword: "(keyword)" }[h.kind] ?? "";
    const dom = docNode(`${label} ${h.head}`.trim(), h.doc);
    return dom ? { pos: w.from, end: w.to, above: true, create: () => ({ dom }) } : null;
  },
  { hoverTime: 450 },
);

/* ---------------- navigation & refactoring ---------------- */
export async function goToDefinition(view = editors.view, pos = view.state.selection.main.head) {
  const defs = await lsp.request("definition", params(view.state, pos), false).catch(() => null);
  if (!defs?.length) return notify("No definition found.", { timeout: 2000 });
  const d = defs.find((x) => x.path != null) ?? defs[0];
  if (d.path != null) return editors.open(d.path, { pin: true, selection: { line: d.line, col: d.col } });
  if (!d.module) return notify("No definition found.", { timeout: 2000 });
  const text = await lsp.request("readModule", { path: d.module }, false).catch(() => null);
  if (text == null) return notify("The source of this definition is not available.", { timeout: 2500 });
  editors.openLib(d.module, text, { line: d.line, col: d.col });
}

export async function findReferences(view = editors.view) {
  const list = (await lsp.request("references", params(view.state, view.state.selection.main.head), false).catch(() => [])) ?? [];
  const items = list
    .filter((l) => l.path != null)
    .map((l) => {
      const text = (editors.text(l.path) ?? "").split("\n")[l.line - 1] ?? "";
      return { label: text.trim() || "(empty line)", description: `${l.path}:${l.line}`, ref: l, icon: "references" };
    });
  if (!items.length) return notify("No references found.", { timeout: 2000 });
  quickPick({
    placeholder: `${items.length} reference${items.length === 1 ? "" : "s"}`,
    items,
    onAccept: (item) => item && editors.open(item.ref.path, { pin: true, selection: { line: item.ref.line, col: item.ref.col, endLine: item.ref.line, endCol: item.ref.col + item.ref.len } }),
  });
}

export async function renameSymbol(view = editors.view) {
  const pos = view.state.selection.main.head;
  const w = view.state.wordAt(pos);
  if (!w || editors.activeDoc?.readOnly) return notify("You cannot rename this element.", { timeout: 2000 });
  const old = view.state.sliceDoc(w.from, w.to);
  const p = params(view.state, w.from);
  const newName = await prompt({ value: old, prompt: "Rename symbol (Enter to confirm)", validate: (v) => (/^[A-Za-z_]\w*$/.test(v.trim()) ? null : "Not a valid Python name") });
  if (!newName || newName.trim() === old) return;
  lsp.syncFiles(0);
  try {
    const edits = await lsp.request("rename", { ...p, newName: newName.trim() }, false);
    for (const e of edits ?? []) if (e.path && vfs.exists(e.path)) editors.replaceText(e.path, e.text);
    notify(`Renamed '${old}' to '${newName.trim()}' in ${edits.length} file${edits.length === 1 ? "" : "s"}.`, { timeout: 3000 });
  } catch (e) {
    notify(`Rename failed: ${e.message}`, { type: "error" });
  }
}

export async function formatDocument(path = activePath()) {
  if (!path || !isPython(path) || path.startsWith("lib:")) return;
  const code = editors.text(path);
  const text = await lsp.request("format", { code, lineLength: settings.get("python.formatting.lineLength") }, false);
  if (text != null && editors.text(path) === code) editors.replaceText(path, text);
}

const pythonKeys = keymap.of([
  { key: "F12", run: (v) => (goToDefinition(v), true) },
  { key: "Mod-F12", run: (v) => (goToDefinition(v), true) },
  { key: "Shift-F12", run: (v) => (findReferences(v), true) },
  { key: "F2", run: (v) => (renameSymbol(v), true) },
  { key: "Shift-Alt-f", run: () => (formatDocument(), true) },
  { key: "Mod-Shift-Space", run: (v) => (requestSignature(v), true) },
  { key: "Escape", run: (v) => (v.state.field(sigField, false) ? (v.dispatch({ effects: setSig.of(null) }), true) : false) },
]);

// ⌘/Ctrl + click: go to definition
const cmdClick = EditorView.domEventHandlers({
  mousedown(e, view) {
    if (!(e.metaKey || e.ctrlKey) || e.button !== 0) return false;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
    if (pos == null) return false;
    e.preventDefault();
    view.dispatch({ selection: { anchor: pos } });
    goToDefinition(view, pos);
    return true;
  },
});

/* ---------------- diagnostics ---------------- */
const lintTimers = new Map();
function lint(path, delay = 500) {
  if (!path || !isPython(path) || path.startsWith("lib:")) return;
  clearTimeout(lintTimers.get(path));
  lintTimers.set(
    path,
    setTimeout(async () => {
      if (!settings.get("python.linting.enabled")) return editors.setMarkers(path, "python", []);
      const code = editors.text(path);
      if (code == null) return;
      const diags = await lsp.request("diagnostics", { code, path }, false).catch(() => null);
      if (!diags || editors.text(path) !== code) return;
      editors.setMarkers(
        path,
        "python",
        diags.map((d) => {
          const imp = /^'(.+)' imported but unused$/.exec(d.message);
          return {
            line: d.line, col: d.col, endLine: d.endLine, endCol: Math.max(d.endCol, d.col + 1),
            message: d.message,
            source: d.severity === "error" && d.message.startsWith("SyntaxError") ? "Python" : "Pyflakes",
            severity: d.severity === "error" ? "error" : d.severity === "unused" ? "hint" : "warning",
            unused: d.severity === "unused",
            actions: imp
              ? [{
                  name: "Remove unused import",
                  apply(view, from) {
                    const l = view.state.doc.lineAt(from);
                    if (/^\s*(import|from)\s/.test(l.text) && !l.text.includes(",")) view.dispatch({ changes: { from: l.from, to: Math.min(l.to + 1, view.state.doc.length) } });
                  },
                }]
              : undefined,
          };
        }),
      );
    }, delay),
  );
}

export function installPythonLanguageFeatures() {
  editors.languageExtensions = [
    autocompletion({
      override: [localSource, jediSource],
      activateOnTyping: settings.get("editor.quickSuggestions") !== false,
      updateSyncTime: 120,
      maxRenderedOptions: 80,
      icons: true,
    }),
    sigField,
    sigTrigger,
    hover,
    pythonKeys,
    cmdClick,
  ];
  editors.formatter = (path) => formatDocument(path);
  editors.contextItems.push(() =>
    editors.activeDoc && (isPython(editors.active) || editors.active.startsWith("lib:"))
      ? [
          { label: "Go to Definition", key: "F12", run: () => goToDefinition() },
          { label: "Find All References", key: "Shift+F12", run: () => findReferences() },
          editors.activeDoc.readOnly ? null : { label: "Rename Symbol", key: "F2", run: () => renameSymbol() },
          editors.activeDoc.readOnly ? null : { label: "Format Document", key: "Shift+Alt+F", run: () => formatDocument() },
        ].filter(Boolean)
      : [],
  );
  lsp.start();
  editors.addEventListener("content", (e) => {
    lint(e.detail.path);
    lsp.syncFiles();
  });
  editors.addEventListener("docopen", (e) => lint(e.detail.path, 100));
  for (const p of editors.docs.keys()) lint(p, 100);
  settings.onChange((k) => k === "python.linting.enabled" && [...editors.docs.keys()].forEach((p) => lint(p, 0)));
  vfs.addEventListener("change", () => lsp.syncFiles());
}
