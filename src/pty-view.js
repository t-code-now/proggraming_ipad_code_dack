// Full-screen terminal on the paired computer (a real PTY): for nvim / NvChad, git, shells.
// Keys go straight to the computer; output is drawn by xterm.js on the iPad.
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";

const FONT = "Menlo, 'SF Mono', 'Symbols Nerd Font Mono', monospace";
const THEME = {
  background: "#181818", foreground: "#cccccc", cursor: "#cccccc", selectionBackground: "#264f78",
  black: "#000000", red: "#cd3131", green: "#0dbc79", yellow: "#e5e510", blue: "#2472c8", magenta: "#bc3fbc", cyan: "#11a8cd", white: "#e5e5e5",
  brightBlack: "#666666", brightRed: "#f14c4c", brightGreen: "#23d18b", brightYellow: "#f5f543", brightBlue: "#3b8eea", brightMagenta: "#d670d6", brightCyan: "#29b8db", brightWhite: "#e5e5e5",
};
const KEYS = [
  ["Esc", "\x1b"], ["Ctrl", null], ["Tab", "\t"], ["←", "\x1b[D"], ["↓", "\x1b[B"], ["↑", "\x1b[A"], ["→", "\x1b[C"],
  [":", ":"], ["/", "/"], ["|", "|"], ["~", "~"], ["-", "-"], ["Ctrl-C", "\x03"],
];

/** Picks the fastest way to reach the computer: its home-network address when the app can use it. */
async function openSocket(cfg, lan) {
  const tryUrl = (url, ms) =>
    new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(url);
      } catch (e) {
        return reject(e);
      }
      const timer = setTimeout(() => (ws.close(), reject(new Error("timeout"))), ms);
      ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: cfg.token }));
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        clearTimeout(timer);
        if (m.type === "hello") resolve({ ws, hello: m, url });
        else if (m.type === "auth-failed") reject(new Error("wrong token"));
      };
      ws.onerror = ws.onclose = () => (clearTimeout(timer), reject(new Error("unreachable")));
    });
  // https pages (Safari version) may not open ws:// connections; the app (http://127.0.0.1) can.
  // Direct addresses (home network, Tailscale) are tried together; the first that answers wins.
  if (location.protocol === "http:" && lan?.length) {
    try {
      return await Promise.any(lan.map((url) => tryUrl(url, 2000)));
    } catch {}
  }
  return tryUrl(cfg.url, 15000);
}

export class PtyView {
  constructor(getConfig, { standalone = false, onHello = null, onSettings = null } = {}) {
    this.getConfig = getConfig; // () => { url, token, lan } of the paired computer, or null
    this.standalone = standalone; // the terminal app: no close button, a "computer" button instead
    this.onHello = onHello;
    this.onSettings = onSettings;
    this.root = document.createElement("div");
    this.root.id = "ptyview";
    this.root.hidden = true;
    this.root.innerHTML = `
      <div class="pty-bar">
        <span class="pty-title"><i class="codicon codicon-terminal"></i> <span class="pty-host">Computer terminal</span></span>
        <span class="pty-via"></span>
        <span class="pty-spacer"></span>
        <button data-act="nvim" title="Open Neovim">nvim</button>
        <button data-act="restart" title="New terminal"><i class="codicon codicon-refresh"></i></button>
        <button data-act="font-" title="Smaller text">A-</button>
        <button data-act="font+" title="Larger text">A+</button>
        ${standalone ? `<button data-act="settings" title="Computer / pairing"><i class="codicon codicon-plug"></i></button>` : `<button data-act="close" title="Close (the terminal keeps running until you reconnect)"><i class="codicon codicon-close"></i></button>`}
      </div>
      <div class="pty-term"></div>
      <div class="pty-keys"></div>`;
    document.body.append(this.root);
    this.host = this.root.querySelector(".pty-term");
    this.ctrl = false;
    const keys = this.root.querySelector(".pty-keys");
    for (const [label, seq] of KEYS) {
      const b = document.createElement("button");
      b.textContent = label;
      b.addEventListener("pointerdown", (e) => e.preventDefault()); // keep the keyboard / focus in the terminal
      b.addEventListener("click", () => {
        if (seq === null) {
          this.ctrl = !this.ctrl;
          b.classList.toggle("on", this.ctrl);
          this.ctrlBtn = b;
        } else this.send(seq);
        this.term?.focus();
      });
      keys.append(b);
    }
    this.root.querySelector(".pty-bar").addEventListener("click", (e) => {
      const act = e.target.closest("button")?.dataset.act;
      if (act === "close") this.hide();
      else if (act === "settings") this.onSettings?.();
      else if (act === "restart") this.connect();
      else if (act === "nvim") this.send("nvim\r");
      else if (act === "font+" || act === "font-") {
        const size = Math.min(28, Math.max(9, this.term.options.fontSize + (act === "font+" ? 1 : -1)));
        this.term.options.fontSize = size;
        localStorage.setItem("pycode.pty.fontSize", size);
        this.refit();
      }
    });
  }

