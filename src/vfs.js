// Persistent project storage on the iPad (IndexedDB). Files are kept in memory
// for instant access and written through to IndexedDB in the background.
// A "workspace" is an independent project folder.

const DB_NAME = "pycode";
const DB_VERSION = 1;

function req(r) {
  return new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

let dbPromise = null;
function db() {
  if (!dbPromise) {
    const open = indexedDB.open(DB_NAME, DB_VERSION);
    open.onupgradeneeded = () => {
      const d = open.result;
      if (!d.objectStoreNames.contains("files")) {
        const s = d.createObjectStore("files", { keyPath: "key" });
        s.createIndex("ws", "ws");
      }
      if (!d.objectStoreNames.contains("meta")) d.createObjectStore("meta");
    };
    dbPromise = req(open);
  }
  return dbPromise;
}

export const normalize = (p) =>
  p
    .split("/")
    .filter((s) => s && s !== ".")
    .reduce((acc, s) => (s === ".." ? acc.slice(0, -1) : [...acc, s]), [])
    .join("/");
export const dirname = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
export const basename = (p) => p.slice(p.lastIndexOf("/") + 1);
export const extname = (p) => {
  const b = basename(p);
  const i = b.lastIndexOf(".");
  return i > 0 ? b.slice(i + 1).toLowerCase() : "";
};

const TEXT_EXT = new Set([
  "py", "pyi", "txt", "md", "json", "csv", "tsv", "html", "htm", "css", "js", "mjs", "ts", "toml",
  "yaml", "yml", "ini", "cfg", "xml", "svg", "sh", "sql", "log", "env", "gitignore", "rst", "c", "h", "java",
]);
export function looksText(path, bytes) {
  if (TEXT_EXT.has(extname(path)) || !extname(path)) {
    if (!bytes) return true;
  }
  if (!bytes) return false;
  const n = Math.min(bytes.length, 4096);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

class VFS extends EventTarget {
  constructor() {
    super();
    this.ws = "default";
    this.nodes = new Map(); // path -> {type:'file'|'dir', content?:string, data?:Uint8Array, mtime}
    this.pending = new Map();
    this.flushTimer = null;
  }

  async init() {
    const d = await db();
    this.ws = (await req(d.transaction("meta").objectStore("meta").get("currentWorkspace"))) || "default";
    await this.load(this.ws);
  }

  async workspaces() {
    const d = await db();
    const list = (await req(d.transaction("meta").objectStore("meta").get("workspaces"))) || ["default"];
    return list.includes(this.ws) ? list : [...list, this.ws];
  }

  async setWorkspaces(list) {
    const d = await db();
    const tx = d.transaction("meta", "readwrite");
    tx.objectStore("meta").put(list, "workspaces");
    tx.objectStore("meta").put(this.ws, "currentWorkspace");
    await new Promise((r) => (tx.oncomplete = r));
  }

  async load(ws) {
    await this.flush();
    const d = await db();
    const rows = await req(d.transaction("files").objectStore("files").index("ws").getAll(ws));
    this.ws = ws;
    this.nodes.clear();
    for (const r of rows) this.nodes.set(r.path, { type: r.type, content: r.content, data: r.data, mtime: r.mtime });
    const list = await this.workspaces();
    await this.setWorkspaces(list.includes(ws) ? list : [...list, ws]);
    this.emit("reset");
  }

  async deleteWorkspace(ws) {
    const d = await db();
    const keys = await req(d.transaction("files").objectStore("files").index("ws").getAllKeys(ws));
    const tx = d.transaction("files", "readwrite");
    for (const k of keys) tx.objectStore("files").delete(k);
    await new Promise((r) => (tx.oncomplete = r));
    const list = (await this.workspaces()).filter((w) => w !== ws);
    await this.setWorkspaces(list.length ? list : ["default"]);
  }

  /** All files of any workspace, straight from IndexedDB (used for backups). */
  async readWorkspace(ws) {
    if (ws === this.ws) {
      await this.flush();
    }
    const d = await db();
    return req(d.transaction("files").objectStore("files").index("ws").getAll(ws));
  }

  /** Writes files into any workspace (used for restoring backups). */
  async writeWorkspace(ws, files) {
    if (ws === this.ws) {
      for (const f of files) this.write(f.path, f.value);
      return;
    }
    const d = await db();
    const tx = d.transaction("files", "readwrite");
    const store = tx.objectStore("files");
    const dirs = new Set();
    for (const f of files) {
      let dir = dirname(f.path);
      while (dir) {
        dirs.add(dir);
        dir = dirname(dir);
      }
      const node = typeof f.value === "string" ? { type: "file", content: f.value } : { type: "file", data: f.value };
      store.put({ key: `${ws}\u0000${f.path}`, ws, path: f.path, mtime: Date.now(), ...node });
    }
    for (const dir of dirs) store.put({ key: `${ws}\u0000${dir}`, ws, path: dir, type: "dir", mtime: Date.now() });
    await new Promise((r, j) => ((tx.oncomplete = r), (tx.onerror = () => j(tx.error))));
    const list = await this.workspaces();
    if (!list.includes(ws)) await this.setWorkspaces([...list, ws]);
  }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
    if (type !== "change") this.dispatchEvent(new CustomEvent("change", { detail: { type, ...detail } }));
  }

  persist(path) {
    this.pending.set(path, this.nodes.get(path) ?? null);
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flush(), 250);
  }

  async flush() {
    if (!this.pending.size) return;
    const batch = [...this.pending];
    this.pending.clear();
    const d = await db();
    const tx = d.transaction("files", "readwrite");
    const store = tx.objectStore("files");
    for (const [path, node] of batch) {
      const key = `${this.ws}\u0000${path}`;
      if (node) store.put({ key, ws: this.ws, path, ...node });
      else store.delete(key);
    }
    await new Promise((r, j) => ((tx.oncomplete = r), (tx.onerror = () => j(tx.error))));
  }

  exists(path) {
    return this.nodes.has(normalize(path));
  }
  stat(path) {
    return this.nodes.get(normalize(path));
  }
  isDir(path) {
    return path === "" || this.nodes.get(normalize(path))?.type === "dir";
  }

  read(path) {
    const n = this.nodes.get(normalize(path));
    if (!n || n.type !== "file") throw new Error(`File not found: ${path}`);
    return n.content ?? n.data;
  }

  ensureParents(path) {
    let dir = dirname(path);
    const created = [];
    while (dir && !this.nodes.has(dir)) {
      created.push(dir);
      dir = dirname(dir);
    }
    for (const d of created.reverse()) {
      this.nodes.set(d, { type: "dir", mtime: Date.now() });
      this.persist(d);
    }
  }

  write(path, value, { silent = false } = {}) {
    path = normalize(path);
    if (!path) throw new Error("Invalid path");
    const prev = this.nodes.get(path);
    if (prev?.type === "dir") throw new Error(`'${path}' is a folder`);
    this.ensureParents(path);
    const node =
      typeof value === "string"
        ? { type: "file", content: value, mtime: Date.now() }
        : { type: "file", data: value, mtime: Date.now() };
    this.nodes.set(path, node);
    this.persist(path);
    if (!silent) this.emit(prev ? "modify" : "create", { path });
    return path;
  }

  mkdir(path) {
    path = normalize(path);
    if (this.nodes.has(path)) throw new Error(`'${basename(path)}' already exists`);
    this.ensureParents(path);
    this.nodes.set(path, { type: "dir", mtime: Date.now() });
    this.persist(path);
    this.emit("create", { path });
    return path;
  }

  children(dir) {
    dir = normalize(dir);
    const out = [];
    for (const [p, n] of this.nodes) if (dirname(p) === dir) out.push({ path: p, name: basename(p), ...n });
    return out.sort((a, b) =>
      a.type !== b.type ? (a.type === "dir" ? -1 : 1) : a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }),
    );
  }

  files() {
    return [...this.nodes].filter(([, n]) => n.type === "file").map(([path, n]) => ({ path, ...n }));
  }

  delete(path) {
    path = normalize(path);
    const removed = [];
    for (const p of [...this.nodes.keys()]) {
      if (p === path || p.startsWith(path + "/")) {
        this.nodes.delete(p);
        this.persist(p);
        removed.push(p);
      }
    }
    if (removed.length) this.emit("delete", { path, removed });
  }

  rename(from, to) {
    from = normalize(from);
    to = normalize(to);
    if (from === to) return to;
    if (this.nodes.has(to)) throw new Error(`'${basename(to)}' already exists`);
    if (to.startsWith(from + "/")) throw new Error("Cannot move a folder into itself");
    this.ensureParents(to);
    const moves = [];
    for (const [p, n] of [...this.nodes]) {
      if (p === from || p.startsWith(from + "/")) {
        const np = to + p.slice(from.length);
        this.nodes.delete(p);
        this.nodes.set(np, n);
        this.persist(p);
        this.persist(np);
        moves.push([p, np]);
      }
    }
    this.emit("rename", { from, to, moves });
    return to;
  }

  uniqueName(dir, base) {
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    let name = base;
    for (let i = 1; this.exists(dir ? `${dir}/${name}` : name); i++) name = `${stem} copy${i > 1 ? " " + i : ""}${ext}`;
    return dir ? `${dir}/${name}` : name;
  }
}

export const vfs = new VFS();
