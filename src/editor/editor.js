// Editor group: a single Monaco editor with VS Code-like tabs (preview tabs, dirty markers),
// per-file view state, auto save, breadcrumbs and back/forward navigation.
import * as monaco from "./monaco.js";
import EditorWorker from "monaco-esm/editor/editor.worker.js?worker";
import { vfs, basename, dirname, extname, looksText } from "../vfs.js";
import { settings, state } from "../settings.js";
import { el, icon, fileIcon, notify, onContextMenu, contextMenu, confirmDialog } from "../ui.js";
import { registerPython, defineThemes } from "../python/language.js";

self.MonacoEnvironment = { getWorker: () => new EditorWorker() };

const LANG_BY_EXT = {
  py: "python", pyi: "python", pyw: "python", md: "markdown", json: "javascript", js: "javascript", mjs: "javascript",
  ts: "javascript", html: "html", htm: "html", css: "css", yml: "yaml", yaml: "yaml", ini: "ini", cfg: "ini",
  toml: "ini", sh: "shell", xml: "xml", svg: "xml", sql: "sql", c: "cpp", h: "cpp", cpp: "cpp", java: "java",
};
const LANG_NAMES = { python: "Python", markdown: "Markdown", javascript: "JavaScript", html: "HTML", css: "CSS", yaml: "YAML", ini: "INI", shell: "Shell Script", xml: "XML", sql: "SQL", cpp: "C++", java: "Java", plaintext: "Plain Text" };
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico"]);

export const languageFor = (path) => LANG_BY_EXT[extname(path)] ?? "plaintext";
export const uriFor = (path) => monaco.Uri.from({ scheme: "file", path: "/" + path });
export const pathFor = (uri) => (uri.scheme === "file" ? uri.path.slice(1) : null);

class EditorGroup extends EventTarget {
  constructor() {
    super();
    this.tabs = []; // {path, preview, dirty, viewState, kind:'text'|'image'|'binary'}
    this.active = null;
    this.history = [];
    this.historyIndex = -1;
    this.saveTimers = new Map();
    this.savedVersion = new Map(); // path -> alternativeVersionId when saved
    this.suppressDirty = false;
  }

  init() {
    registerPython();
    defineThemes();
    this.host = document.getElementById("monaco");
    this.media = document.getElementById("media-view");
    this.welcome = document.getElementById("welcome");
    this.tabsEl = document.getElementById("tabs");
    this.crumbs = document.getElementById("breadcrumbs");

    this.editor = monaco.editor.create(this.host, {
      ...this.optionsFromSettings(),
      automaticLayout: true,
      model: null,
      fixedOverflowWidgets: true,
      scrollBeyondLastLine: true,
      smoothScrolling: true,
      mouseWheelZoom: true,
      padding: { top: 4 },
      renderLineHighlight: "all",
      suggest: { showStatusBar: true, preview: true, selectionMode: "whenQuickSuggestion", localityBonus: true },
      inlineSuggest: { enabled: true },
      parameterHints: { enabled: true, cycle: true },
      quickSuggestionsDelay: 10,
      acceptSuggestionOnEnter: "on",
      tabCompletion: "on",
      wordBasedSuggestions: "off",
      showUnused: true,
      "semanticHighlighting.enabled": true,
      linkedEditing: true,
      colorDecorators: true,
      dragAndDrop: true,
      copyWithSyntaxHighlighting: true,
      scrollbar: { verticalScrollbarSize: 12, horizontalScrollbarSize: 12, useShadows: false },
      overviewRulerBorder: false,
      contextmenu: true,
      emptySelectionClipboard: true,
      definitionLinkOpensInPeek: false,
    });
    this.applyTheme();
    settings.onChange((key) => {
      this.editor.updateOptions(this.optionsFromSettings());
      if (key === "workbench.colorTheme") this.applyTheme();
      if (key === "editor.tabSize") for (const m of monaco.editor.getModels()) m.updateOptions({ tabSize: settings.get("editor.tabSize") });
    });

    this.editor.onDidChangeModelContent(() => this.onContentChange());
    this.editor.onDidChangeCursorPosition((e) => {
      this.dispatchEvent(new CustomEvent("cursor", { detail: e.position }));
      if (e.reason === 3 /* explicit */ || e.source === "api") return;
    });
    this.editor.onDidBlurEditorText(() => {
      if (settings.get("files.autoSave") === "onFocusChange") this.saveAll();
    });
    // Ctrl/Cmd+click definitions in other files open the right tab
    monaco.editor.registerEditorOpener({
      openCodeEditor: (source, resource, sel) => {
        const p = pathFor(resource);
        const selection0 = sel && ("startLineNumber" in sel ? sel : { line: sel.lineNumber, col: sel.column });
        if (resource.scheme === "pylib") {
          this.openLib(resource, selection0);
          return true;
        }
        if (p == null || !vfs.exists(p)) return false;
        const selection = sel && ("startLineNumber" in sel ? sel : { line: sel.lineNumber, col: sel.column });
        this.open(p, { selection, pin: true });
        return true;
      },
    });

    vfs.addEventListener("rename", (e) => this.onRename(e.detail.moves));
    vfs.addEventListener("delete", (e) => this.onDelete(e.detail.removed));
    vfs.addEventListener("modify", (e) => this.onExternalModify(e.detail.path));
    vfs.addEventListener("create", (e) => this.onExternalModify(e.detail.path));
    vfs.addEventListener("reset", () => this.reset());
    this.renderWelcome();
    this.render();
  }

