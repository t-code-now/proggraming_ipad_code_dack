// Editor group: one CodeMirror 6 view with VS Code-like tabs (preview tabs, dirty markers),
// per-file state (undo history, selection, scroll), auto save, breadcrumbs and back/forward.
// CodeMirror is built on contenteditable, so typing on iPad (hardware or on-screen keyboard) is native-fast.
import { EditorState, Compartment, StateEffect } from "@codemirror/state";
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, dropCursor,
  rectangularSelection, crosshairCursor, highlightSpecialChars, highlightWhitespace, scrollPastEnd,
} from "@codemirror/view";
import {
  defaultKeymap, history, historyKeymap, indentWithTab, toggleComment, undo, redo, indentLess, indentMore,
  cursorCharLeft, cursorCharRight, cursorLineUp, cursorLineDown, cursorLineBoundaryBackward, cursorLineBoundaryForward,
} from "@codemirror/commands";
import { indentOnInput, bracketMatching, foldGutter, foldKeymap, indentUnit } from "@codemirror/language";
import { python } from "@codemirror/lang-python";
import { closeBrackets, closeBracketsKeymap, completionKeymap, acceptCompletion, startCompletion, closeCompletion, completionStatus } from "@codemirror/autocomplete";
import { search, searchKeymap, highlightSelectionMatches, openSearchPanel, closeSearchPanel } from "@codemirror/search";
import { lintGutter, setDiagnostics, lintKeymap } from "@codemirror/lint";
import { indentationMarkers } from "@replit/codemirror-indentation-markers";
import { vfs, basename, dirname, extname, looksText } from "../vfs.js";
import { settings, state } from "../settings.js";
import { el, icon, fileIcon, notify, onContextMenu, contextMenu, confirmDialog } from "../ui.js";
import { editorTheme, indentMarkerColors } from "./theme.js";

const LANG_BY_EXT = {
  py: "python", pyi: "python", pyw: "python", md: "markdown", json: "json", js: "javascript", mjs: "javascript",
  ts: "typescript", html: "html", htm: "html", css: "css", yml: "yaml", yaml: "yaml", ini: "ini", cfg: "ini",
  toml: "toml", sh: "shell", xml: "xml", svg: "xml", sql: "sql", c: "c", h: "c", cpp: "cpp", java: "java", txt: "plaintext", csv: "csv",
};
const LANG_NAMES = { python: "Python", markdown: "Markdown", json: "JSON", javascript: "JavaScript", typescript: "TypeScript", html: "HTML", css: "CSS", yaml: "YAML", ini: "INI", toml: "TOML", shell: "Shell Script", xml: "XML", sql: "SQL", c: "C", cpp: "C++", java: "Java", csv: "CSV", plaintext: "Plain Text" };
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico"]);

export const languageFor = (path) => LANG_BY_EXT[extname(path)] ?? "plaintext";
export const isPython = (path) => languageFor(path) === "python";

const comp = {
  theme: new Compartment(), font: new Compartment(), tab: new Compartment(), wrap: new Compartment(),
  numbers: new Compartment(), readOnly: new Compartment(), whitespace: new Compartment(), indentMarkers: new Compartment(),
  lang: new Compartment(),
};

/** An open document. `state` is the CodeMirror state (kept while the doc is not shown). */
class Doc {
  constructor(path, text, readOnly = false) {
    this.path = path;
    this.readOnly = readOnly;
    this.state = null;
    this.saved = null; // Text at last save
    this.scroll = 0;
    this.text0 = text;
  }
  getValue() {
    return this.state.doc.toString();
  }
  get lineCount() {
    return this.state.doc.lines;
  }
  lineText(n) {
    return this.state.doc.line(Math.max(1, Math.min(n, this.state.doc.lines))).text;
  }
  /** 1-based line/col -> offset (clamped) */
  offset(line, col = 1) {
    const l = this.state.doc.line(Math.max(1, Math.min(line, this.state.doc.lines)));
    return Math.min(l.from + Math.max(0, col - 1), l.to);
  }
  position(offset) {
    const l = this.state.doc.lineAt(offset);
    return { line: l.number, col: offset - l.from + 1 };
  }
  get dirty() {
    return !!this.saved && !this.state.doc.eq(this.saved);
  }
}

