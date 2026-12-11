// Explorer view: file tree with inline create/rename, context menus, drag & drop, upload/download.
import { vfs, basename, dirname, normalize } from "./vfs.js";
import { el, icon, fileIcon, onContextMenu, contextMenu, notify, confirmDialog, runCommand } from "./ui.js";
import { state } from "./settings.js";

const INVALID = /[\\:*?"<>|]/;

export class Explorer {
  constructor(root, editors) {
    this.root = root;
    this.editors = editors;
    this.expanded = new Set(state.get(`expanded.${vfs.ws}`, []));
    this.selected = null;
    this.editing = null; // {mode:'new-file'|'new-folder'|'rename', dir, path}
    this.markerState = () => null;

    this.titleEl = el(
      "div",
      { class: "view-title" },
      el("span", {}, "Explorer"),
      el(
        "div",
        { class: "actions" },
        el("button", { class: "tb-btn", title: "New File…", onclick: () => this.startCreate("file") }, icon("new-file")),
        el("button", { class: "tb-btn", title: "New Folder…", onclick: () => this.startCreate("folder") }, icon("new-folder")),
        el("button", { class: "tb-btn", title: "Upload Files…", onclick: () => this.upload() }, icon("cloud-upload")),
        el("button", { class: "tb-btn", title: "Collapse Folders", onclick: () => (this.expanded.clear(), this.render()) }, icon("collapse-all")),
      ),
    );
    this.header = el("div", { class: "view-section-header" }, icon("chevron-down"), el("span", { class: "ws-name" }, vfs.ws));
    this.header.addEventListener("click", () => runCommand("workbench.switchWorkspace"));
    this.body = el("div", { class: "view-body", tabindex: "0" });
    root.append(this.titleEl, this.header, this.body);

    this.body.addEventListener("focus", () => this.body.classList.add("focused"));
    this.body.addEventListener("blur", () => this.body.classList.remove("focused"));
    this.body.addEventListener("keydown", (e) => this.onKey(e));
    onContextMenu(this.body, (e, x, y) => {
      if (e.target.closest(".tree-row")) return;
      this.selected = null;
      contextMenu(x, y, [
        { label: "New File…", run: () => this.startCreate("file", "") },
        { label: "New Folder…", run: () => this.startCreate("folder", "") },
        { label: "Upload Files…", run: () => this.upload("") },
      ]);
    });
    // drop files from the iPad Files app / other apps
    this.body.addEventListener("dragover", (e) => {
      e.preventDefault();
    });
    this.body.addEventListener("drop", (e) => this.onDrop(e, ""));

    vfs.addEventListener("change", () => this.render());
    vfs.addEventListener("reset", () => {
      this.expanded = new Set(state.get(`expanded.${vfs.ws}`, []));
      this.header.querySelector(".ws-name").textContent = vfs.ws;
    });
    editors.addEventListener("active", (e) => {
      if (e.detail.path) this.reveal(e.detail.path, false);
    });
    editors.addEventListener("reveal", (e) => this.reveal(e.detail.path, true));
    this.render();
  }

  persist() {
    state.set(`expanded.${vfs.ws}`, [...this.expanded]);
  }

  reveal(path, focus) {
    let d = dirname(path);
    while (d) {
      this.expanded.add(d);
      d = dirname(d);
    }
    this.selected = path;
    this.render();
    this.body.querySelector(".tree-row.selected")?.scrollIntoView({ block: "nearest" });
    if (focus) {
      runCommand("workbench.view.explorer");
      this.body.focus();
    }
  }

  targetDir() {
    if (!this.selected) return "";
    return vfs.isDir(this.selected) ? this.selected : dirname(this.selected);
  }

  startCreate(kind, dir = this.targetDir()) {
    if (dir) this.expanded.add(dir);
    this.editing = { mode: kind === "file" ? "new-file" : "new-folder", dir };
    runCommand("workbench.view.explorer");
    this.render();
  }
  startRename(path) {
    this.editing = { mode: "rename", path, dir: dirname(path) };
    this.render();
  }

  commitEdit(value) {
    const ed = this.editing;
    this.editing = null;
    value = value.trim();
    if (!ed || !value) return this.render();
    if (INVALID.test(value)) {
      notify(`The name ${value} is not valid as a file or folder name.`, { type: "error" });
      return this.render();
    }
    try {
      if (ed.mode === "rename") {
        const to = normalize(ed.dir ? `${ed.dir}/${value}` : value);
        if (to !== ed.path) {
          vfs.rename(ed.path, to);
          this.selected = to;
        }
      } else {
        const path = normalize(ed.dir ? `${ed.dir}/${value}` : value);
        if (vfs.exists(path)) throw new Error(`A file or folder ${value} already exists at this location.`);
        if (ed.mode === "new-folder") {
          vfs.mkdir(path);
          this.expanded.add(path);
        } else {
          vfs.write(path, "");
          this.editors.open(path, { pin: true });
        }
        this.selected = path;
      }
    } catch (e) {
      notify(e.message, { type: "error" });
    }
    this.persist();
    this.render();
  }

  async remove(path) {
    const isDir = vfs.isDir(path);
    const ok = await confirmDialog(`Delete '${basename(path)}'${isDir ? " and its contents" : ""}? This cannot be undone.`, "Delete");
    if (ok) vfs.delete(path);
  }

  duplicate(path) {
    const to = vfs.uniqueName(dirname(path), basename(path));
    const v = vfs.read(path);
    vfs.write(to, typeof v === "string" ? v : new Uint8Array(v));
    this.selected = to;
  }

  download(path) {
    const v = vfs.read(path);
    const blob = new Blob([v], { type: "application/octet-stream" });
    const a = el("a", { href: URL.createObjectURL(blob), download: basename(path) });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  upload(dir = this.targetDir()) {
    const input = el("input", { type: "file", multiple: true });
    input.addEventListener("change", async () => {
      for (const f of input.files) {
        const buf = new Uint8Array(await f.arrayBuffer());
        const path = normalize(dir ? `${dir}/${f.name}` : f.name);
        vfs.write(path, buf);
      }
      if (input.files.length === 1) this.editors.open(normalize(dir ? `${dir}/${input.files[0].name}` : input.files[0].name), { pin: true });
    });
    input.click();
  }

  async onDrop(e, dir) {
    e.preventDefault();
    e.stopPropagation();
    const moved = e.dataTransfer.getData("text/x-pycode-path");
    if (moved) {
      const to = normalize(dir ? `${dir}/${basename(moved)}` : basename(moved));
      if (to !== moved) {
        try {
          vfs.rename(moved, to);
        } catch (err) {
          notify(err.message, { type: "error" });
        }
      }
      return;
    }
    for (const f of e.dataTransfer.files) {
      vfs.write(normalize(dir ? `${dir}/${f.name}` : f.name), new Uint8Array(await f.arrayBuffer()));
    }
  }

  onKey(e) {
    const rows = [...this.body.querySelectorAll(".tree-row[data-path]")];
    const idx = rows.findIndex((r) => r.dataset.path === this.selected);
    const sel = (i) => {
      const r = rows[Math.max(0, Math.min(rows.length - 1, i))];
      if (r) this.reveal(r.dataset.path, false);
    };
    if (e.key === "ArrowDown") (e.preventDefault(), sel(idx + 1));
    else if (e.key === "ArrowUp") (e.preventDefault(), sel(idx - 1));
    else if (e.key === "ArrowRight" && this.selected && vfs.isDir(this.selected)) (this.expanded.add(this.selected), this.render());
    else if (e.key === "ArrowLeft" && this.selected) {
      if (this.expanded.has(this.selected)) this.expanded.delete(this.selected);
      else if (dirname(this.selected)) this.selected = dirname(this.selected);
      this.render();
    } else if (e.key === "Enter" && this.selected) (e.preventDefault(), this.startRename(this.selected));
    else if ((e.key === "Backspace" && e.metaKey) || e.key === "Delete") this.selected && this.remove(this.selected);
    else if (e.key === " " && this.selected && !vfs.isDir(this.selected)) (e.preventDefault(), this.editors.open(this.selected, { preview: true, focus: false }));
  }

  render() {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.renderNow();
    });
  }

  renderNow() {
    const scroll = this.body.scrollTop;
    this.body.innerHTML = "";
    const frag = document.createDocumentFragment();
    const draw = (dir, depth) => {
      const kids = vfs.children(dir);
      const ed = this.editing;
      if (ed && ed.mode !== "rename" && ed.dir === dir) {
        frag.append(this.inputRow(depth, ed.mode === "new-folder", ""));
      }
      for (const k of kids) {
        if (ed?.mode === "rename" && ed.path === k.path) {
          frag.append(this.inputRow(depth, k.type === "dir", k.name));
        } else frag.append(this.row(k, depth));
        if (k.type === "dir" && this.expanded.has(k.path)) draw(k.path, depth + 1);
      }
    };
    draw("", 0);
    if (!vfs.nodes.size && !this.editing) {
      frag.append(
        el(
          "div",
          { class: "empty-note" },
          "You have not yet created any files.",
          el("div", { style: { marginTop: "10px" } }, el("button", { class: "btn", onclick: () => this.startCreate("file", "") }, "New File")),
        ),
      );
    }
    this.body.append(frag);
    this.body.scrollTop = scroll;
    const input = this.body.querySelector("input");
    if (input) {
      input.focus();
      const dot = input.value.lastIndexOf(".");
      input.setSelectionRange(0, dot > 0 && this.editing?.mode === "rename" ? dot : input.value.length);
    }
  }

  guides(row, depth) {
    for (let i = 0; i < depth; i++) row.append(el("span", { class: "indent-guide", style: { left: `${18 + i * 12}px` } }));
  }

  row(node, depth) {
    const isDir = node.type === "dir";
    const open = this.expanded.has(node.path);
    const markers = this.markerState(node.path, isDir);
    const row = el(
      "div",
      {
        class: `tree-row${this.selected === node.path ? " selected" : ""}${markers ? " has-" + markers : ""}`,
        style: { paddingLeft: `${8 + depth * 12}px` },
        "data-path": node.path,
        draggable: "true",
        title: node.path,
      },
      el("span", { class: "twistie" }, isDir ? icon(open ? "chevron-down" : "chevron-right") : null),
      fileIcon(node.path, isDir, open),
      el("span", { class: "label" }, node.name),
    );
    this.guides(row, depth);
    row.addEventListener("click", () => {
      this.selected = node.path;
      if (isDir) {
        if (open) this.expanded.delete(node.path);
        else this.expanded.add(node.path);
        this.persist();
        this.render();
      } else {
        this.editors.open(node.path, { preview: true });
        this.render();
      }
    });
    row.addEventListener("dblclick", () => !isDir && this.editors.open(node.path, { pin: true }));
    row.addEventListener("dragstart", (e) => e.dataTransfer.setData("text/x-pycode-path", node.path));
    if (isDir) {
      row.addEventListener("dragover", (e) => (e.preventDefault(), row.classList.add("dragover")));
      row.addEventListener("dragleave", () => row.classList.remove("dragover"));
      row.addEventListener("drop", (e) => (row.classList.remove("dragover"), this.onDrop(e, node.path)));
    }
    onContextMenu(row, (e, x, y) => {
      this.selected = node.path;
      this.render();
      const py = node.path.endsWith(".py");
      contextMenu(x, y, [
        isDir ? { label: "New File…", run: () => this.startCreate("file", node.path) } : null,
        isDir ? { label: "New Folder…", run: () => this.startCreate("folder", node.path) } : null,
        isDir ? { label: "Upload Files…", run: () => this.upload(node.path) } : null,
        py ? { label: "Run Python File in Terminal", run: () => runCommand("python.runFile", node.path) } : null,
        !isDir ? { label: "Open to the Side", run: () => this.editors.open(node.path, { pin: true }) } : null,
        "-",
        { label: "Rename…", key: "Enter", run: () => this.startRename(node.path) },
        !isDir ? { label: "Duplicate", run: () => this.duplicate(node.path) } : null,
        !isDir ? { label: "Share…", run: () => runCommand("workbench.action.share", node.path) } : null,
        !isDir ? { label: "Download", run: () => this.download(node.path) } : null,
        { label: "Copy Path", run: () => navigator.clipboard?.writeText(node.path) },
        "-",
        { label: "Delete", danger: true, run: () => this.remove(node.path) },
      ]);
    });
    return row;
  }

  inputRow(depth, isDir, value) {
    const input = el("input", { value, autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      if (commit) this.commitEdit(input.value);
      else {
        this.editing = null;
        this.render();
      }
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(true);
      if (e.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(!!input.value.trim()));
    const row = el(
      "div",
      { class: "tree-row selected", style: { paddingLeft: `${8 + depth * 12}px` } },
      el("span", { class: "twistie" }, isDir ? icon("chevron-right") : null),
      fileIcon(value || (isDir ? "" : "x.py"), isDir),
      input,
    );
    this.guides(row, depth);
    return row;
  }
}
