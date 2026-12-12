// Main-thread side of the Python runtime: owns the execution worker, stdin and interrupt.
import PyWorker from "./py.worker.js?worker";
import { vfs, looksText } from "../vfs.js";
import { nativeLog } from "../native.js";

export class LocalRuntime extends EventTarget {
  constructor() {
    super();
    this.status = "off"; // off | loading | ready | running | error
    this.version = "";
    this.isolated = typeof SharedArrayBuffer !== "undefined" && self.crossOriginIsolated;
    this.waitingInput = false;
  }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
  setStatus(s) {
    this.status = s;
    this.emit("status", { status: s });
  }

  start() {
    this.worker?.terminate();
    const pending = this._done;
    this.busy = false;
    this._done = null;
    pending?.({ code: 1, more: false });
    this.setStatus("loading");
    this.worker = new PyWorker({ name: "python" });
    this.ready = new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
    });
    this.ready.catch(() => {});  // failures are reported through "err"/"status"
    this.worker.onmessage = (e) => this.onMessage(e.data);
    this.worker.onerror = (e) => {
      e.preventDefault?.();
      const where = e.filename ? ` (${e.filename.split("/").pop()}:${e.lineno})` : "";
      const why = e.message || "the worker could not start or ran out of memory";
      nativeLog("pyodide worker error:", why + where);
      this.setStatus("error");
      this._readyReject?.(new Error(why));
      this.emit("err", { text: `\n[Python worker crashed: ${why}${where}]\n` });
      // a run in progress ends with the crash (otherwise Python stays "busy" for good)
      const done = this._done;
      this.busy = false;
      this._done = null;
      this.waitingInput = false;
      done?.({ code: 1, more: false });
    };
    this.worker.onmessageerror = (e) => nativeLog("pyodide worker messageerror", String(e.data));
    const msg = { type: "init" };
    if (this.isolated) {
      this.ctrlBuf = new SharedArrayBuffer(8);
      this.stdinBuf = new SharedArrayBuffer(1 << 16);
      this.intBuf = new SharedArrayBuffer(1);
      this.ctrl = new Int32Array(this.ctrlBuf);
      this.intr = new Uint8Array(this.intBuf);
      Object.assign(msg, { ctrl: this.ctrlBuf, stdin: this.stdinBuf, interrupt: this.intBuf });
    }
    this.worker.postMessage(msg);
    this.installed = false;
    return this.ready;
  }

  onMessage(m) {
    switch (m.type) {
      case "ready":
        this.version = m.version;
        this.setStatus("ready");
        this._readyResolve();
        break;
      case "fatal":
        nativeLog("pyodide fatal:", m.text);
        this.setStatus("error");
        this._readyReject(new Error(m.text));
        this.emit("err", { text: `Failed to start Python: ${m.text}\n` });
        break;
      case "out":
      case "err":
      case "info":
      case "image":
      case "error":
        this.emit(m.type, m);
        break;
      case "stdin":
        this.waitingInput = true;
        this.emit("stdin");
        break;
      case "files":
        this.applyFiles(m);
        break;
      case "exit":
        this.waitingInput = false;
        this.setStatus("ready");
        this._done?.({ code: m.code, ms: m.ms });
        break;
      case "repl-done":
        this.waitingInput = false;
        this.setStatus("ready");
        this._done?.({ more: m.more });
        break;
      case "installed": {
        const key = `pycode.pip.${vfs.ws}`;
        const list = new Set(JSON.parse(localStorage.getItem(key) || "[]"));
        list.add(m.name);
        localStorage.setItem(key, JSON.stringify([...list]));
        break;
      }
      case "pip-done":
        this._done?.({});
        break;
      case "packages":
        this._done?.(m.list);
        break;
    }
  }

  applyFiles(m) {
    applyFiles(m, this.runStarted);
  }

  projectFiles() {
    return vfs.files().map((f) => (f.data ? { path: f.path, data: f.data } : { path: f.path, content: f.content }));
  }

  async request(msg, status = "running") {
    if (this.status === "off" || this.status === "error") this.start();
    await this.ready;
    if (this.busy) throw new Error("Python is busy");
    this.busy = true;
    this.setStatus(status);
    this.runStarted = Date.now();
    try {
      return await new Promise((resolve) => {
        this._done = resolve;
        this.worker.postMessage(msg);
      });
    } finally {
      this.busy = false;
      this._done = null;
      if (this.status === "running") this.setStatus("ready");
    }
  }

  async ensureRequirements(files) {
    const req = vfs.exists("requirements.txt") ? vfs.read("requirements.txt") : "";
    const extra = JSON.parse(localStorage.getItem(`pycode.pip.${vfs.ws}`) || "[]");
    const pkgs = [
      ...new Set([
        ...String(req)
          .split("\n")
          .map((l) => l.replace(/#.*/, "").trim())
          .filter((l) => l && !l.startsWith("-")),
        ...extra,
      ]),
    ];
    const key = pkgs.join("|");
    if (!pkgs.length || this.installed === key) return;
    this.installed = key;
    await this.request({ type: "pip", packages: pkgs, quiet: true });
  }

  async run(path, args = []) {
    if (this.status === "off" || this.status === "error") this.start();
    await this.ready;
    await this.ensureRequirements();
    return this.request({ type: "run", path, args, files: this.projectFiles() });
  }
  replLine(line) {
    return this.request({ type: "repl", line, files: this.projectFiles() });
  }
  pip(packages, uninstall = false, upgrade = false) {
    if (uninstall) {
      const key = `pycode.pip.${vfs.ws}`;
      const list = new Set(JSON.parse(localStorage.getItem(key) || "[]"));
      for (const p of packages) list.delete(p);
      localStorage.setItem(key, JSON.stringify([...list]));
    }
    this.installed = false;
    return this.request({ type: "pip", packages, uninstall, upgrade }, "running");
  }
  showPackage(name) {
    return this.request({ type: "show", name }, "ready");
  }
  async listPackages() {
    return this.request({ type: "packages" }, "ready");
  }

  sendInput(text) {
    if (!this.waitingInput) return false;
    this.waitingInput = false;
    const bytes = new TextEncoder().encode(text).slice(0, this.stdinBuf.byteLength);
    new Uint8Array(this.stdinBuf).set(bytes);
    Atomics.store(this.ctrl, 1, bytes.length);
    Atomics.store(this.ctrl, 0, 1);
    Atomics.notify(this.ctrl, 0);
    return true;
  }

  /** Ctrl+C. Sends KeyboardInterrupt; if Python does not respond, restarts the worker. */
  interrupt() {
    if (this.status !== "running") return;
    if (this.isolated) {
      this.intr[0] = 2;
      if (this.waitingInput) {
        this.waitingInput = false;
        Atomics.store(this.ctrl, 0, 2);
        Atomics.notify(this.ctrl, 0);
      }
      clearTimeout(this.killTimer);
      this.killTimer = setTimeout(() => {
        if (this.status === "running") this.hardStop();
      }, 2000);
    } else this.hardStop();
  }
  hardStop() {
    const done = this._done;
    this._done = null;
    this.emit("err", { text: "\n[Execution stopped — Python was restarted]\n" });
    this.busy = false;
    this.start();
    done?.({ code: 130, more: false });
  }
  runRepl() {
    throw new Error("not used for the local runtime");
  }
  sendEOF() {}
  restart() {
    this.busy = false;
    const done = this._done;
    this._done = null;
    this.start();
    done?.({ code: 130, more: false });
  }
}

/** Reflect files the program created / changed / deleted back into the project. */
export function applyFiles({ listing, changed }, runStarted) {
  const present = new Set(listing);
  for (const { path, data } of changed) {
    const cur = vfs.exists(path) ? vfs.read(path) : null;
    const text = looksText(path, data) ? new TextDecoder().decode(data) : null;
    if (text !== null) {
      if (cur !== text) vfs.write(path, text);
    } else if (!(cur instanceof Uint8Array && cur.length === data.length && cur.every((b, i) => b === data[i]))) {
      vfs.write(path, data);
    }
  }
  if (listing) for (const f of vfs.files()) if (!present.has(f.path) && f.mtime < runStarted) vfs.delete(f.path);
}