class EditorGroup extends EventTarget {
  constructor() {
    super();
    this.tabs = []; // {path, preview, kind:'text'|'image'|'binary'|'lib'}
    this.docs = new Map(); // path -> Doc
    this.active = null;
    this.history = [];
    this.historyIndex = -1;
    this.saveTimers = new Map();
    this.markers = new Map(); // path -> Map(owner -> [{line,col,endLine,endCol,message,severity,source,actions}])
    this.suppress = false;
    this.languageExtensions = []; // set by the Python language features (completion, hover, …)
    this.contextItems = []; // functions returning context menu items
  }

  init() {
    this.host = document.getElementById("monaco");
    this.media = document.getElementById("media-view");
    this.welcome = document.getElementById("welcome");
    this.tabsEl = document.getElementById("tabs");
    this.crumbs = document.getElementById("breadcrumbs");

    this.view = new EditorView({ parent: this.host, state: EditorState.create({ doc: "", extensions: this.extensions(false, "plaintext") }) });
    this.view.dom.hidden = true;
    this.applyTheme();
    settings.onChange((key) => {
      if (key === "workbench.colorTheme") this.applyTheme();
      this.reconfigureAll();
    });

    // context menu (right click / trackpad two-finger click; long-press stays native text selection)
    this.view.dom.addEventListener("contextmenu", (e) => {
      if (!this.activeDoc) return;
      e.preventDefault();
      const pos = this.view.posAtCoords({ x: e.clientX, y: e.clientY });
      const sel = this.view.state.selection.main;
      if (pos != null && (sel.empty || pos < sel.from || pos > sel.to)) this.view.dispatch({ selection: { anchor: pos } });
      this.showContextMenu(e.clientX, e.clientY);
    });

    vfs.addEventListener("rename", (e) => this.onRename(e.detail.moves));
    vfs.addEventListener("delete", (e) => this.onDelete(e.detail.removed));
    vfs.addEventListener("modify", (e) => this.onExternalModify(e.detail.path));
    vfs.addEventListener("create", (e) => this.onExternalModify(e.detail.path));
    vfs.addEventListener("reset", () => this.reset());
    this.renderWelcome();
    this.render();
  }

