// Runs code on a computer through the PyCode server (server/pycode_server.py) over a WebSocket.
// Only program input/output travels over the network: editing always stays local and instant.
import { vfs } from "../vfs.js";
import { applyFiles } from "./runtime.js";

const KEY = "pycode.remote";

function hash(value) {
  // FNV-1a over chars/bytes + length: enough to know whether a file changed since the last upload
  let h = 0x811c9dc5;
  const n = value.length;
  if (typeof value === "string") for (let i = 0; i < n; i++) h = Math.imul(h ^ value.charCodeAt(i), 16777619);
  else for (let i = 0; i < n; i++) h = Math.imul(h ^ value[i], 16777619);
  return `${n}:${(h >>> 0).toString(36)}`;
}
const b64encode = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const b64decode = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Accepts "wss://host", "https://host", "host:port" … and returns a ws(s) URL. */
const decode = (v) => {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};

// Accepts a bare address, a wss:// URL or the whole pairing link (…#remote=wss://…&token=…),
// even with spaces/newlines that messaging apps add when a long link wraps.
export function normalizeServerUrl(url) {
  url = String(url).replace(/\s+/g, "");
  const m = url.match(/[#&?]remote=([^&#]+)/);
  if (m) url = decode(m[1]);
  if (!/^[a-z]+:\/\//i.test(url)) url = (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(url) ? "ws://" : "wss://") + url;
  url = url.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  let u;
  try {
    u = new URL(url);
  } catch {
    u = null;
  }
  if (!u || !/^wss?:$/.test(u.protocol) || !/[.:]|^localhost$/.test(u.host)) {
    throw new Error("that is not a server address. Paste the link the PyCode server printed (it contains wss://…trycloudflare.com)");
  }
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

export function tokenFromLink(text) {
  const m = String(text).replace(/\s+/g, "").match(/[#&?]token=([^&#]+)/);
  return m ? decode(m[1]) : null;
}

export class RemoteRuntime extends EventTarget {
  constructor() {
    super();
    this.status = "off"; // off | connecting | ready | running | error
    this.version = "";
    this.host = "";
    this.waitingInput = false;
    this.sent = new Map(); // path -> hash already on the server
    this.pending = new Map();
    this.seq = 0;
    try {
      this.config = JSON.parse(localStorage.getItem(KEY) || "null");
      if (this.config) {
        // repair a bad saved address, or a pairing link pasted into the token box
        this.config.token = tokenFromLink(this.config.token) ?? tokenFromLink(this.config.url) ?? this.config.token;
        this.config.url = normalizeServerUrl(this.config.url);
      }
    } catch {
      this.config = null;
    }
    this.ready = Promise.resolve();
  }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
  setStatus(s) {
    this.status = s;
    this.emit("status", { status: s });
  }
  connectionInfo() {
    return { connected: this.status === "ready" || this.status === "running", status: this.status, host: this.host, version: this.version, platform: this.platform, url: this.config?.url, error: this.lastError };
  }

  /** Home-network addresses a computer reported (pycode_server.py --lan), for direct connections. */
  lanFor(cfg) {
    try {
      return JSON.parse(localStorage.getItem("pycode.lan") || "{}")[cfg?.url] ?? [];
    } catch {
      return [];
    }
  }

  configure(url, token) {
    this.config = { url: normalizeServerUrl(url), token: tokenFromLink(url) ?? tokenFromLink(token) ?? String(token).replace(/\s+/g, "") };
    localStorage.setItem(KEY, JSON.stringify(this.config));
    this.disconnect();
    return this.connect();
  }
  forget() {
    this.disconnect();
    this.config = null;
    localStorage.removeItem(KEY);
    this.emit("connection", this.connectionInfo());
  }

  disconnect() {
    clearTimeout(this.retryTimer);
    this.manualClose = true;
    try {
      this.ws?.close();
    } catch {}
    this.ws = null;
    for (const [, p] of this.pending) p.resolve({ code: 1, disconnected: true });
    this.pending.clear();
    this.waitingInput = false;
    this.lastError = null;
    this.retries = 0;
    this.setStatus("off");
  }

  connect() {
    if (!this.config) return Promise.reject(new Error("No computer configured"));
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return this.ready;
    clearTimeout(this.retryTimer);
    this.manualClose = false;
    this.setStatus("connecting");
    this.emit("connection", this.connectionInfo());
    this.ready = new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(this.config.url);
      } catch (e) {
        this.lastError = e.message;
        this.setStatus("error");
        return reject(e);
      }
      this.ws = ws;
      const timer = setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) ws.close();
      }, 12000);
      // Events of a socket that was replaced (switching between native Python and a
      // computer) arrive late and must not touch the new connection.
      const stale = () => this.ws !== ws;
      ws.onopen = () => {
        if (stale()) return ws.close();
        ws.send(JSON.stringify({ type: "auth", token: this.config.token }));
      };
      ws.onmessage = (e) => {
        if (stale()) return;
        const m = JSON.parse(e.data);
        if (m.type === "hello") {
          clearTimeout(timer);
          this.version = m.version;
          this.host = m.host;
          this.platform = m.platform;
          if (Array.isArray(m.lan)) {
            const lan = JSON.parse(localStorage.getItem("pycode.lan") || "{}");
            lan[this.config.url] = m.lan;
            localStorage.setItem("pycode.lan", JSON.stringify(lan));
          }
          this.lastError = null;
          this.retries = 0;
          this.sent.clear();
          this.setStatus("ready");
          this.emit("connection", this.connectionInfo());
          resolve();
        } else if (m.type === "auth-failed") {
          this.lastError = "Wrong token";
          this.manualClose = true;
          reject(new Error("The computer refused the connection: wrong token."));
        } else this.onMessage(m);
      };
      ws.onclose = () => {
        clearTimeout(timer);
        if (stale()) return reject(new Error("Connection replaced"));
        const wasRunning = this.status === "running";
        if (this.ws === ws) this.ws = null;
        if (this.status !== "off") this.setStatus("error");
        this.lastError ??= "Could not reach the computer";
        reject(new Error(this.lastError));
        for (const [, p] of this.pending) p.resolve({ code: 1, disconnected: true });
        this.pending.clear();
        if (wasRunning) this.emit("err", { text: "\n[Connection to the computer was lost]\n" });
        this.waitingInput = false;
        this.emit("connection", this.connectionInfo());
        if (!this.manualClose) {
          // reconnect with backoff (computer asleep, Wi-Fi change…)
          this.retries = (this.retries ?? 0) + 1;
          this.retryTimer = setTimeout(() => this.connect().catch(() => {}), Math.min(30000, 1000 * 2 ** Math.min(this.retries, 5)));
        }
      };
      ws.onerror = () => {
        if (stale()) return;
        this.lastError = "Could not reach the computer";
      };
    });
    this.ready.catch(() => {});
    return this.ready;
  }

  send(msg) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error("Not connected to the computer");
    this.ws.send(JSON.stringify(msg));
  }

  onMessage(m) {
    switch (m.type) {
      case "out":
      case "err":
      case "info":
        this.emit(m.type, { text: m.text });
        break;
      case "image":
        this.emit("image", { data: m.data });
        break;
      case "error":
        this.emit("error", m);
        break;
      case "files":
        applyFiles({ listing: m.listing, changed: m.changed.map((c) => ({ path: c.path, data: b64decode(c.data) })) }, this.runStarted);
        for (const c of m.changed) {
          const v = vfs.exists(c.path) ? vfs.read(c.path) : null;
          if (v != null) this.sent.set(c.path, hash(v));
        }
        break;
      case "done": {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        p?.resolve(m);
        break;
      }
    }
  }

  request(msg, status = "running") {
    return (async () => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        await this.connect().catch(() => {
          throw new Error(`Not connected to the computer (${this.lastError ?? "offline"}). Start the PyCode server on the computer, or switch to "Run on this iPad".`);
        });
      }
      const id = ++this.seq;
      const result = new Promise((resolve) => this.pending.set(id, { resolve }));
      this.send({ ...msg, id });
      if (status === "running") this.setStatus("running");
      try {
        return await result;
      } finally {
        this.waitingInput = false;
        if (this.status === "running") this.setStatus("ready");
      }
    })();
  }

  /** Uploads only files that changed since the last upload (by hash). */
  fileDelta() {
    const files = [];
    const listing = [];
    for (const f of vfs.files()) {
      listing.push(f.path);
      const v = f.data ?? f.content;
      const h = hash(v);
      if (this.sent.get(f.path) === h) continue;
      this.sent.set(f.path, h);
      files.push(typeof v === "string" ? { path: f.path, content: v } : { path: f.path, data: b64encode(v) });
    }
    return { files, listing, workspace: vfs.ws };
  }

  async run(path, args = []) {
    this.runStarted = Date.now();
    this.waitingInput = true; // a real process: typing is forwarded at any time
    const res = await this.request({ type: "run", path, args, ...this.fileDelta(), autoInstall: localStorage.getItem("pycode.remote.autoInstall") !== "0" });
    return { code: res.code ?? 1, ms: res.ms };
  }
  async runRepl() {
    this.runStarted = Date.now();
    this.waitingInput = true;
    const res = await this.request({ type: "repl", ...this.fileDelta() });
    return { code: res.code ?? 0 };
  }
  replLine() {
    throw new Error("Remote REPL runs as a process");
  }
  async pip(packages, uninstall = false, upgrade = false) {
    this.waitingInput = false;
    const args = uninstall ? ["uninstall", "-y", ...packages] : ["install", ...(upgrade ? ["--upgrade"] : []), ...packages];
    await this.request({ type: "pip", args });
    return {};
  }
  async listPackages() {
    const r = await this.request({ type: "packages" }, "ready");
    return r.list ?? [];
  }
  async showPackage(name) {
    const r = await this.request({ type: "show", name }, "ready");
    return r.text || null;
  }
  sendInput(text) {
    if (this.status !== "running") return false;
    this.send({ type: "stdin", text: text + "\n" });
    return true;
  }
  sendEOF() {
    if (this.status === "running") this.send({ type: "eof" });
  }
  interrupt() {
    if (this.status === "running") this.send({ type: "interrupt" });
  }
  restart() {
    try {
      this.send({ type: "kill" });
    } catch {}
  }
}
