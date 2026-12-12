// Chooses where Python runs: on the iPad (Pyodide) or on a computer (PyCode server).
// Exposes one interface + event stream to the terminal and the rest of the UI.
import { LocalRuntime } from "./runtime.js";
import { RemoteRuntime } from "./remote.js";
import { isNativeApp, NATIVE_TOKEN, NATIVE_URL } from "../native.js";
import { vfs } from "../vfs.js";
import { PYODIDE_BASE } from "./pyodide-loader.js";

// iOS can't load compiled extension modules that weren't built for it, so in the app a file
// that imports one of Pyodide's compiled packages (numpy, pandas, matplotlib…) runs in Pyodide.
let compiledModules = null;
async function pyodideCompiledModules() {
  if (!compiledModules) {
    compiledModules = fetch(`${PYODIDE_BASE}pyodide-lock.json`)
      .then((r) => r.json())
      .then((lock) => {
        const set = new Set();
        for (const pkg of Object.values(lock.packages))
          if (!/none-any\.whl$/.test(pkg.file_name)) for (const m of pkg.imports ?? []) set.add(m);
        return set;
      })
      .catch(() => new Set(["numpy", "pandas", "matplotlib", "scipy", "sklearn", "PIL"]));
  }
  return compiledModules;
}

function importsOf(code) {
  const names = new Set();
  for (const m of code.matchAll(/^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import|import[ \t]+([\w., \t]+))/gm)) {
    for (const part of (m[1] ?? m[2]).split(",")) {
      const name = part.trim().split(/\s+/)[0];
      if (name && !name.startsWith(".")) names.add(name);
    }
  }
  return names;
}

/** Compiled Pyodide packages imported by the entry file or the project modules it imports. */
async function compiledImportsOf(entry) {
  const compiled = await pyodideCompiledModules();
  const found = new Set();
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const path = queue.pop();
    if (seen.has(path) || !vfs.exists(path)) continue;
    seen.add(path);
    const code = vfs.read(path);
    if (typeof code !== "string") continue;
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
    for (const name of importsOf(code)) {
      const parts = name.split(".");
      const local = [`${parts.join("/")}.py`, `${parts.join("/")}/__init__.py`, `${dir}${parts.join("/")}.py`, `${dir}${parts[0]}.py`, `${parts[0]}.py`];
      const hit = local.find((p) => vfs.exists(p));
      if (hit) queue.push(hit);
      else if (compiled.has(parts[0])) found.add(parts[0]);
    }
  }
  return [...found];
}

const EVENTS = ["out", "err", "info", "image", "error", "stdin"];

class Runner extends EventTarget {
  constructor() {
    super();
    this.local = new LocalRuntime();
    this.remote = new RemoteRuntime();
    if (isNativeApp) {
      // inside the iPad app: "remote" is the app's own native Python; default to it
      this.remote.config = { url: NATIVE_URL, token: NATIVE_TOKEN };
      this.target = localStorage.getItem("pycode.target") === "local" ? "local" : "remote";
    } else this.target = localStorage.getItem("pycode.target") === "remote" && this.remote.config ? "remote" : "local";
    for (const rt of [this.local, this.remote]) {
      for (const type of EVENTS)
        rt.addEventListener(type, (e) => {
          if (rt === this.active) this.dispatchEvent(new CustomEvent(type, { detail: e.detail }));
        });
      rt.addEventListener("status", (e) => {
        if (rt === this.active) this.dispatchEvent(new CustomEvent("status", { detail: e.detail }));
      });
    }
    this.remote.addEventListener("connection", (e) => this.dispatchEvent(new CustomEvent("connection", { detail: e.detail })));
  }
  get active() {
    return this.override ?? (this.target === "remote" ? this.remote : this.local);
  }
  get isRemote() {
    return this.target === "remote";
  }
  get status() {
    return this.active.status;
  }
  get version() {
    return this.active.version;
  }
  get ready() {
    return this.active.ready;
  }
  get waitingInput() {
    return this.active.waitingInput;
  }
  get worker() {
    return this.local.worker;
  }

  setTarget(target) {
    if (target === this.target) return;
    if (this.active.status === "running") this.active.restart();
    this.target = target;
    localStorage.setItem("pycode.target", target);
    if (target === "remote") this.remote.connect();
    else if (this.local.status === "off") this.local.start();
    this.dispatchEvent(new CustomEvent("target", { detail: { target } }));
    this.dispatchEvent(new CustomEvent("status", { detail: { status: this.status } }));
  }

  start() {
    if (!isNativeApp || this.target === "local") this.local.start();
    if (this.remote.config) this.remote.connect();
  }
  async run(path, ...rest) {
    if (isNativeApp && this.isRemote && !this.override) {
      const need = await compiledImportsOf(path).catch(() => []);
      if (need.length) {
        this.override = this.local;
        this.dispatchEvent(new CustomEvent("info", { detail: { text: `${need.join(", ")} need${need.length > 1 ? "" : "s"} compiled code that iOS can't load natively, so this file runs in Pyodide.` } }));
        this.dispatchEvent(new CustomEvent("status", { detail: { status: this.local.status } }));
        try {
          return await this.local.run(path, ...rest);
        } finally {
          this.override = null;
          this.dispatchEvent(new CustomEvent("status", { detail: { status: this.status } }));
        }
      }
    }
    return this.active.run(path, ...rest);
  }
  replLine(...a) {
    return this.active.replLine(...a);
  }
  runRepl() {
    return this.remote.runRepl();
  }
  pip(...a) {
    return this.active.pip(...a);
  }
  showPackage(...a) {
    return this.active.showPackage(...a);
  }
  listPackages() {
    return this.active.listPackages();
  }
  sendInput(t) {
    return this.active.sendInput(t);
  }
  sendEOF() {
    return this.active.sendEOF();
  }
  interrupt() {
    return this.active.interrupt();
  }
  restart() {
    return this.active.restart();
  }
}

export const python = new Runner();