  /* ---------- configuration ---------- */
  compartmentValues(readOnly, lang) {
    const theme = settings.get("workbench.colorTheme") === "light" ? "light" : "dark";
    const tab = settings.get("editor.tabSize");
    document.documentElement.style.setProperty("--editor-font", settings.get("editor.fontFamily"));
    return {
      theme: editorTheme(theme),
      font: EditorView.theme({
        "&": { fontSize: `${settings.get("editor.fontSize")}px` },
        ".cm-scroller": { fontFamily: settings.get("editor.fontFamily"), lineHeight: "1.5", fontVariantLigatures: settings.get("editor.fontLigatures") ? "normal" : "none" },
      }),
      tab: [EditorState.tabSize.of(tab), indentUnit.of(" ".repeat(tab))],
      wrap: settings.get("editor.wordWrap") === "off" ? [] : EditorView.lineWrapping,
      numbers: settings.get("editor.lineNumbers") === "off" ? [] : [lineNumbers(), highlightActiveLineGutter()],
      readOnly: [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)],
      whitespace: settings.get("editor.renderWhitespace") === "all" ? highlightWhitespace() : [],
      indentMarkers: indentationMarkers({ thickness: 1, markerType: "codeOnly", colors: indentMarkerColors(theme) }),
      lang: lang === "python" ? [python(), ...this.languageExtensions] : [],
    };
  }

  extensions(readOnly, lang) {
    const v = this.compartmentValues(readOnly, lang);
    return [
      ...Object.entries(comp).map(([k, c]) => c.of(v[k])),
      highlightSpecialChars(),
      history(),
      foldGutter({ markerDOM: (open) => icon(open ? "chevron-down" : "chevron-right") }),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      lintGutter(),
      scrollPastEnd(),
      keymap.of([
        { key: "Tab", run: (v) => (completionStatus(v.state) === "active" ? acceptCompletion(v) : false) },
        ...closeBracketsKeymap,
        ...completionKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...lintKeymap,
        { key: "Mod-/", run: toggleComment },
        indentWithTab,
        ...defaultKeymap.filter((b) => b.key !== "Mod-Enter" && b.key !== "Mod-/"),
      ]),
      EditorView.updateListener.of((u) => this.onUpdate(u)),
      EditorView.domEventHandlers({ blur: () => settings.get("files.autoSave") === "onFocusChange" && this.saveAll() }),
      EditorView.contentAttributes.of({ autocapitalize: "off", autocorrect: "off", spellcheck: "false" }),
    ];
  }

  reconfigureAll() {
    for (const d of this.docs.values()) {
      const v = this.compartmentValues(d.readOnly, d.readOnly ? "python" : languageFor(d.path));
      const effects = Object.entries(comp).map(([k, c]) => c.reconfigure(v[k]));
      if (d === this.activeDoc) {
        this.view.dispatch({ effects });
        d.state = this.view.state;
      } else d.state = d.state.update({ effects }).state;
    }
  }

  applyTheme() {
    const t = settings.get("workbench.colorTheme");
    document.getElementById("app").classList.toggle("theme-light", t === "light");
    document.getElementById("app").classList.toggle("theme-dark", t !== "light");
    document.documentElement.classList.toggle("theme-light", t === "light");
    document.querySelector('meta[name="theme-color"]').content = t === "light" ? "#f8f8f8" : "#181818";
  }

  /* ---------- documents ---------- */
  getDoc(path, create = true) {
    let d = this.docs.get(path);
    if (!d && create) {
      const value = vfs.read(path);
      d = new Doc(path, typeof value === "string" ? value : "");
      d.state = EditorState.create({ doc: d.text0, extensions: this.extensions(false, languageFor(path)) });
      d.saved = d.state.doc;
      this.docs.set(path, d);
      this.applyMarkers(d);
      this.dispatchEvent(new CustomEvent("docopen", { detail: { path } }));
    }
    return d;
  }
  /** Current text of a file: the open (possibly unsaved) document, else the stored file. */
  text(path) {
    const d = this.docs.get(path);
    if (d) return d === this.activeDoc ? this.view.state.doc.toString() : d.getValue();
    const v = vfs.read(path);
    return typeof v === "string" ? v : null;
  }
  get activeDoc() {
    const t = this.activeTab;
    return t && (t.kind === "text" || t.kind === "lib") ? this.docs.get(t.path) : null;
  }
  kindOf(path) {
    const v = vfs.read(path);
    if (typeof v === "string") return "text";
    if (IMAGE_EXT.has(extname(path))) return "image";
    if (looksText(path, v)) {
      vfs.write(path, new TextDecoder().decode(v), { silent: true });
      return "text";
    }
    return "binary";
  }

  /* ---------- tabs ---------- */
  tab(path) {
    return this.tabs.find((t) => t.path === path);
  }
  get activeTab() {
    return this.tab(this.active);
  }

  /** Read-only view of a library / stdlib module (from Go to Definition). */
  openLib(module, text, selection) {
    const path = "lib:" + module;
    if (!this.docs.has(path)) {
      const d = new Doc(path, text, true);
      d.state = EditorState.create({ doc: text, extensions: this.extensions(true, "python") });
      d.saved = d.state.doc;
      this.docs.set(path, d);
    }
    if (!this.tab(path)) this.tabs.push({ path, preview: false, kind: "lib" });
    this.recordHistory(path);
    this.activate(path);
    if (selection) this.select(selection);
  }

  async open(path, { pin = false, preview = false, selection = null, focus = true, record = true } = {}) {
    if (path.startsWith("lib:")) {
      if (this.tab(path)) this.activate(path);
      return this.tab(path);
    }
    if (!vfs.exists(path) || vfs.isDir(path)) return;
    let tab = this.tab(path);
    if (!tab) {
      const previewTab = preview && !pin ? this.tabs.find((t) => t.preview) : null;
      tab = { path, preview: preview && !pin, kind: this.kindOf(path) };
      if (previewTab && !this.docs.get(previewTab.path)?.dirty) {
        const i = this.tabs.indexOf(previewTab);
        this.tabs.splice(i, 1, tab);
        this.disposeIfUnused(previewTab.path);
      } else {
        const i = this.tabs.indexOf(this.activeTab);
        this.tabs.splice(i >= 0 ? i + 1 : this.tabs.length, 0, tab);
      }
    } else if (pin) tab.preview = false;
    if (record) this.recordHistory(path);
    this.activate(path, { focus });
    if (selection && tab.kind === "text") this.select(selection);
    return tab;
  }

  activate(path, { focus = true } = {}) {
    const prev = this.activeDoc;
    if (prev && prev.path !== path) {
      prev.state = this.view.state;
      prev.scroll = this.view.scrollDOM.scrollTop;
    }
    this.active = path;
    const tab = this.activeTab;
    const textual = tab && (tab.kind === "text" || tab.kind === "lib");
    this.view.dom.hidden = !textual;
    this.host.hidden = !textual;
    this.media.hidden = !tab || textual;
    this.welcome.hidden = !!tab;
    if (textual) {
      const d = tab.kind === "lib" ? this.docs.get(path) : this.getDoc(path);
      if (this.shown !== d) {
        closeSearchPanel(this.view);
        this.suppress = true;
        this.view.setState(d.state);
        this.suppress = false;
        this.shown = d;
        this.pendingScroll = d.scroll;
        requestAnimationFrame(() => {
          if (this.pendingScroll != null) this.view.scrollDOM.scrollTop = this.pendingScroll;
          this.pendingScroll = null;
        });
      }
      if (focus && !matchMedia("(pointer: coarse)").matches) this.view.focus();
    } else {
      this.shown = null;
      if (tab) this.renderMedia(tab);
    }
    this.render();
    this.persistTabs();
    this.dispatchEvent(new CustomEvent("active", { detail: { path } }));
    this.dispatchEvent(new CustomEvent("cursor"));
  }

  renderMedia(tab) {
    this.media.innerHTML = "";
    const data = vfs.read(tab.path);
    if (tab.kind === "image") {
      const mime = { svg: "image/svg+xml", jpg: "image/jpeg" }[extname(tab.path)] ?? `image/${extname(tab.path)}`;
      const url = URL.createObjectURL(new Blob([data], { type: mime }));
      this.media.append(el("img", { src: url, onload: () => setTimeout(() => URL.revokeObjectURL(url), 1000) }));
    } else {
      this.media.append(
        el("div", { style: { textAlign: "center" } }, "The file is not displayed in the text editor because it is either binary or uses an unsupported text encoding.",
          el("div", { style: { marginTop: "10px" } }, `${data.length.toLocaleString()} bytes`)),
      );
    }
  }

  async close(path, { force = false } = {}) {
    const tab = this.tab(path);
    if (!tab) return true;
    const dirty = this.isDirty(path);
    if (dirty && !force && settings.get("files.autoSave") === "off") {
      const ok = await confirmDialog(`Do you want to save the changes you made to ${basename(path)}?`, "Save");
      if (ok) await this.save(path);
    } else if (dirty && !force) await this.save(path);
    const i = this.tabs.indexOf(tab);
    this.tabs.splice(i, 1);
    if (this.active === path) {
      const d = this.docs.get(path);
      if (d && this.shown === d) d.state = this.view.state;
      const next = this.history
        .slice(0, this.historyIndex + 1)
        .reverse()
        .find((p) => p !== path && this.tab(p));
      const fallback = next ?? this.tabs[Math.min(i, this.tabs.length - 1)]?.path ?? null;
      if (fallback) this.activate(fallback);
      else {
        this.active = null;
        this.shown = null;
        this.view.dom.hidden = true;
        this.host.hidden = true;
        this.media.hidden = true;
        this.welcome.hidden = false;
        this.dispatchEvent(new CustomEvent("active", { detail: { path: null } }));
      }
    }
    this.disposeIfUnused(path);
    this.render();
    this.persistTabs();
    return true;
  }
  async closeAll(except = null) {
    for (const t of [...this.tabs]) if (t.path !== except) await this.close(t.path);
  }
  disposeIfUnused(path) {
    if (this.tab(path)) return;
    if (isPython(path) && !path.startsWith("lib:")) return; // keep python docs: cross-file IntelliSense uses unsaved text
    this.docs.delete(path);
  }

  /* ---------- editing state ---------- */
  onUpdate(u) {
    if (u.selectionSet || u.docChanged) this.dispatchEvent(new CustomEvent("cursor"));
    if (!u.docChanged || this.suppress) return;
    const d = this.shown;
    if (!d || d.readOnly) return;
    d.state = u.state;
    const tab = this.tab(d.path);
    if (!tab) return;
    if (tab.preview) tab.preview = false;
    const dirty = d.dirty;
    if (dirty !== !!tab.dirty) {
      tab.dirty = dirty;
      this.render();
    }
    this.dispatchEvent(new CustomEvent("content", { detail: { path: d.path } }));
    if (dirty && settings.get("files.autoSave") === "afterDelay") {
      clearTimeout(this.saveTimers.get(d.path));
      this.saveTimers.set(d.path, setTimeout(() => this.save(d.path, { auto: true }), settings.get("files.autoSaveDelay")));
    }
  }
  isDirty(path) {
    const d = this.docs.get(path);
    if (!d) return false;
    if (d === this.shown) d.state = this.view.state;
    return d.dirty;
  }
  /** Replace the whole text of a document as one undoable edit (format, rename, external change). */
  replaceText(path, text, { asSaved = false } = {}) {
    const d = this.getDoc(path);
    const cur = d === this.shown ? this.view.state : d.state;
    const old = cur.doc.toString();
    if (old === text) return;
    // minimal diff: common prefix / suffix keeps the cursor and scroll stable
    let a = 0;
    while (a < old.length && a < text.length && old[a] === text[a]) a++;
    let b = 0;
    while (b < old.length - a && b < text.length - a && old[old.length - 1 - b] === text[text.length - 1 - b]) b++;
    const spec = { changes: { from: a, to: old.length - b, insert: text.slice(a, text.length - b) }, userEvent: "replace" };
    if (d === this.shown) {
      this.suppress = asSaved;
      this.view.dispatch(spec);
      this.suppress = false;
      d.state = this.view.state;
    } else d.state = d.state.update(spec).state;
    if (asSaved) d.saved = d.state.doc;
    const tab = this.tab(path);
    if (tab) {
      tab.dirty = d.dirty;
      this.render();
    }
    if (!asSaved && d !== this.shown) this.dispatchEvent(new CustomEvent("content", { detail: { path } }));
  }

  /* ---------- saving ---------- */
  async save(path = this.active, { auto = false } = {}) {
    if (!path || path.startsWith("lib:")) return;
    clearTimeout(this.saveTimers.get(path));
    const d = this.docs.get(path);
    if (!d) return;
    if (d === this.shown) d.state = this.view.state;
    if (!auto && settings.get("editor.formatOnSave") && isPython(path)) {
      try {
        await this.formatter?.(path);
      } catch (e) {
        notify(e.message, { type: "warning" });
      }
    }
    if (d === this.shown) d.state = this.view.state;
    this.writing = path;
    vfs.write(path, d.getValue());
    this.writing = null;
    d.saved = d.state.doc;
    const tab = this.tab(path);
    if (tab) {
      tab.dirty = false;
      this.render();
    }
    this.dispatchEvent(new CustomEvent("saved", { detail: { path } }));
  }
  async saveAll() {
    for (const t of this.tabs) if (this.isDirty(t.path)) await this.save(t.path);
  }

  /** File changed by a program / explorer: refresh unless the user has unsaved edits there. */
  onExternalModify(path) {
    if (this.writing === path) return;
    const tab = this.tab(path);
    if (tab && tab.kind !== "text") {
      tab.kind = this.kindOf(path);
      if (this.active === path) this.activate(path, { focus: false });
      return;
    }
    const d = this.docs.get(path);
    if (!d) return;
    const value = vfs.read(path);
    if (typeof value !== "string" || this.isDirty(path)) return;
    this.replaceText(path, value, { asSaved: true });
  }

  onRename(moves) {
    for (const [from, to] of moves) {
      const d = this.docs.get(from);
      if (d) {
        if (d === this.shown) d.state = this.view.state;
        this.docs.delete(from);
        d.path = to;
        if (languageFor(from) !== languageFor(to)) {
          const v = this.compartmentValues(false, languageFor(to));
          d.state = d.state.update({ effects: comp.lang.reconfigure(v.lang) }).state;
        }
        this.docs.set(to, d);
        if (d === this.shown) {
          this.suppress = true;
          this.view.setState(d.state);
          this.suppress = false;
        }
      }
      const m = this.markers.get(from);
      if (m) {
        this.markers.delete(from);
        this.markers.set(to, m);
      }
      const tab = this.tab(from);
      if (tab) tab.path = to;
      if (this.active === from) this.active = to;
      this.history = this.history.map((p) => (p === from ? to : p));
    }
    if (this.active) this.activate(this.active, { focus: false });
    this.render();
    this.dispatchEvent(new CustomEvent("markers"));
  }

  onDelete(removed) {
    for (const p of removed) {
      if (this.tab(p)) this.close(p, { force: true });
      this.docs.delete(p);
      this.markers.delete(p);
    }
    this.dispatchEvent(new CustomEvent("markers"));
  }

  reset() {
    this.tabs = [];
    this.active = null;
    this.shown = null;
    this.history = [];
    this.historyIndex = -1;
    this.docs.clear();
    this.markers.clear();
    this.view.dom.hidden = true;
    this.host.hidden = true;
    this.media.hidden = true;
    this.welcome.hidden = false;
    this.render();
    this.dispatchEvent(new CustomEvent("markers"));
  }

  /* ---------- markers (diagnostics) ---------- */
  /** markers: [{line, col, endLine, endCol, message, severity:'error'|'warning'|'info'|'hint', source, actions, unused}] (1-based) */
  setMarkers(path, owner, list) {
    let m = this.markers.get(path);
    if (!m) this.markers.set(path, (m = new Map()));
    if (!list?.length) m.delete(owner);
    else m.set(owner, list);
    const d = this.docs.get(path);
    if (d) this.applyMarkers(d);
    this.dispatchEvent(new CustomEvent("markers"));
    this.render();
  }
  getMarkers(path) {
    return [...(this.markers.get(path)?.values() ?? [])].flat();
  }
  allMarkers() {
    const out = [];
    for (const [path, m] of this.markers) for (const list of m.values()) for (const x of list) out.push({ path, ...x });
    return out;
  }
  applyMarkers(d) {
    const st = d === this.shown ? this.view.state : d.state;
    const diags = this.getMarkers(d.path).map((x) => {
      const line = st.doc.line(Math.max(1, Math.min(x.line, st.doc.lines)));
      const from = Math.min(line.from + Math.max(0, x.col - 1), line.to);
      const endLine = st.doc.line(Math.max(1, Math.min(x.endLine ?? x.line, st.doc.lines)));
      let to = Math.min(endLine.from + Math.max(0, (x.endCol ?? x.col + 1) - 1), endLine.to);
      if (to <= from) to = Math.min(from + 1, st.doc.length);
      return {
        from, to: Math.max(from, to), severity: x.severity, message: x.message, source: x.source,
        markClass: x.unused ? "cm-unnecessary" : undefined, actions: x.actions,
      };
    });
    const spec = setDiagnostics(st, diags);
    if (d === this.shown) {
      this.suppress = true;
      this.view.dispatch(spec);
      this.suppress = false;
      d.state = this.view.state;
    } else d.state = d.state.update(spec).state;
  }

  /* ---------- helpers used by commands, palette and key bar ---------- */
  hasFocus() {
    return !!this.activeDoc && this.view.hasFocus;
  }
  focus() {
    if (this.activeDoc) this.view.focus();
  }
  cursor() {
    const s = this.view.state;
    const h = s.selection.main.head;
    const l = s.doc.lineAt(h);
    return { line: l.number, col: h - l.from + 1, offset: h };
  }
  selection() {
    const s = this.view.state;
    const r = s.selection.main;
    return { from: r.from, to: r.to, empty: r.empty, text: s.sliceDoc(r.from, r.to), line: s.doc.lineAt(r.head).number };
  }
  lineText(n) {
    const doc = this.view.state.doc;
    return doc.line(Math.max(1, Math.min(n, doc.lines))).text;
  }
  lineCount() {
    return this.view.state.doc.lines;
  }
  /** selection: {line, col, endLine?, endCol?} (1-based) */
  select(sel, { center = true } = {}) {
    const doc = this.view.state.doc;
    const off = (line, col) => {
      const l = doc.line(Math.max(1, Math.min(line, doc.lines)));
      return Math.min(l.from + Math.max(0, (col ?? 1) - 1), l.to);
    };
    const anchor = off(sel.line, sel.col);
    const head = sel.endLine != null ? off(sel.endLine, sel.endCol) : anchor;
    this.pendingScroll = null;
    this.view.dispatch({ selection: { anchor, head }, effects: EditorView.scrollIntoView(head, { y: center ? "center" : "nearest" }) });
  }
  setCursor(line, col = 1, opts) {
    this.select({ line, col }, opts);
  }
  insert(text) {
    if (!this.activeDoc) return;
    this.view.dispatch(this.view.state.replaceSelection(text), { userEvent: "input.type", scrollIntoView: true });
  }
  /** Key bar actions */
  key(name) {
    const v = this.view;
    const cmd = {
      left: cursorCharLeft, right: cursorCharRight, up: cursorLineUp, down: cursorLineDown, home: cursorLineBoundaryBackward,
      end: cursorLineBoundaryForward, tab: (vv) => acceptCompletion(vv) || indentMore(vv), outdent: indentLess, undo, redo,
      comment: toggleComment, suggest: startCompletion, esc: (vv) => closeCompletion(vv) || closeSearchPanel(vv),
    }[name];
    if (cmd) {
      v.focus();
      cmd(v);
    }
  }
  openFind() {
    if (this.activeDoc) openSearchPanel(this.view);
  }

  showContextMenu(x, y) {
    const items = [];
    for (const f of this.contextItems) {
      const got = f();
      if (got?.length) {
        if (items.length) items.push("-");
        items.push(...got);
      }
    }
    const ro = this.activeDoc?.readOnly;
    items.push(
      "-",
      ro ? null : { label: "Cut", key: "CtrlCmd+X", run: () => this.clipboard("cut") },
      { label: "Copy", key: "CtrlCmd+C", run: () => this.clipboard("copy") },
      ro ? null : { label: "Paste", key: "CtrlCmd+V", run: () => this.clipboard("paste") },
    );
    contextMenu(x, y, items.filter(Boolean));
  }
  async clipboard(action) {
    const v = this.view;
    const r = v.state.selection.main;
    const text = r.empty ? v.state.doc.lineAt(r.head).text + "\n" : v.state.sliceDoc(r.from, r.to);
    try {
      if (action === "paste") {
        const t = await navigator.clipboard.readText();
        v.dispatch(v.state.replaceSelection(t), { userEvent: "input.paste", scrollIntoView: true });
      } else {
        await navigator.clipboard.writeText(text);
        if (action === "cut" && !r.empty) v.dispatch({ changes: { from: r.from, to: r.to }, userEvent: "delete.cut" });
        else if (action === "cut") {
          const l = v.state.doc.lineAt(r.head);
          v.dispatch({ changes: { from: l.from, to: Math.min(l.to + 1, v.state.doc.length) }, userEvent: "delete.cut" });
        }
      }
    } catch {
      notify("Clipboard access was blocked. Use ⌘C / ⌘V on the keyboard.", { type: "warning" });
    }
    v.focus();
  }

  /* ---------- navigation history ---------- */
  recordHistory(path) {
    if (this.history[this.historyIndex] === path) return;
    this.history = this.history.slice(0, this.historyIndex + 1);
    this.history.push(path);
    if (this.history.length > 50) this.history.shift();
    this.historyIndex = this.history.length - 1;
  }
  navigate(delta) {
    let i = this.historyIndex + delta;
    while (i >= 0 && i < this.history.length && !vfs.exists(this.history[i]) && !this.tab(this.history[i])) i += delta;
    if (i < 0 || i >= this.history.length) return;
    this.historyIndex = i;
    this.open(this.history[i], { record: false });
  }

  persistTabs() {
    const keep = this.tabs.filter((t) => !t.preview && t.kind !== "lib").map((t) => t.path);
    state.set(`tabs.${vfs.ws}`, { tabs: keep, active: keep.includes(this.active) ? this.active : keep[0] });
  }
  restoreTabs() {
    const saved = state.get(`tabs.${vfs.ws}`, null);
    if (!saved) return false;
    for (const p of saved.tabs) if (vfs.exists(p)) this.open(p, { pin: true, focus: false });
    if (saved.active && vfs.exists(saved.active)) this.open(saved.active, { pin: true, focus: false });
    return this.tabs.length > 0;
  }

  /* ---------- rendering ---------- */
  markerState(path) {
    const list = this.getMarkers(path);
    if (list.some((m) => m.severity === "error")) return "error";
    if (list.some((m) => m.severity === "warning")) return "warning";
    return null;
  }
  render() {
    if (!this.tabsEl) return;
    this.tabsEl.innerHTML = "";
    for (const t of this.tabs) {
      const name = t.kind === "lib" ? basename(t.path.slice(4)) : basename(t.path);
      const dup = this.tabs.some((o) => o !== t && basename(o.path) === name);
      const markers = this.markerState(t.path);
      const tabEl = el(
        "div",
        {
          class: `tab${t.path === this.active ? " active" : ""}${t.preview ? " preview" : ""}${t.dirty ? " dirty" : ""}${markers ? " has-" + markers : ""}`,
          role: "tab",
          title: t.path,
        },
        t.kind === "lib" ? icon("lock", "file-icon") : fileIcon(t.path),
        el("span", { class: "tab-label" }, name),
        dup ? el("span", { class: "tab-desc" }, dirname(t.path) || "./") : null,
        el("button", { class: "tab-close", title: "Close (⌘W)" }, icon("close")),
      );
      tabEl.addEventListener("click", (e) => {
        if (e.target.closest(".tab-close")) return this.close(t.path);
        this.open(t.path);
      });
      tabEl.addEventListener("dblclick", () => {
        t.preview = false;
        this.render();
      });
      tabEl.addEventListener("auxclick", (e) => e.button === 1 && this.close(t.path));
      onContextMenu(tabEl, (e, x, y) =>
        contextMenu(x, y, [
          { label: "Close", key: "CtrlCmd+W", run: () => this.close(t.path) },
          { label: "Close Others", run: () => this.closeAll(t.path) },
          { label: "Close All", run: () => this.closeAll() },
          "-",
          { label: "Copy Path", run: () => navigator.clipboard?.writeText(t.path) },
          t.kind === "text" ? { label: "Share…", run: () => this.dispatchEvent(new CustomEvent("command", { detail: ["workbench.action.share", t.path] })) } : null,
          t.kind !== "lib" ? { label: "Reveal in Explorer", run: () => this.dispatchEvent(new CustomEvent("reveal", { detail: { path: t.path } })) } : null,
          t.preview ? { label: "Keep Open", run: () => ((t.preview = false), this.render()) } : null,
        ]),
      );
      this.tabsEl.append(tabEl);
    }
    this.tabsEl.querySelector(".tab.active")?.scrollIntoView({ inline: "nearest", block: "nearest" });
    // breadcrumbs
    this.crumbs.innerHTML = "";
    this.crumbs.hidden = !this.active;
    if (this.active) {
      const parts = this.active.replace(/^lib:\/?/, "").split("/");
      parts.forEach((p, i) => {
        if (i) this.crumbs.append(icon("chevron-right"));
        if (i === parts.length - 1) this.crumbs.append(fileIcon(p));
        this.crumbs.append(el("span", { class: "crumb" }, p));
      });
    }
    document.getElementById("nav-back").disabled = this.historyIndex <= 0;
    document.getElementById("nav-fwd").disabled = this.historyIndex >= this.history.length - 1;
  }

  renderWelcome() {
    const kb = (s) => s.split(" ").map((k) => el("kbd", {}, k));
    this.welcome.append(
      el("div", { class: "wl-logo" }),
      el(
        "table",
        {},
        [
          ["Show All Commands", "⌘ ⇧ P"],
          ["Go to File", "⌘ P"],
          ["Run Python File", "F5"],
          ["Toggle Terminal", "⌃ `"],
          ["Find in Files", "⌘ ⇧ F"],
        ].map(([l, k]) => el("tr", {}, el("td", {}, l), el("td", {}, kb(k)))),
      ),
      el(
        "div",
        { class: "wl-actions" },
        el("button", { class: "btn", onclick: () => this.dispatchEvent(new CustomEvent("command", { detail: "file.newFile" })) }, "New File"),
        el("button", { class: "btn secondary", onclick: () => this.dispatchEvent(new CustomEvent("command", { detail: "workbench.action.quickOpen" })) }, "Open File…"),
      ),
    );
  }

  languageName(path) {
    if (path?.startsWith("lib:")) return "Python";
    return LANG_NAMES[languageFor(path)] ?? "Plain Text";
  }
}

export const editors = new EditorGroup();
export { StateEffect };
