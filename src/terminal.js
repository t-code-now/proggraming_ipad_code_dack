// Integrated terminal (xterm.js, the same terminal VS Code uses) with a small shell:
// python, pip, ls, cat, cd-less project commands, history, Tab completion and an interactive REPL.
import { isNativeApp } from "./native.js";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { vfs, normalize, basename } from "./vfs.js";
import { settings } from "./settings.js";
import { python } from "./python/runner.js";

const C = {
  reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m", red: "\x1b[31m", green: "\x1b[32m",
  yellow: "\x1b[33m", blue: "\x1b[34m", magenta: "\x1b[35m", cyan: "\x1b[36m", gray: "\x1b[90m",
};
const DARK = {
  background: "#181818", foreground: "#cccccc", cursor: "#cccccc", selectionBackground: "#264f78",
  black: "#000000", red: "#cd3131", green: "#0dbc79", yellow: "#e5e510", blue: "#2472c8", magenta: "#bc3fbc",
  cyan: "#11a8cd", white: "#e5e5e5", brightBlack: "#666666", brightRed: "#f14c4c", brightGreen: "#23d18b",
  brightYellow: "#f5f543", brightBlue: "#3b8eea", brightMagenta: "#d670d6", brightCyan: "#29b8db", brightWhite: "#e5e5e5",
};
const LIGHT = {
  background: "#f8f8f8", foreground: "#3b3b3b", cursor: "#3b3b3b", selectionBackground: "#add6ff",
  black: "#000000", red: "#cd3131", green: "#00bc00", yellow: "#949800", blue: "#0451a5", magenta: "#bc05bc",
  cyan: "#0598bc", white: "#555555", brightBlack: "#666666", brightRed: "#cd3131", brightGreen: "#14ce14",
  brightYellow: "#b5ba00", brightBlue: "#0451a5", brightMagenta: "#bc05bc", brightCyan: "#0598bc", brightWhite: "#a5a5a5",
};

export class TerminalView {
  constructor(host) {
    this.host = host;
    this.mode = "shell"; // shell | program | repl | busy
    this.line = "";
    this.cursor = 0;
    this.history = JSON.parse(localStorage.getItem("pycode.termHistory") || "[]");
    this.hIndex = this.history.length;
    this.replHistory = [];
    this.prompt = "";

    this.term = new Terminal({
      fontFamily: "Menlo, 'SF Mono', monospace",
      fontSize: settings.get("terminal.integrated.fontSize"),
      lineHeight: 1.15,
      cursorBlink: true,
      cursorStyle: "bar",
      scrollback: 5000,
      convertEol: true,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: settings.get("workbench.colorTheme") === "light" ? LIGHT : DARK,
    });
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    this.term.loadAddon(new WebLinksAddon());
    this.term.open(host);
    new ResizeObserver(() => this.refit()).observe(host);
    settings.onChange((k) => {
      if (k === "terminal.integrated.fontSize") {
        this.term.options.fontSize = settings.get(k);
        this.refit();
      }
      if (k === "workbench.colorTheme") this.term.options.theme = settings.get(k) === "light" ? LIGHT : DARK;
    });
    this.term.onData((d) => this.onData(d));
    this.term.attachCustomKeyEventHandler((e) => {
      // let global shortcuts (⌘P, ⌘J…) through, but keep Ctrl+C / Ctrl+L etc. inside the terminal
      if (e.type === "keydown" && e.metaKey && e.key.toLowerCase() === "k") {
        this.clear();
        return false;
      }
      if (e.type === "keydown" && e.metaKey && e.key.toLowerCase() === "c" && this.term.hasSelection()) {
        navigator.clipboard?.writeText(this.term.getSelection());
        return false;
      }
      if (e.metaKey && e.key.toLowerCase() === "v") return true;
      return !(e.metaKey || (e.ctrlKey && e.key === "`"));
    });

    const track = (text) => {
      const i = text.lastIndexOf("\n");
      this.tail = i >= 0 ? text.slice(i + 1) : (this.tail ?? "") + text;
    };
    python.addEventListener("out", (e) => (track(e.detail.text), this.write(e.detail.text)));
    python.addEventListener("err", (e) => {
      const text = e.detail.text;
      track(text);
      // prompts of a remote interactive interpreter arrive on stderr: keep them uncolored
      if (/^((>>> |\.\.\. )+)$/.test(text)) this.write(text);
      else this.write(C.red + text + C.reset);
    });
    python.addEventListener("info", (e) => this.write(C.gray + e.detail.text + C.reset + "\n"));
    python.addEventListener("stdin", () => {
      this.line = "";
      this.cursor = 0;
      this.prompt = (this.tail ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    });

    this.write(`${C.bold}PyCode terminal${C.reset} ${C.gray}— type ${C.reset}help${C.gray} for commands, ${C.reset}python${C.gray} for an interactive shell${C.reset}\n`);
    this.showPrompt();
  }

  refit() {
    if (!this.host.offsetParent) return;
    try {
      this.fit.fit();
    } catch {}
  }
  focus() {
    this.term.focus();
  }
  write(text) {
    this.term.write(text.replace(/\r?\n/g, "\r\n"));
  }
  clear() {
    this.term.clear();
    if (this.mode === "shell") {
      this.term.write("\x1b[2K\r");
      this.renderLine();
    }
  }

  shellPrompt() {
    const where = python.isRemote && !python.onNative ? `${C.magenta}${python.remote.host || "computer"}${C.reset}:` : "";
    return `${where}${C.green}${vfs.ws}${C.reset} ${C.blue}~/project${C.reset} $ `;
  }
  showPrompt(p = null) {
    this.prompt = p ?? (this.mode === "repl" ? ">>> " : this.shellPrompt());
    this.line = "";
    this.cursor = 0;
    this.term.write(this.prompt);
  }
  renderLine() {
    // redraw prompt + line, then move cursor into place
    this.term.write("\r\x1b[2K" + this.prompt + this.colorize(this.line));
    const back = this.line.length - this.cursor;
    if (back > 0) this.term.write(`\x1b[${back}D`);
  }
  colorize(line) {
    if (this.mode !== "shell") return line;
    return line.replace(/^(\s*)(\S+)/, (m, s, cmd) => s + C.yellow + cmd + C.reset);
  }

  /* ---------- line editing ---------- */
  onData(data) {
    if (this.mode === "busy") {
      if (data === "\x03") python.interrupt();
      return;
    }
    if (this.mode === "program" && !python.waitingInput) {
      if (data === "\x03") {
        python.interrupt();
        this.term.write("^C");
      }
      return; // typing while the program is not asking for input is ignored
    }
    // paste of multiple lines
    if (data.length > 1 && /[\r\n]/.test(data) && !data.startsWith("\x1b")) {
      const lines = data.replace(/\r\n?/g, "\n").split("\n");
      lines.forEach((l, i) => {
        this.insert(l);
        if (i < lines.length - 1) this.submit();
      });
      return;
    }
    switch (data) {
      case "\r":
        return this.submit();
      case "\x7f":
      case "\b":
        if (this.cursor > 0) {
          this.line = this.line.slice(0, this.cursor - 1) + this.line.slice(this.cursor);
          this.cursor--;
          this.renderLine();
        }
        return;
      case "\x1b[3~":
        this.line = this.line.slice(0, this.cursor) + this.line.slice(this.cursor + 1);
        return this.renderLine();
      case "\x03": // Ctrl+C
        this.term.write("^C\r\n");
        if (this.mode === "program") return python.interrupt();
        if (this.mode === "repl") python.worker?.postMessage({ type: "repl-reset" });
        this.prompt = this.mode === "repl" ? ">>> " : this.shellPrompt();
        return this.showPrompt(this.prompt);
      case "\x04": // Ctrl+D
        if (this.mode === "program" && python.isRemote && !this.line) {
          this.term.write("\r\n");
          return python.sendEOF();
        }
        if (this.mode === "repl" && !this.line) {
          this.term.write("\r\n");
          this.mode = "shell";
          return this.showPrompt();
        }
        return;
      case "\x0c": // Ctrl+L
        this.term.clear();
        return this.renderLine();
      case "\x01":
      case "\x1b[H":
      case "\x1bOH":
        this.cursor = 0;
        return this.renderLine();
      case "\x05":
      case "\x1b[F":
      case "\x1bOF":
        this.cursor = this.line.length;
        return this.renderLine();
      case "\x15": // Ctrl+U
        this.line = this.line.slice(this.cursor);
        this.cursor = 0;
        return this.renderLine();
      case "\x0b": // Ctrl+K
        this.line = this.line.slice(0, this.cursor);
        return this.renderLine();
      case "\x17": {
        // Ctrl+W delete word
        const left = this.line.slice(0, this.cursor).replace(/\S+\s*$/, "");
        this.line = left + this.line.slice(this.cursor);
        this.cursor = left.length;
        return this.renderLine();
      }
      case "\x1b[D":
        if (this.cursor > 0) (this.cursor--, this.term.write(data));
        return;
      case "\x1b[C":
        if (this.cursor < this.line.length) (this.cursor++, this.term.write(data));
        return;
      case "\x1bb":
      case "\x1b[1;3D":
        this.cursor = this.line.slice(0, this.cursor).replace(/\S+\s*$/, "").length;
        return this.renderLine();
      case "\x1bf":
      case "\x1b[1;3C": {
        const m = this.line.slice(this.cursor).match(/^\s*\S+/);
        this.cursor += m ? m[0].length : 0;
        return this.renderLine();
      }
      case "\x1b[A":
        return this.historyMove(-1);
      case "\x1b[B":
        return this.historyMove(1);
      case "\t":
        return this.complete();
    }
    if (data.startsWith("\x1b")) return;
    this.insert(data.replace(/[\x00-\x1f]/g, ""));
  }

  insert(text) {
    if (!text) return;
    if (this.mode === "program" && !this.line) this.prompt = (this.tail ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    this.line = this.line.slice(0, this.cursor) + text + this.line.slice(this.cursor);
    this.cursor += text.length;
    if (this.cursor === this.line.length && this.mode !== "shell") this.term.write(text);
    else this.renderLine();
  }

  historyList() {
    return this.mode === "repl" ? this.replHistory : this.mode === "shell" ? this.history : [];
  }
  historyMove(d) {
    const list = this.historyList();
    if (!list.length) return;
    if (this.hIndex === undefined || this.hIndex > list.length) this.hIndex = list.length;
    if (this.hIndex === list.length && d < 0) this.draft = this.line;
    this.hIndex = Math.max(0, Math.min(list.length, this.hIndex + d));
    this.line = this.hIndex === list.length ? (this.draft ?? "") : list[this.hIndex];
    this.cursor = this.line.length;
    this.renderLine();
  }

  complete() {
    if (this.mode === "repl" || this.mode === "program") return this.insert("    ");
    const before = this.line.slice(0, this.cursor);
    const m = before.match(/(\S*)$/);
    const word = m[1];
    const isCmd = !before.slice(0, before.length - word.length).trim();
    let options;
    if (isCmd) options = Object.keys(this.commands()).filter((c) => c.startsWith(word));
    else {
      const dir = word.includes("/") ? word.slice(0, word.lastIndexOf("/")) : "";
      const prefix = basename(word);
      options = vfs
        .children(dir)
        .filter((n) => n.name.startsWith(prefix))
        .map((n) => (dir ? dir + "/" : "") + n.name + (n.type === "dir" ? "/" : ""));
    }
    if (!options.length) return;
    if (options.length === 1) {
      const add = options[0].slice(word.length) + (options[0].endsWith("/") ? "" : " ");
      return this.insert(add);
    }
    let common = options[0];
    for (const o of options) while (!o.startsWith(common)) common = common.slice(0, -1);
    if (common.length > word.length) return this.insert(common.slice(word.length));
    this.term.write("\r\n" + options.map((o) => basename(o.replace(/\/$/, "")) + (o.endsWith("/") ? "/" : "")).join("  ") + "\r\n");
    this.renderLine();
  }

  async submit() {
    const line = this.line;
    this.term.write("\r\n");
    this.line = "";
    this.cursor = 0;
    if (this.mode === "program") {
      python.sendInput(line);
      return;
    }
    if (this.mode === "repl") {
      if (line.trim()) this.replHistory.push(line);
      this.hIndex = this.replHistory.length;
      if (line.trim() === "exit()" || line.trim() === "quit()") {
        this.mode = "shell";
        return this.showPrompt();
      }
      this.mode = "program";
      const { more } = await python.replLine(line);
      if (this.mode === "program") this.mode = "repl";
      this.showPrompt(more ? "... " : ">>> ");
      if (more) {
        // auto-indent continuation lines like IPython
        let indent = line.match(/^\s*/)[0];
        if (/:\s*(#.*)?$/.test(line)) indent += "    ";
        if (!line.trim()) indent = "";
        if (indent) this.insert(indent);
      }
      return;
    }
    if (line.trim()) {
      if (this.history[this.history.length - 1] !== line) this.history.push(line);
      this.history = this.history.slice(-200);
      localStorage.setItem("pycode.termHistory", JSON.stringify(this.history));
    }
    this.hIndex = this.history.length;
    this.runningFromShell = true;
    await this.exec(line);
    this.runningFromShell = false;
    if (this.mode === "shell") this.showPrompt();
  }

  /* ---------- shell ---------- */
  commands() {
    const t = this;
    return {
      help: () =>
        t.write(
          [
            `${C.bold}Commands${C.reset}`,
            `  ${C.yellow}python${C.reset} [file.py] [args]   run a file, or start the interactive Python shell`,
            `  ${C.yellow}pip${C.reset} install|uninstall|list   manage packages (pure-Python & Pyodide packages)`,
            `  ${C.yellow}ls${C.reset} [dir]   ${C.yellow}cat${C.reset} file   ${C.yellow}touch${C.reset} file   ${C.yellow}mkdir${C.reset} dir   ${C.yellow}rm${C.reset} path   ${C.yellow}mv${C.reset} a b   ${C.yellow}code${C.reset} file`,
            `  ${C.yellow}clear${C.reset}   ${C.yellow}history${C.reset}   ${C.yellow}restart${C.reset} (restart Python)`,
            `${C.gray}Keys: ↑/↓ history · Tab completion · Ctrl+C interrupt · Ctrl+L clear · Ctrl+D exit REPL${C.reset}`,
            "",
          ].join("\n"),
        ),
      clear: () => t.term.clear(),
      cls: () => t.term.clear(),
      history: () => t.write(t.history.map((h, i) => `${String(i + 1).padStart(4)}  ${h}`).join("\n") + "\n"),
      ls: (args) => {
        const dir = normalize(args.find((a) => !a.startsWith("-")) ?? "");
        if (dir && !vfs.isDir(dir)) return t.write(`ls: ${dir}: No such directory\n`);
        const kids = vfs.children(dir);
        t.write(kids.map((k) => (k.type === "dir" ? `${C.blue}${C.bold}${k.name}/${C.reset}` : k.name.endsWith(".py") ? `${C.green}${k.name}${C.reset}` : k.name)).join("  ") + (kids.length ? "\n" : ""));
      },
      cat: (args) => {
        for (const a of args) {
          if (!vfs.exists(a) || vfs.isDir(a)) t.write(`cat: ${a}: No such file\n`);
          else {
            const v = vfs.read(a);
            t.write((typeof v === "string" ? v : `[binary file, ${v.length} bytes]`) + (String(v).endsWith("\n") ? "" : "\n"));
          }
        }
      },
      touch: (args) => args.forEach((a) => !vfs.exists(a) && vfs.write(a, "")),
      mkdir: (args) => args.filter((a) => !a.startsWith("-")).forEach((a) => !vfs.exists(a) && vfs.mkdir(a)),
      rm: (args) => args.filter((a) => !a.startsWith("-")).forEach((a) => (vfs.exists(a) ? vfs.delete(a) : t.write(`rm: ${a}: No such file or directory\n`))),
      mv: ([a, b]) => {
        if (!a || !b) return t.write("usage: mv source target\n");
        try {
          vfs.rename(a, vfs.isDir(b) ? `${b}/${basename(a)}` : b);
        } catch (e) {
          t.write(`mv: ${e.message}\n`);
        }
      },
      code: (args) => args.forEach((a) => (vfs.exists(a) ? t.onOpen?.(a) : (vfs.write(a, ""), t.onOpen?.(a)))),
      pwd: () => t.write("/home/pyodide/project\n"),
      echo: (args) => t.write(args.join(" ") + "\n"),
      restart: () => {
        python.restart();
        t.write(`${C.gray}Python restarted.${C.reset}\n`);
      },
      python: async (args) => {
        const file = args.find((a) => !a.startsWith("-"));
        if (args.includes("--version") || args.includes("-V")) {
          await python.ready;
          return t.write(`Python ${python.version}\n`);
        }
        if (!file) return t.startRepl();
        if (!vfs.exists(file)) return t.write(`python: can't open file '${file}': [Errno 2] No such file or directory\n`);
        await t.runFile(file, args.slice(args.indexOf(file) + 1), args.includes("-i"));
      },
      python3: (args) => t.commands().python(args),
      pip: async (args) => {
        const [sub, ...rest] = args;
        let pkgs = [];
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === "-r" || rest[i] === "--requirement") {
            const f = rest[++i];
            if (!f || !vfs.exists(f)) return t.write(`ERROR: Could not open requirements file: ${f}\n`);
            pkgs.push(...String(vfs.read(f)).split("\n").map((l) => l.replace(/#.*/, "").trim()).filter((l) => l && !l.startsWith("-")));
          } else if (!rest[i].startsWith("-")) pkgs.push(rest[i]);
        }
        const upgrade = rest.includes("-U") || rest.includes("--upgrade");
        if (sub === "install" && pkgs.length) {
          t.mode = "busy";
          await python.pip(pkgs, false, upgrade);
          t.mode = "shell";
        } else if (sub === "uninstall" && pkgs.length) {
          t.mode = "busy";
          await python.pip(pkgs, true);
          t.mode = "shell";
        } else if (sub === "show" && pkgs.length) {
          for (const p of pkgs) {
            const info = await python.showPackage(p);
            t.write(info ? info + "\n" : `WARNING: Package(s) not found: ${p}\n`);
          }
        } else if (sub === "list" || sub === "freeze") {
          const list = await python.listPackages();
          if (sub === "freeze") t.write(list.map(([n, v]) => `${n}==${v}`).join("\n") + "\n");
          else {
            const w = Math.max(7, ...list.map(([n]) => n.length));
            t.write(`${"Package".padEnd(w)} Version\n${"-".repeat(w)} -------\n` + list.map(([n, v]) => `${n.padEnd(w)} ${v}`).join("\n") + "\n");
          }
        } else
          t.write(
            "Usage:\n  pip install <package> [<package> ...]\n  pip install -r requirements.txt\n  pip install --upgrade <package>\n  pip uninstall <package>\n  pip show <package>\n  pip list | pip freeze\n",
          );
      },
      pip3: (args) => t.commands().pip(args),
    };
  }

  async exec(line) {
    const args = (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((a) => a.replace(/^["']|["']$/g, ""));
    if (!args.length) return;
    const [cmd, ...rest] = args;
    const fn = this.commands()[cmd];
    if (!fn) return this.write(`${cmd}: command not found. Type ${C.yellow}help${C.reset} for the list of commands.\n`);
    try {
      await fn(rest);
    } catch (e) {
      this.write(`${C.red}${e.message}${C.reset}\n`);
    }
  }

  startRepl() {
    if (python.isRemote) return this.startRemoteRepl();
    this.mode = "repl";
    python.ready?.then(() => {});
    this.write(`${C.gray}Python ${python.version || ""} (Pyodide) — interactive shell. Type exit() or press Ctrl+D to leave.${C.reset}\n`);
    this.hIndex = this.replHistory.length;
    this.showPrompt(">>> ");
  }

  /** Interactive Python on the computer: a real `python -i` process. */
  async startRemoteRepl() {
    this.write(`${C.gray}Python ${python.version || ""} ${python.onNative ? "(native)" : `on ${python.remote.host || "the computer"}`} — interactive shell. Type exit() or press Ctrl+D to leave.${C.reset}\n`);
    this.mode = "program";
    this.onRunState?.(true);
    try {
      await python.runRepl();
    } catch (e) {
      this.write(`${C.red}${e.message}${C.reset}\n`);
    }
    this.onRunState?.(false);
    this.mode = "shell";
    if (!this.runningFromShell) this.showPrompt(); // the shell shows its own prompt afterwards
  }

  /** Runs a file like the VS Code ▶ button does: shows the command, runs, then returns to the prompt. */
  async runFile(path, args = [], interactive = false) {
    if (this.mode === "program" || this.mode === "busy") return;
    if (settings.get("python.terminal.clearBeforeRun") && !this.runningFromShell) this.term.clear();
    if (!this.runningFromShell) {
      // the user pressed Run: echo the command like VS Code does
      this.term.write("\r\x1b[2K" + this.shellPrompt() + `${C.yellow}python${C.reset} ${path}${args.length ? " " + args.join(" ") : ""}${python.isRemote && !python.onNative ? `  ${C.gray}[on ${python.remote.host || "computer"}]${C.reset}` : ""}\r\n`);
    }
    this.mode = "program";
    this.onRunState?.(true);
    let res = { code: 1 };
    try {
      res = await python.run(path, args);
    } catch (e) {
      this.write(`${C.red}${e.message}${C.reset}\n`);
    }
    this.onRunState?.(false);
    if (res.code && res.code !== 130 && res.code !== -2) this.write(`${C.gray}[exit code ${res.code}]${C.reset}\n`);
    if (interactive && !python.isRemote) {
      this.mode = "repl";
      this.showPrompt(">>> ");
      return;
    }
    this.mode = "shell";
    return res;
  }

  async runFromButton(path) {
    if (this.mode === "program" || this.mode === "busy") return;
    this.term.write("\r\x1b[2K");
    this.line = "";
    this.cursor = 0;
    this.runningFromShell = false;
    const prevMode = this.mode;
    this.mode = "shell";
    await this.runFile(path);
    if (prevMode === "repl") {
      this.mode = "repl";
      this.showPrompt(">>> ");
    } else this.showPrompt();
  }
}