  optionsFromSettings() {
    return {
      fontSize: settings.get("editor.fontSize"),
      fontFamily: settings.get("editor.fontFamily"),
      fontLigatures: settings.get("editor.fontLigatures"),
      tabSize: settings.get("editor.tabSize"),
      wordWrap: settings.get("editor.wordWrap"),
      minimap: { enabled: settings.get("editor.minimap.enabled"), renderCharacters: false, scale: 1 },
      lineNumbers: settings.get("editor.lineNumbers"),
      renderWhitespace: settings.get("editor.renderWhitespace"),
      cursorBlinking: settings.get("editor.cursorBlinking"),
      cursorSmoothCaretAnimation: settings.get("editor.cursorSmoothCaretAnimation"),
      stickyScroll: { enabled: settings.get("editor.stickyScroll.enabled") },
      bracketPairColorization: { enabled: settings.get("editor.bracketPairColorization.enabled") },
      guides: { bracketPairs: settings.get("editor.guides.bracketPairs"), indentation: true, highlightActiveIndentation: true },
      quickSuggestions: settings.get("editor.quickSuggestions") ? { other: true, comments: false, strings: false } : false,
    };
  }

  applyTheme() {
    const t = settings.get("workbench.colorTheme");
    monaco.editor.setTheme(t === "light" ? "light-modern" : "dark-modern");
    document.getElementById("app").classList.toggle("theme-light", t === "light");
    document.getElementById("app").classList.toggle("theme-dark", t !== "light");
    document.documentElement.classList.toggle("theme-light", t === "light");
    document.querySelector('meta[name="theme-color"]').content = t === "light" ? "#f8f8f8" : "#181818";
  }