  ensureTerm() {
    if (this.term) return;
    this.term = new Terminal({
      fontFamily: FONT,
      fontSize: Number(localStorage.getItem("pycode.pty.fontSize")) || 14,
      theme: THEME,
      cursorBlink: true,
      macOptionIsMeta: true,
      scrollback: 5000,
      allowProposedApi: true,
    });
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    this.term.loadAddon(new WebLinksAddon());
    this.term.open(this.host);
    this.term.onData((d) => {
      if (this.exited) {
        if (d === "\r") this.connect();
        return;
      }
      if (this.ctrl && d.length === 1) {
        const c = d.toUpperCase().charCodeAt(0);
        if (c >= 64 && c <= 95) d = String.fromCharCode(c - 64);
        this.ctrl = false;
        this.ctrlBtn?.classList.remove("on");
      }
      this.send(d);
    });
    this.term.onBinary((d) => this.send(d));
    new ResizeObserver(() => this.refit()).observe(this.host);
    // the icon font has to be loaded before xterm measures glyphs
    document.fonts?.load("14px 'Symbols Nerd Font Mono'").then(() => this.term.refresh(0, this.term.rows - 1)).catch(() => {});
  }

  refit() {
    if (this.root.hidden || !this.term) return;
    try {
      this.fit.fit();
    } catch {}
    if (this.ws?.readyState === WebSocket.OPEN && (this.term.cols !== this.sentCols || this.term.rows !== this.sentRows)) {
      this.sentCols = this.term.cols;
      this.sentRows = this.term.rows;
      this.ws.send(JSON.stringify({ type: "pty-resize", cols: this.term.cols, rows: this.term.rows }));
    }
  }

  send(data) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "pty-in", data }));
  }

  show() {
    const cfg = this.getConfig();
    if (!cfg) return false;
    this.root.hidden = false;
    document.body.classList.add("pty-open");
    this.ensureTerm();
    requestAnimationFrame(() => {
      this.refit();
      this.term.focus();
    });
    if (!this.ws || this.ws.readyState > WebSocket.OPEN) this.connect();
    return true;
  }

  hide() {
    this.root.hidden = true;
    document.body.classList.remove("pty-open");
  }

  async connect() {
    const cfg = this.getConfig();
    if (!cfg) return;
    this.ensureTerm();
    this.exited = false;
    try {
      this.ws?.close();
    } catch {}
    this.ws = null;
    this.term.reset();
    this.term.write("\x1b[90mConnecting to the computer…\x1b[0m\r\n");
    let conn;
    try {
      conn = await openSocket(cfg, cfg.lan);
    } catch (e) {
      this.exited = true;
      this.term.write(`\x1b[31mCould not reach the computer (${e.message}). Is pycode_server.py running?\x1b[0m\r\n\x1b[90mPress Enter to try again.\x1b[0m\r\n`);
      return;
    }
    const { ws, hello, url } = conn;
    this.ws = ws;
    const direct = url.startsWith("ws://");
    const tailscale = /^ws:\/\/100\./.test(url);
    this.root.querySelector(".pty-host").textContent = hello.host || "Computer";
    this.root.querySelector(".pty-via").textContent = tailscale ? "Tailscale · direct" : direct ? "home network · direct" : "via internet";
    this.root.querySelector(".pty-via").className = `pty-via ${direct ? "fast" : ""}`;
    this.term.reset();
    try {
      this.fit.fit();
    } catch {}
    this.sentCols = this.term.cols;
    this.sentRows = this.term.rows;
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === "pty-out") this.term.write(m.data);
      else if (m.type === "pty-exit") {
        this.exited = true;
        this.term.write(`\r\n\x1b[90m[terminal closed${m.code ? ` (code ${m.code})` : ""} — press Enter for a new one]\x1b[0m\r\n`);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.exited = true;
      this.term.write("\r\n\x1b[90m[connection lost — press Enter to reconnect]\x1b[0m\r\n");
    };
    if (hello.lan?.length) this.onHello?.(hello);
    ws.send(JSON.stringify({ type: "pty-open", cols: this.term.cols, rows: this.term.rows }));
    this.term.focus();
  }
}
