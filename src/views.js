// Side bar views (Search, Packages, Settings) and panel views (Problems, Plots).
import { vfs, basename, dirname } from "./vfs.js";
import { el, icon, fileIcon, escapeHtml, notify, confirmDialog } from "./ui.js";
import { settings, SCHEMA } from "./settings.js";
import { python } from "./python/runtime.js";
import { monaco, editors, pathFor } from "./editor/editor.js";

/* ====================== Search ====================== */
export class SearchView {
  constructor(root) {
    this.opts = { case: false, word: false, regex: false };
    this.collapsed = new Set();
    const toggle = (key, ic, title) => {
      const b = el("button", { class: "toggle", title }, icon(ic));
      b.addEventListener("click", () => {
        this.opts[key] = !this.opts[key];
        b.classList.toggle("on", this.opts[key]);
        this.run();
      });
      return b;
    };
    this.query = el("input", { placeholder: "Search", autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
    this.replace = el("input", { placeholder: "Replace", autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
    this.include = el("input", { placeholder: "files to include (e.g. *.py)", autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
    this.replaceRow = el("div", { class: "input-wrap" }, this.replace, el("button", { class: "toggle", title: "Replace All", onclick: () => this.replaceAll() }, icon("replace-all")));
    this.summary = el("div", { class: "search-summary" });
    this.body = el("div", { class: "view-body" });
    root.append(
      el("div", { class: "view-title" }, el("span", {}, "Search"),
        el("div", { class: "actions" }, el("button", { class: "tb-btn", title: "Clear Search Results", onclick: () => ((this.query.value = ""), this.run()) }, icon("clear-all")))),
      el("div", { class: "search-form" },
        el("div", { class: "input-wrap" }, this.query, toggle("case", "case-sensitive", "Match Case"), toggle("word", "whole-word", "Match Whole Word"), toggle("regex", "regex", "Use Regular Expression")),
        this.replaceRow,
        this.include),
      this.summary,
      this.body,
    );
    let t;
    for (const i of [this.query, this.include, this.replace]) {
      i.addEventListener("input", () => {
        clearTimeout(t);
        t = setTimeout(() => this.run(), 200);
      });
      i.addEventListener("keydown", (e) => e.key === "Enter" && this.run());
    }
    vfs.addEventListener("change", () => this.query.value && (clearTimeout(t), (t = setTimeout(() => this.run(), 400))));
  }
  focus(text) {
    if (text) this.query.value = text;
    this.query.focus();
    this.query.select();
    this.run();
  }
  regex() {
    const q = this.query.value;
    if (!q) return null;
    let src = this.opts.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (this.opts.word) src = `\\b${src}\\b`;
    try {
      return new RegExp(src, this.opts.case ? "g" : "gi");
    } catch {
      return null;
    }
  }
  includeMatch(path) {
    const pats = this.include.value.split(",").map((s) => s.trim()).filter(Boolean);
    if (!pats.length) return true;
    return pats.some((p) => new RegExp("^" + p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "§").replace(/\*/g, "[^/]*").replace(/§/g, ".*").replace(/\?/g, ".") + "$").test(path) || new RegExp("(^|/)" + p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*") + "$").test(path));
  }
  text(path) {
    const m = monaco.editor.getModel(monaco.Uri.from({ scheme: "file", path: "/" + path }));
    if (m) return m.getValue();
    const v = vfs.read(path);
    return typeof v === "string" ? v : null;
  }
  run() {
    this.body.innerHTML = "";
    this.summary.textContent = "";
    const re = this.regex();
    if (!re) return;
    let total = 0;
    let files = 0;
    const repl = this.replace.value;
    for (const f of vfs.files().sort((a, b) => a.path.localeCompare(b.path))) {
      if (!this.includeMatch(f.path)) continue;
      const text = this.text(f.path);
      if (text == null) continue;
      const lines = text.split("\n");
      const hits = [];
      lines.forEach((line, i) => {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(line)) && hits.length < 1000) {
          hits.push({ line: i + 1, col: m.index + 1, len: m[0].length, text: line });
          if (!m[0].length) re.lastIndex++;
        }
      });
      if (!hits.length) continue;
      files++;
      total += hits.length;
      const open = !this.collapsed.has(f.path);
      const head = el("div", { class: "tree-row", style: { paddingLeft: "8px" } },
        el("span", { class: "twistie" }, icon(open ? "chevron-down" : "chevron-right")), fileIcon(f.path),
        el("span", { class: "label" }, basename(f.path), el("span", { class: "meta" }, dirname(f.path))),
        el("span", { class: "badge" }, String(hits.length)));
      head.addEventListener("click", () => {
        open ? this.collapsed.add(f.path) : this.collapsed.delete(f.path);
        this.run();
      });
      this.body.append(head);
      if (!open) continue;
      for (const h of hits.slice(0, 200)) {
        const start = Math.max(0, h.col - 1 - 30);
        const pre = (start ? "…" : "") + h.text.slice(start, h.col - 1).trimStart();
        const match = h.text.slice(h.col - 1, h.col - 1 + h.len);
        const post = h.text.slice(h.col - 1 + h.len, h.col - 1 + h.len + 80);
        const html = escapeHtml(pre) + (repl ? `<mark class="del">${escapeHtml(match)}</mark><ins>${escapeHtml(repl)}</ins>` : `<mark>${escapeHtml(match)}</mark>`) + escapeHtml(post);
        const row = el("div", { class: "tree-row match-line", html: `<span class="label">${html}</span>` });
        row.addEventListener("click", () => editors.open(f.path, { preview: true, selection: { line: h.line, col: h.col, endCol: h.col + h.len } }));
        this.body.append(row);
      }
    }
    this.summary.textContent = total ? `${total} result${total > 1 ? "s" : ""} in ${files} file${files > 1 ? "s" : ""}` : "No results found.";
  }
  async replaceAll() {
    const re = this.regex();
    if (!re) return;
    const repl = this.replace.value;
    let count = 0;
    const targets = vfs.files().filter((f) => this.includeMatch(f.path) && this.text(f.path) != null);
    for (const f of targets) count += (this.text(f.path).match(re) ?? []).length;
    if (!count) return;
    if (!(await confirmDialog(`Replace ${count} occurrence${count > 1 ? "s" : ""} with '${repl}'?`, "Replace"))) return;
    for (const f of targets) {
      const text = this.text(f.path);
      const next = text.replace(re, this.opts.regex ? repl : () => repl);
      if (next === text) continue;
      const m = monaco.editor.getModel(monaco.Uri.from({ scheme: "file", path: "/" + f.path }));
      if (m) {
        m.pushEditOperations([], [{ range: m.getFullModelRange(), text: next }], () => null);
        await editors.save(f.path);
      } else vfs.write(f.path, next);
    }
    this.run();
  }
}

/* ====================== Packages ====================== */
export class PackagesView {
  constructor(root) {
    this.input = el("input", { placeholder: "Package name, e.g. requests, numpy", autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
    this.list = el("div", { class: "view-body" });
    const install = () => {
      const names = this.input.value.split(/[\s,]+/).filter(Boolean);
      if (!names.length) return;
      this.input.value = "";
      this.onInstall?.(names);
    };
    this.input.addEventListener("keydown", (e) => e.key === "Enter" && install());
    root.append(
      el("div", { class: "view-title" }, el("span", {}, "Python Packages"),
        el("div", { class: "actions" }, el("button", { class: "tb-btn", title: "Refresh", onclick: () => this.refresh() }, icon("refresh")))),
      el("div", { class: "form-block" },
        el("div", { class: "form-row" }, this.input, el("button", { class: "btn", onclick: install }, "Install")),
        el("div", { class: "setting-desc" },
          "Installs from PyPI (pure-Python wheels) and the Pyodide repository (numpy, pandas, matplotlib, scipy, scikit-learn…). Imports of known packages are loaded automatically when you run. Packages listed in requirements.txt are installed before each run.")),
      el("div", { class: "view-section-header" }, icon("chevron-down"), "Installed"),
      this.list,
    );
    python.addEventListener("status", (e) => e.detail.status === "ready" && this.visible && this.refreshSoon());
  }
  refreshSoon() {
    clearTimeout(this.t);
    this.t = setTimeout(() => this.refresh(), 300);
  }
  async refresh() {
    if (python.status !== "ready") return;
    const list = await python.listPackages().catch(() => []);
    const user = new Set(JSON.parse(localStorage.getItem(`pycode.pip.${vfs.ws}`) || "[]").map((s) => s.toLowerCase()));
    this.list.innerHTML = "";
    for (const [name, ver] of list) {
      const row = el("div", { class: "tree-row", style: { paddingLeft: "20px" } }, icon("package", "file-icon"), el("span", { class: "label" }, name, el("span", { class: "meta" }, ver)));
      if (user.has(name.toLowerCase()))
        row.append(el("button", { class: "tb-btn", title: "Uninstall", onclick: () => this.onUninstall?.([name]) }, icon("trash")));
      this.list.append(row);
    }
  }
}

/* ====================== Settings ====================== */
export class SettingsView {
  constructor(root) {
    this.filter = el("input", { placeholder: "Search settings", autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
    this.body = el("div", { class: "view-body" });
    root.append(el("div", { class: "view-title" }, el("span", {}, "Settings")), el("div", { class: "form-block" }, this.filter), this.body);
    this.filter.addEventListener("input", () => this.render());
    settings.onChange(() => !this.editing && this.render());
    this.render();
  }
  render() {
    const q = this.filter.value.toLowerCase();
    this.body.innerHTML = "";
    for (const s of SCHEMA) {
      if (q && !`${s.key} ${s.title} ${s.desc}`.toLowerCase().includes(q)) continue;
      const [cat] = s.key.split(".");
      const catName = { editor: "Editor", workbench: "Workbench", python: "Python", files: "Files", terminal: "Terminal" }[cat] ?? cat;
      const v = settings.get(s.key);
      let control;
      const set = (val) => {
        this.editing = true;
        settings.set(s.key, val);
        this.editing = false;
      };
      if (s.type === "bool") {
        const cb = el("input", { type: "checkbox" });
        cb.checked = v;
        cb.addEventListener("change", () => set(cb.checked));
        control = el("label", { class: "check" }, cb, s.desc);
      } else if (s.type === "enum") {
        control = el("select", {}, s.options.map(([val, label]) => el("option", { value: val, selected: val === v }, label)));
        control.addEventListener("change", () => set(control.value));
      } else if (s.type === "number") {
        control = el("input", { type: "number", value: v, min: s.min, max: s.max, inputmode: "numeric" });
        control.addEventListener("change", () => {
          const n = Number(control.value);
          if (!Number.isNaN(n)) set(Math.max(s.min, Math.min(s.max, n)));
        });
      } else {
        control = el("input", { type: "text", value: v, autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
        control.addEventListener("change", () => set(control.value));
      }
      this.body.append(
        el("div", { class: "setting" },
          el("div", { class: "setting-title" }, el("span", {}, `${catName}: `), s.title, settings.isModified(s.key) ? el("span", {}, "  (Modified)") : null),
          s.type === "bool" ? null : el("div", { class: "setting-desc" }, s.desc),
          control),
      );
    }
  }
}

/* ====================== Problems ====================== */
export class ProblemsView {
  constructor(root) {
    this.root = root;
    this.runtimeErrors = [];
    monaco.editor.onDidChangeMarkers(() => this.update());
    this.update();
  }
  markers() {
    return monaco.editor
      .getModelMarkers({})
      .filter((m) => m.resource.scheme === "file" && m.severity >= monaco.MarkerSeverity.Warning);
  }
  stateFor(path, isDir) {
    const list = this.cache ?? [];
    const match = (p) => (isDir ? p.startsWith(path + "/") : p === path);
    if (list.some((m) => match(pathFor(m.resource)) && m.severity === monaco.MarkerSeverity.Error)) return "error";
    if (list.some((m) => match(pathFor(m.resource)) && m.severity === monaco.MarkerSeverity.Warning)) return "warning";
    return null;
  }
  update() {
    const list = (this.cache = this.markers());
    const errors = list.filter((m) => m.severity === monaco.MarkerSeverity.Error).length;
    const warnings = list.length - errors;
    document.getElementById("sb-problems").innerHTML = "";
    document.getElementById("sb-problems").append(icon("error"), ` ${errors} `, icon("warning"), ` ${warnings}`);
    const badge = document.getElementById("problems-count");
    badge.hidden = !list.length;
    badge.textContent = list.length;
    this.onUpdate?.();
    this.root.innerHTML = "";
    if (!list.length) return this.root.append(el("div", { class: "empty-note" }, "No problems have been detected in the workspace."));
    const byFile = new Map();
    for (const m of list) {
      const p = pathFor(m.resource);
      if (!byFile.has(p)) byFile.set(p, []);
      byFile.get(p).push(m);
    }
    for (const [p, ms] of [...byFile].sort()) {
      this.root.append(el("div", { class: "tree-row problem-file", style: { paddingLeft: "12px" } }, icon("chevron-down"), fileIcon(p), el("span", { class: "label" }, basename(p), el("span", { class: "meta" }, dirname(p))), el("span", { class: "badge" }, String(ms.length))));
      for (const m of ms.sort((a, b) => b.severity - a.severity || a.startLineNumber - b.startLineNumber)) {
        const row = el("div", { class: "tree-row problem-row" },
          icon(m.severity === monaco.MarkerSeverity.Error ? "error" : "warning"),
          el("span", { class: "label" }, m.message, el("span", { class: "meta" }, `${m.source ?? ""} [Ln ${m.startLineNumber}, Col ${m.startColumn}]`)));
        row.addEventListener("click", () => editors.open(p, { pin: true, selection: { line: m.startLineNumber, col: m.startColumn, endLine: m.endLineNumber, endCol: m.endColumn } }));
        this.root.append(row);
      }
    }
  }
}

/* ====================== Plots ====================== */
export class PlotsView {
  constructor(root) {
    this.root = root;
    this.count = 0;
    this.render();
    python.addEventListener("image", (e) => this.add(e.detail.data));
  }
  render() {
    if (!this.count) this.root.innerHTML = "";
    if (!this.count) this.root.append(el("div", { class: "empty-note" }, "Figures from matplotlib (plt.show()) appear here."));
  }
  add(b64) {
    if (!this.count) this.root.innerHTML = "";
    this.count++;
    const src = `data:image/png;base64,${b64}`;
    const save = () => {
      const name = vfs.uniqueName("", `figure_${this.count}.png`);
      const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      vfs.write(name, bin);
      notify(`Saved ${name} to the project.`);
    };
    const fig = el("div", { class: "plot" }, el("img", { src }),
      el("div", { class: "plot-actions" },
        el("button", { class: "tb-btn", title: "Save to project", onclick: save }, icon("save")),
        el("button", { class: "tb-btn", title: "Remove", onclick: () => (fig.remove(), this.count--, this.badge(), this.render()) }, icon("close"))));
    this.root.prepend(fig);
    this.badge();
    this.onNew?.();
  }
  clear() {
    this.count = 0;
    this.render();
    this.badge();
  }
  badge() {
    const b = document.getElementById("plots-count");
    b.hidden = !this.count;
    b.textContent = this.count;
  }
}
