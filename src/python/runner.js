// Chooses where Python runs: on the iPad (Pyodide) or on a computer (PyCode server).
// Exposes one interface + event stream to the terminal and the rest of the UI.
import { LocalRuntime } from "./runtime.js";
import { RemoteRuntime } from "./remote.js";
import { isNativeApp, NATIVE_TOKEN, NATIVE_URL } from "../native.js";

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
    return this.target === "remote" ? this.remote : this.local;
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
  run(...a) {
    return this.active.run(...a);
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