  /* ---------- models ---------- */
  getModel(path, create = true) {
    const uri = uriFor(path);
    let model = monaco.editor.getModel(uri);
    if (!model && create) {
      const value = vfs.read(path);
      model = monaco.editor.createModel(typeof value === "string" ? value : "", languageFor(path), uri);
      model.updateOptions({ tabSize: settings.get("editor.tabSize"), insertSpaces: true });
      this.savedVersion.set(path, model.getAlternativeVersionId());
    }
    return model;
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
  openLib(uri, selection) {
    const path = "lib:" + uri.path;
    if (!this.tab(path)) this.tabs.push({ path, preview: false, dirty: false, viewState: null, kind: "lib", uri });
    this.activate(path);
    if (selection) {
      const range = "startLineNumber" in selection ? selection : new monaco.Range(selection.line, selection.col ?? 1, selection.line, selection.col ?? 1);
      this.editor.setSelection(range);
      this.editor.revealRangeInCenter(range, 0);
    }
  }

  async open(path, { pin = false, preview = false, selection = null, focus = true, record = true } = {}) {
    if (!vfs.exists(path) || vfs.isDir(path)) return;
    let tab = this.tab(path);
    if (!tab) {
      const previewTab = preview && !pin ? this.tabs.find((t) => t.preview) : null;
      tab = { path, preview: preview && !pin, dirty: false, viewState: null, kind: this.kindOf(path) };
      if (previewTab && !previewTab.dirty) {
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
    if (selection && tab.kind === "text") {
      const range = "startLineNumber" in selection ? selection : new monaco.Range(selection.line, selection.col ?? 1, selection.endLine ?? selection.line, selection.endCol ?? selection.col ?? 1);
      this.editor.setSelection(range);
      this.editor.revealRangeInCenterIfOutsideViewport(range, 0);
    }
    return tab;
  }

  activate(path, { focus = true } = {}) {
    const prev = this.activeTab;
    if (prev && (prev.kind === "text" || prev.kind === "lib") && prev.path !== path) prev.viewState = this.editor.saveViewState();
    this.active = path;
    const tab = this.activeTab;
    const textual = tab && (tab.kind === "text" || tab.kind === "lib");
    this.host.hidden = !textual;
    this.media.hidden = !tab || textual;
    this.welcome.hidden = !!tab;
    this.editor.updateOptions({ readOnly: tab?.kind === "lib" });
    if (textual) {
      const model = tab.kind === "lib" ? monaco.editor.getModel(tab.uri) : this.getModel(path);
      if (this.editor.getModel() !== model) {
        this.editor.setModel(model);
        if (tab.viewState) this.editor.restoreViewState(tab.viewState);
      }
      if (focus && !matchMedia("(pointer: coarse)").matches) this.editor.focus();
    } else {
      this.editor.setModel(null);
      if (tab) this.renderMedia(tab);
    }
    this.render();
    this.persistTabs();
    this.dispatchEvent(new CustomEvent("active", { detail: { path } }));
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
    if (tab.dirty && !force && settings.get("files.autoSave") === "off") {
      const ok = await confirmDialog(`Do you want to save the changes you made to ${basename(path)}?`, "Save");
      if (ok) await this.save(path);
    } else if (tab.dirty) await this.save(path);
    const i = this.tabs.indexOf(tab);
    this.tabs.splice(i, 1);
    if (this.active === path) {
      const next = this.history
        .slice(0, this.historyIndex + 1)
        .reverse()
        .find((p) => p !== path && this.tab(p));
      const fallback = next ?? this.tabs[Math.min(i, this.tabs.length - 1)]?.path ?? null;
      if (fallback) this.activate(fallback);
      else {
        this.active = null;
        this.editor.setModel(null);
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
    if (path.startsWith("lib:")) return;
    if (path.endsWith(".py")) return; // keep python models alive for IntelliSense across files
    if (!this.tab(path)) monaco.editor.getModel(uriFor(path))?.dispose();
  }

  /* ---------- saving ---------- */
  onContentChange() {
    if (this.suppressDirty) return;
    const model = this.editor.getModel();
    const path = model && pathFor(model.uri);
    if (path == null) return;
    const tab = this.tab(path);
    if (!tab) return;
    const dirty = model.getAlternativeVersionId() !== this.savedVersion.get(path);
    if (tab.preview) tab.preview = false;
    if (dirty !== tab.dirty) {
      tab.dirty = dirty;
      this.render();
    }
    this.dispatchEvent(new CustomEvent("content", { detail: { path } }));
    if (dirty && settings.get("files.autoSave") === "afterDelay") {
      clearTimeout(this.saveTimers.get(path));
      this.saveTimers.set(path, setTimeout(() => this.save(path, { auto: true }), settings.get("files.autoSaveDelay")));
    }
  }

  async save(path = this.active, { auto = false } = {}) {
    if (!path) return;
    clearTimeout(this.saveTimers.get(path));
    const model = this.getModel(path, false);
    const tab = this.tab(path);
    if (!model) return;
    if (!auto && settings.get("editor.formatOnSave") && languageFor(path) === "python") {
      try {
        await this.formatter?.(model);
      } catch (e) {
        notify(e.message, { type: "warning" });
      }
    }
    this.writing = path;
    vfs.write(path, model.getValue());
    this.writing = null;
    this.savedVersion.set(path, model.getAlternativeVersionId());
    if (tab) {
      tab.dirty = false;
      this.render();
    }
    this.dispatchEvent(new CustomEvent("saved", { detail: { path } }));
  }
  async saveAll() {
    for (const t of this.tabs) if (t.dirty) await this.save(t.path);
  }

  /** File changed by a program / explorer: refresh model unless the user has unsaved edits there. */
  onExternalModify(path) {
    if (this.writing === path) return;
    const model = monaco.editor.getModel(uriFor(path));
    const tab = this.tab(path);
    if (tab && tab.kind !== "text") {
      tab.kind = this.kindOf(path);
      if (this.active === path) this.activate(path, { focus: false });
      return;
    }
    if (!model) return;
    const value = vfs.read(path);
    if (typeof value !== "string" || value === model.getValue()) return;
    if (tab?.dirty) return;
    this.suppressDirty = true;
    model.pushEditOperations([], [{ range: model.getFullModelRange(), text: value }], () => null);
    this.suppressDirty = false;
    this.savedVersion.set(path, model.getAlternativeVersionId());
  }

  onRename(moves) {
    for (const [from, to] of moves) {
      const model = monaco.editor.getModel(uriFor(from));
      const tab = this.tab(from);
      if (model) {
        const isActive = this.editor.getModel() === model;
        const vs = isActive ? this.editor.saveViewState() : tab?.viewState;
        const value = model.getValue();
        model.dispose();
        const nm = monaco.editor.createModel(value, languageFor(to), uriFor(to));
        nm.updateOptions({ tabSize: settings.get("editor.tabSize") });
        this.savedVersion.set(to, tab?.dirty ? -1 : nm.getAlternativeVersionId());
        if (tab) tab.viewState = vs;
      }
      if (tab) tab.path = to;
      if (this.active === from) this.active = to;
      this.history = this.history.map((p) => (p === from ? to : p));
    }
    if (this.active) this.activate(this.active, { focus: false });
    this.render();
  }

  onDelete(removed) {
    for (const p of removed) {
      if (this.tab(p)) {
        const t = this.tab(p);
        t.dirty = false;
        this.close(p, { force: true });
      }
      monaco.editor.getModel(uriFor(p))?.dispose();
    }
  }

  reset() {
    this.tabs = [];
    this.active = null;
    this.history = [];
    this.historyIndex = -1;
    this.editor.setModel(null);
    for (const m of monaco.editor.getModels()) m.dispose();
    this.host.hidden = true;
    this.media.hidden = true;
    this.welcome.hidden = false;
    this.render();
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
    while (i >= 0 && i < this.history.length && !vfs.exists(this.history[i])) i += delta;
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
  render() {
    this.tabsEl.innerHTML = "";
    for (const t of this.tabs) {
      const name = basename(t.path);
      const dup = this.tabs.some((o) => o !== t && basename(o.path) === name);
      const markers = this.markerState?.(t.path);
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
          { label: "Reveal in Explorer", run: () => this.dispatchEvent(new CustomEvent("reveal", { detail: { path: t.path } })) },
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
      const parts = this.active.replace(/^lib:\//, "").split("/");
      parts.forEach((p, i) => {
        if (i) this.crumbs.append(icon("chevron-right"));
        this.crumbs.append(i === parts.length - 1 ? fileIcon(p) : null, el("span", { class: "crumb" }, p));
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
    return LANG_NAMES[languageFor(path)] ?? "Plain Text";
  }
}

export const editors = new EditorGroup();
export { monaco };
