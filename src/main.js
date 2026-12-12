import "@vscode/codicons/dist/codicon.css";
import "./styles.css";
import { zipSync, unzipSync } from "fflate";
import { vfs, basename, normalize } from "./vfs.js";
import { settings, state } from "./settings.js";
import {
  el, icon, registerCommand, runCommand, allCommands, installKeybindings, prettyKey, quickPick, closeQuickPick,
  initQuickInput, prompt, confirmDialog, notify, contextMenu, fuzzyMatch,
} from "./ui.js";
import { editors, isPython } from "./editor/editor.js";
import { Explorer } from "./explorer.js";
import { TerminalView } from "./terminal.js";
import { python } from "./python/runner.js";
import { installPythonLanguageFeatures, lsp, formatDocument, goToDefinition, findReferences, renameSymbol } from "./python/lsp.js";
import { SearchView, PackagesView, SettingsView, ProblemsView, PlotsView } from "./views.js";
import { SAMPLE_PROJECT } from "./sample.js";
import { registerServiceWorker } from "./sw-register.js";
import { PtyView } from "./pty-view.js";
import { isNativeApp, NATIVE_TOKEN, NATIVE_URL, isSelfTest, nativeLog } from "./native.js";
import { shareMenu, readShareLink, clearShareHash } from "./share.js";
import { requestPersistentStorage, backupAll, restoreBackup, installBackupReminder, showStorage } from "./backup.js";

const $ = (id) => document.getElementById(id);
const app = $("app");

async function boot() {
  // Make the page cross-origin isolated (needed for input() + Stop); reloads once on first visit.
  if (!isNativeApp && (await registerServiceWorker())) return;

  await vfs.init();
  requestPersistentStorage();
  if (!vfs.nodes.size && !state.get("seeded", false)) {
    for (const [p, c] of Object.entries(SAMPLE_PROJECT)) vfs.write(p, c);
    state.set("seeded", true);
  }

  editors.init();
  initQuickInput();
  const explorer = new Explorer($("view-explorer"), editors);
  const search = new SearchView($("view-search"));
  const packages = new PackagesView($("view-packages"));
  new SettingsView($("view-settings"));
  const problems = new ProblemsView($("panel-problems"));
  const plots = new PlotsView($("panel-plots"));
  const terminal = new TerminalView($("panel-terminal"));
  explorer.markerState = (p, isDir) => problems.stateFor(p, isDir);
  editors.markerState = (p) => problems.stateFor(p, false);
  problems.onUpdate = () => (explorer.render(), editors.render());
  terminal.onOpen = (p) => editors.open(p, { pin: true });

  installPythonLanguageFeatures();
  python.start();

  /* ---------------- layout ---------------- */
  const layout = state.get("layout", { sidebar: true, panel: true, view: "explorer", panelView: "terminal", sidebarW: 260, panelH: null, panelMax: false });
  const saveLayout = () => state.set("layout", layout);
  const applyLayout = () => {
    app.classList.toggle("no-sidebar", !layout.sidebar);
    app.classList.toggle("no-panel", !layout.panel);
    app.classList.toggle("panel-max", layout.panel && layout.panelMax);
    app.style.setProperty("--sidebar-w", `${layout.sidebarW}px`);
    if (layout.panelH) app.style.setProperty("--panel-h", `${layout.panelH}px`);
    for (const b of document.querySelectorAll(".ab-item[data-view]")) b.classList.toggle("active", layout.sidebar && b.dataset.view === layout.view);
    for (const v of document.querySelectorAll(".view")) v.hidden = v.id !== `view-${layout.view}`;
    for (const t of document.querySelectorAll(".panel-tab")) t.classList.toggle("active", t.dataset.panel === layout.panelView);
    for (const v of document.querySelectorAll(".panel-view")) v.hidden = v.id !== `panel-${layout.panelView}`;
    $("panel-max").innerHTML = "";
    $("panel-max").append(icon(layout.panelMax ? "chevron-down" : "chevron-up"));
    $("term-clear").hidden = layout.panelView !== "terminal";
    if (layout.view === "packages" && layout.sidebar) {
      packages.visible = true;
      packages.refresh();
    } else packages.visible = false;
    saveLayout();
    requestAnimationFrame(() => terminal.refit());
  };
  const isCompact = () => matchMedia("(max-width: 820px)").matches;
  const showView = (view, toggle = false) => {
    if (toggle && layout.sidebar && layout.view === view) layout.sidebar = false;
    else {
      layout.sidebar = true;
      layout.view = view;
    }
    applyLayout();
  };
  const showPanel = (view, { focus = false, toggle = false } = {}) => {
    if (toggle && layout.panel && layout.panelView === view) layout.panel = false;
    else {
      layout.panel = true;
      layout.panelView = view;
    }
    applyLayout();
    if (focus && view === "terminal" && layout.panel) setTimeout(() => terminal.focus(), 30);
  };
  for (const b of document.querySelectorAll(".ab-item[data-view]")) b.addEventListener("click", () => showView(b.dataset.view, true));
  for (const t of document.querySelectorAll(".panel-tab")) t.addEventListener("click", () => showPanel(t.dataset.panel, { focus: true }));
  $("toggle-sidebar").addEventListener("click", () => runCommand("workbench.action.toggleSidebarVisibility"));
  $("toggle-panel").addEventListener("click", () => runCommand("workbench.action.togglePanel"));
  $("panel-close").addEventListener("click", () => ((layout.panel = false), applyLayout()));
  $("panel-max").addEventListener("click", () => ((layout.panelMax = !layout.panelMax), applyLayout()));
  $("term-clear").addEventListener("click", () => (layout.panelView === "plots" ? plots.clear() : terminal.clear()));
  $("term-restart").addEventListener("click", () => runCommand("python.restart"));
  // in compact (portrait) layout the side bar floats; tapping the editor closes it
  $("main").addEventListener("pointerdown", () => {
    if (isCompact() && layout.sidebar) {
      layout.sidebar = false;
      applyLayout();
    }
  });
  if (isCompact()) layout.sidebar = false;

  // sashes
  const drag = (sash, onMove) => {
    sash.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      sash.setPointerCapture(e.pointerId);
      sash.classList.add("active");
      const move = (ev) => onMove(ev);
      const up = () => {
        sash.classList.remove("active");
        sash.removeEventListener("pointermove", move);
        sash.removeEventListener("pointerup", up);
        saveLayout();
        terminal.refit();
      };
      sash.addEventListener("pointermove", move);
      sash.addEventListener("pointerup", up);
    });
  };
  drag($("sash-sidebar"), (e) => {
    layout.sidebarW = Math.max(170, Math.min(innerWidth * 0.6, e.clientX - $("activitybar").getBoundingClientRect().right));
    app.style.setProperty("--sidebar-w", `${layout.sidebarW}px`);
  });
  drag($("sash-panel"), (e) => {
    const r = $("main").getBoundingClientRect();
    layout.panelH = Math.max(80, Math.min(r.height - 80, r.bottom - e.clientY));
    app.style.setProperty("--panel-h", `${layout.panelH}px`);
  });
  applyLayout();

  /* ---------------- running Python ---------------- */
  const runtimeMarkers = new Set();
  const clearRuntimeMarkers = () => {
    for (const p of runtimeMarkers) editors.setMarkers(p, "runtime", []);
    runtimeMarkers.clear();
  };
  python.addEventListener("error", (e) => {
    const { file, line, message } = e.detail;
    if (!vfs.exists(file)) return;
    const d = editors.getDoc(file);
    const text = d.lineText(line);
    const startCol = (text.match(/^\s*/)[0].length || 0) + 1;
    editors.setMarkers(file, "runtime", [{ line, col: startCol, endLine: line, endCol: text.length + 1, message, severity: "error", source: "Runtime" }]);
    runtimeMarkers.add(file);
    const clear = (ev) => {
      if (ev.detail.path !== file) return;
      editors.setMarkers(file, "runtime", []);
      editors.removeEventListener("content", clear);
    };
    editors.addEventListener("content", clear);
    if (editors.active === file) editors.setCursor(line, startCol);
  });
  plots.onNew = () => {
    if (layout.panelView !== "plots") showPanel("plots");
  };

  const runTarget = (path) => {
    path ??= editors.active;
    if (path && path.endsWith(".py") && vfs.exists(path)) return path;
    if (vfs.exists("main.py")) return "main.py";
    return null;
  };
  registerCommand("python.runFile", "Python: Run Python File in Terminal", async (path) => {
    const target = runTarget(typeof path === "string" ? path : undefined);
    if (!target) return notify("Open a Python file (.py) to run it.", { type: "warning" });
    if (python.status === "running") return;
    await editors.saveAll();
    clearRuntimeMarkers();
    showPanel("terminal");
    setTimeout(() => terminal.focus(), 30);
    await terminal.runFromButton(target);
  }, { key: ["F5", "CtrlCmd+Enter", "Ctrl+F5"] });
  registerCommand("python.stop", "Python: Stop Running Program (KeyboardInterrupt)", () => python.interrupt(), { key: "Shift+F5" });
  registerCommand("python.restart", "Python: Restart Python", () => {
    python.restart();
    terminal.mode = "shell";
    terminal.write("\r\n\x1b[90mPython restarted.\x1b[0m\r\n");
    terminal.showPrompt();
  });
  registerCommand("python.startREPL", "Python: Start REPL", () => {
    showPanel("terminal", { focus: true });
    if (terminal.mode === "shell") {
      terminal.term.write("\r\x1b[2K");
      terminal.startRepl();
    }
  });
  registerCommand("python.execSelectionInTerminal", "Python: Run Selection/Line in Python Terminal", async () => {
    if (!editors.activeDoc || python.status === "running") return;
    const sel = editors.selection();
    let code = sel.text;
    if (sel.empty) {
      code = editors.lineText(sel.line);
      editors.setCursor(Math.min(sel.line + 1, editors.lineCount()), 1, { center: false });
    }
    if (!code.trim()) return;
    showPanel("terminal");
    if (terminal.mode === "shell") {
      terminal.term.write("\r\x1b[2K");
      terminal.startRepl();
    }
    // dedent and send line by line like VS Code does
    const lines = code.replace(/\t/g, "    ").split("\n");
    const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
    const body = lines.map((l) => l.slice(indent));
    if (body.length > 1 && /^\s/.test(body[body.length - 1])) body.push("");
    terminal.onData(body.join("\r") + "\r");
  }, { key: "Shift+Enter", when: () => editors.hasFocus() && isPython(editors.active) });
  $("run-btn").addEventListener("click", () => runCommand("python.runFile"));
  $("stop-btn").addEventListener("click", () => runCommand("python.stop"));
  terminal.onRunState = (running) => {
    app.classList.toggle("running", running);
    $("run-btn").hidden = running;
    $("stop-btn").hidden = !running;
  };

  const sbPython = $("sb-python");
  const sbRemote = $("sb-remote");
  const renderPython = () => {
    const st = python.status;
    sbPython.innerHTML = "";
    const where = python.isRemote ? (python.onNative ? "native" : python.remote.host || "computer") : "Pyodide";
    if (st === "loading") sbPython.append(icon("loading", "codicon-modifier-spin"), " Python loading…");
    else if (st === "connecting") sbPython.append(icon("loading", "codicon-modifier-spin"), " Connecting…");
    else if (st === "error" || st === "off") sbPython.append(icon(python.isRemote ? "debug-disconnect" : "error"), python.isRemote ? " Not connected" : " Python failed");
    else sbPython.append(icon(st === "running" ? "sync" : "python", st === "running" ? "codicon-modifier-spin" : ""), ` ${python.version || "3"} (${where})`);
    sbRemote.innerHTML = "";
    const connected = python.remote.status === "ready" || python.remote.status === "running";
    sbRemote.className = `sb-item${python.isRemote ? (connected ? " remote-on" : " remote-off") : ""}`;
    if (python.onNative) sbRemote.append(icon("zap"), " iPad · native");
    else if (isNativeApp && !python.isRemote) sbRemote.append(icon("browser"), " iPad · Pyodide");
    else sbRemote.append(icon("remote"), python.isRemote ? ` ${python.remote.host || "Computer"}` : " iPad");
    terminal.refreshPrompt?.();
  };
  python.addEventListener("status", renderPython);
  python.addEventListener("connection", renderPython);
  python.addEventListener("target", () => {
    renderPython();
    if (terminal.mode === "shell") {
      terminal.term.write("\r\x1b[2K");
      if (python.onNative) terminal.write("\x1b[90mPython now runs natively on this iPad (fast).\x1b[0m\n");
      else if (isNativeApp && !python.isRemote) terminal.write("\x1b[90mPython now runs in Pyodide (numpy, pandas, matplotlib…).\x1b[0m\n");
      else terminal.write(python.isRemote ? `\x1b[90mPython now runs on your computer${python.remote.host ? ` (${python.remote.host})` : ""}.\x1b[0m\n` : "\x1b[90mPython now runs on this iPad.\x1b[0m\n");
      terminal.showPrompt();
    }
    packages.refreshSoon();
  });
  python.remote.addEventListener("connection", (e) => {
    if (e.detail.connected && python.isRemote && terminal.mode === "shell" && !python.onNative) {
      terminal.term.write("\r\x1b[2K");
      terminal.write(`\x1b[32mConnected to ${e.detail.host} — Python ${e.detail.version} (${e.detail.platform})\x1b[0m\n`);
      terminal.showPrompt();
    }
  });
  renderPython();
  sbRemote.addEventListener("click", () => runCommand("remote.showMenu"));

  registerCommand("remote.showMenu", "Remote: Choose Where Python Runs…", async () => {
    if (isNativeApp) {
      const cfg = python.computerConfig;
      const onComputer = python.target === "computer";
      const info = python.remote.connectionInfo();
      const host = (onComputer && info.host) || cfg?.url?.replace(/^wss?:\/\//, "").replace(/\/.*$/, "");
      const items = [
        { id: "remote", label: "Native Python", description: `${python.onNative ? "current — " : ""}fast · standard library + pure-Python packages`, icon: "zap" },
        { id: "local", label: "Pyodide", description: `${python.isRemote ? "" : "current — "}numpy, pandas, matplotlib, scipy, scikit-learn…`, icon: "browser" },
      ];
      if (cfg)
        items.push({
          id: "computer",
          label: `Computer${host ? `: ${host}` : ""}`,
          description: `${onComputer ? `current — ${info.connected ? `connected, Python ${info.version}` : info.status === "connecting" ? "connecting…" : "not connected"}` : "any library: PyTorch, TensorFlow, GPU…"}`,
          icon: "vm",
        });
      items.push({ separator: true }, { id: "connect", label: cfg ? "Connect to a Different Computer…" : "Connect to a Computer…", icon: "plug" });
      if (cfg) items.push({ id: "reconnect", label: "Reconnect to the Computer", icon: "refresh" }, { id: "forget", label: "Forget This Computer", icon: "trash" });
      items.push({ id: "help", label: "How to Set Up Your Computer…", icon: "question" });
      const r = await quickPick({ placeholder: "Where should Python run?", items });
      if (!r) return;
      if (r.id === "local" || r.id === "remote" || r.id === "computer") python.setTarget(r.id);
      else if (r.id === "connect") runCommand("remote.connect");
      else if (r.id === "reconnect") {
        if (!onComputer) python.setTarget("computer");
        python.remote.disconnect();
        python.remote.connect().catch((e) => notify(e.message, { type: "error" }));
      } else if (r.id === "forget") python.forgetComputer();
      else if (r.id === "help") runCommand("remote.help");
      return;
    }
    const cfg = python.remote.config;
    const info = python.remote.connectionInfo();
    const items = [
      { id: "local", label: "Run on this iPad (Pyodide)", description: python.isRemote ? "" : "current — offline, instant", icon: "device-mobile" },
    ];
    if (cfg)
      items.push({
        id: "remote",
        label: `Run on computer${info.host ? `: ${info.host}` : ""}`,
        description: `${!python.isRemote ? "" : "current — "}${info.connected ? `connected, Python ${info.version}` : info.status === "connecting" ? "connecting…" : "not connected"}`,
        icon: "vm",
      });
    items.push({ separator: true }, { id: "connect", label: cfg ? "Connect to a Different Computer…" : "Connect to a Computer…", icon: "plug" });
    if (cfg) items.push({ id: "reconnect", label: "Reconnect", icon: "refresh" }, { id: "forget", label: "Forget This Computer", icon: "trash" });
    items.push({ id: "help", label: "How to Set Up Your Computer…", icon: "question" });
    const r = await quickPick({ placeholder: "Where should Python run?", items });
    if (!r) return;
    if (r.id === "local") python.setTarget("local");
    else if (r.id === "remote") {
      python.setTarget("remote");
      python.remote.connect().catch(() => {});
    } else if (r.id === "connect") runCommand("remote.connect");
    else if (r.id === "reconnect") {
      python.remote.disconnect();
      python.remote.connect().catch((e) => notify(e.message, { type: "error" }));
    } else if (r.id === "forget") {
      python.remote.forget();
      python.setTarget("local");
    } else if (r.id === "help") runCommand("remote.help");
  });
  registerCommand("remote.connect", "Remote: Connect to a Computer…", async () => {
    const url = await prompt({
      placeholder: "Pairing link or server address (wss://xxxx.trycloudflare.com)",
      value: (isNativeApp ? python.computerConfig?.url : python.remote.config?.url) ?? "",
      prompt: "Paste the pairing link (or just the address) the PyCode server printed on your computer",
      validate: (v) => (!v.trim() ? "Enter the pairing link or server address" : null),
    });
    if (!url) return;
    // the whole pairing link pasted: …#remote=<url>&token=<token>
    if (/token=/.test(url)) return connectRemote(url, ""); // the whole pairing link
    const token = await prompt({ placeholder: "Token", value: "", prompt: "Paste the token the server printed", validate: (v) => (!v.trim() ? "Enter the token" : null) });
    if (!token) return;
    await connectRemote(url, token);
  });
  registerCommand("remote.useLocal", "Remote: Run Python on This iPad", () => python.setTarget("local"));
  registerCommand("remote.useRemote", "Remote: Run Python on the Computer", () => {
    if (isNativeApp) return python.computerConfig ? python.setTarget("computer") : runCommand("remote.connect");
    if (!python.remote.config) return runCommand("remote.connect");
    python.setTarget("remote");
  });
  // full-screen terminal on the paired computer (nvim / NvChad)
  const ptyView = new PtyView(() => {
    const cfg = isNativeApp ? python.computerConfig : python.remote.config;
    return cfg ? { ...cfg, lan: python.remote.lanFor?.(cfg) } : null;
  });
  registerCommand("terminal.computer", "Terminal: Open Computer Terminal (nvim)", async () => {
    if (ptyView.show()) return;
    if (await confirmDialog("The computer terminal runs on your computer (pycode_server.py). Connect to a computer now?", "Connect")) runCommand("remote.connect");
  });
  $("ab-pty").addEventListener("click", () => runCommand("terminal.computer"));
  registerCommand("remote.help", "Remote: How to Set Up Your Computer", () => {
    showPanel("terminal");
    terminal.term.write("\r\x1b[2K");
    terminal.write(
      [
        "\x1b[1mRun your code on a computer (any library: PyTorch, TensorFlow, GPU…)\x1b[0m",
        "1. On the computer, install Python 3.9+ and cloudflared:",
        "     macOS:   brew install cloudflared",
        "     Windows: winget install --id Cloudflare.cloudflared",
        "2. Download server/pycode_server.py from the PyCode GitHub repository and run:",
        "     python pycode_server.py",
        ...(isNativeApp
          ? ["3. It prints a link — copy it to this iPad (AirDrop/Messages/Mail), then tap the status bar", "   ▸ 'Connect to a Computer…' and paste the whole link."]
          : ["3. It prints a link — open it on this iPad (AirDrop/Messages/Mail it to yourself).", "   Or use the address + token with 'Connect to a Computer…'."]),
        "Editing stays on the iPad (no lag); only program output travels over the connection.",
        "",
      ].join("\n"),
    );
    terminal.showPrompt();
  });

  async function connectRemote(url, token) {
    notify("Connecting to your computer…", { timeout: 2500 });
    try {
      if (isNativeApp) await python.connectComputer(url, token);
      else {
        await python.remote.configure(url, token);
        python.setTarget("remote");
      }
      notify(`Connected to ${python.remote.host}. Python ${python.remote.version} will run your code.`, {
        actions: [{ label: "Switch back to iPad", run: () => python.setTarget(isNativeApp ? "remote" : "local") }],
        timeout: 7000,
      });
    } catch (e) {
      notify(`Could not connect: ${e.message}. Make sure pycode_server.py is running on the computer.`, { type: "error", timeout: 10000 });
    }
  }
  // pairing link printed by the server: …/#remote=wss://…&token=…
  const pairFromHash = async () => {
    if (isNativeApp) return;
    const m = location.hash.match(/[#&]remote=([^&]+)&token=([^&]+)/);
    if (!m) return;
    history.replaceState(null, "", location.pathname + location.search);
    const url = decodeURIComponent(m[1]);
    if (await confirmDialog(`Run your code on the computer at ${url.replace(/^wss?:\/\//, "")}?`, "Connect")) await connectRemote(url, decodeURIComponent(m[2]));
  };
  window.addEventListener("hashchange", pairFromHash);
  setTimeout(pairFromHash, 300);

  sbPython.addEventListener("click", (e) => {
    const r = sbPython.getBoundingClientRect();
    contextMenu(r.left, r.top - 120, [
      { label: "Run Python File", run: () => runCommand("python.runFile") },
      { label: "Start REPL", run: () => runCommand("python.startREPL") },
      { label: "Restart Python", run: () => runCommand("python.restart") },
      { label: "Manage Packages", run: () => showView("packages") },
    ]);
  });

  packages.onInstall = async (names) => {
    showPanel("terminal");
    terminal.term.write("\r\x1b[2K");
    await terminal.exec(`pip install ${names.join(" ")}`);
    terminal.showPrompt();
    packages.refresh();
  };
  packages.onUninstall = async (names) => {
    showPanel("terminal");
    terminal.term.write("\r\x1b[2K");
    await terminal.exec(`pip uninstall ${names.join(" ")}`);
    terminal.showPrompt();
    notify("Uninstalled. Restart Python for it to disappear completely.", { actions: [{ label: "Restart Python", run: () => runCommand("python.restart") }] });
    packages.refresh();
  };

  /* ---------------- status bar ---------------- */
  const sbCursor = $("sb-cursor");
  const sbLang = $("sb-lang");
  const sbIndent = $("sb-indent");
  const sbEnc = $("sb-encoding");
  let statusFrame = 0;
  const updateStatus = () => {
    if (statusFrame) return;
    statusFrame = requestAnimationFrame(() => {
      statusFrame = 0;
      const show = !!editors.activeDoc;
      sbCursor.hidden = sbLang.hidden = sbIndent.hidden = sbEnc.hidden = !show;
      if (!show) return;
      const pos = editors.cursor();
      const sel = editors.selection();
      const selLen = sel.to - sel.from;
      sbCursor.textContent = `Ln ${pos.line}, Col ${pos.col}${selLen ? ` (${selLen} selected)` : ""}`;
      sbIndent.textContent = `Spaces: ${settings.get("editor.tabSize")}`;
      sbLang.textContent = editors.languageName(editors.active);
    });
  };
  editors.addEventListener("cursor", updateStatus);
  sbCursor.addEventListener("click", () => runCommand("workbench.action.gotoLine"));
  sbIndent.addEventListener("click", () => showView("settings"));
  $("sb-problems").addEventListener("click", () => showPanel("problems", { toggle: true }));
  editors.addEventListener("active", (e) => {
    $("cc-label").textContent = e.detail.path ? `${vfs.ws} — ${basename(e.detail.path)}` : vfs.ws;
    document.title = e.detail.path ? `${basename(e.detail.path)} — PyCode` : "PyCode";
    updateStatus();
  });
  editors.addEventListener("command", (e) => runCommand(...[].concat(e.detail)));
  $("cc-label").textContent = vfs.ws;
  $("command-center").addEventListener("click", () => runCommand("workbench.action.quickOpen"));
  $("menu-btn").addEventListener("click", () => {
    const r = $("menu-btn").getBoundingClientRect();
    contextMenu(r.left, r.bottom + 4, [
      { label: "New File…", key: "CtrlCmd+N", run: () => runCommand("file.newFile") },
      { label: "New Folder…", run: () => runCommand("file.newFolder") },
      { label: "Upload Files…", run: () => explorer.upload() },
      "-",
      { label: "Save", key: "CtrlCmd+S", run: () => runCommand("workbench.action.files.save") },
      { label: "Save All", run: () => runCommand("workbench.action.files.saveAll") },
      "-",
      { label: "New Workspace…", run: () => runCommand("workbench.newWorkspace") },
      { label: "Switch Workspace…", run: () => runCommand("workbench.switchWorkspace") },
      { label: "Import Project (.zip)…", run: () => runCommand("workbench.importZip") },
      { label: "Export Project (.zip)", run: () => runCommand("workbench.exportZip") },
      "-",
      { label: "Back Up All to Files / iCloud…", run: () => runCommand("workbench.backupAll") },
      { label: "Restore from Backup…", run: () => runCommand("workbench.restoreBackup") },
      { label: "Storage Info", run: () => runCommand("workbench.storageInfo") },
      "-",
      { label: "Run Python on: iPad / Computer…", run: () => runCommand("remote.showMenu") },
      "-",
      { label: "Command Palette…", key: "CtrlCmd+Shift+P", run: () => runCommand("workbench.action.showCommands") },
      { label: "Settings", key: "CtrlCmd+,", run: () => showView("settings") },
      { label: "Keyboard Shortcuts", run: () => runCommand("workbench.action.keybindings") },
    ]);
  });

  /* ---------------- commands ---------------- */
  registerCommand("workbench.action.showCommands", "Show All Commands", () => openPalette(">"), { key: ["CtrlCmd+Shift+P", "F1"] });
  registerCommand("workbench.action.quickOpen", "Go to File…", () => openPalette(""), { key: ["CtrlCmd+P", "CtrlCmd+E"] });
  registerCommand("workbench.action.gotoLine", "Go to Line/Column…", () => openPalette(":"), { key: "Ctrl+G" });
  registerCommand("workbench.action.gotoSymbol", "Go to Symbol in Editor…", () => openPalette("@"), { key: "CtrlCmd+Shift+O" });
  registerCommand("file.newFile", "File: New File…", () => {
    showView("explorer");
    explorer.startCreate("file");
  }, { key: ["CtrlCmd+N", "Alt+N"] });
  registerCommand("file.newFolder", "File: New Folder…", () => {
    showView("explorer");
    explorer.startCreate("folder");
  });
  registerCommand("workbench.action.files.save", "File: Save", () => editors.save(), { key: "CtrlCmd+S" });
  registerCommand("workbench.action.files.saveAll", "File: Save All", () => editors.saveAll(), { key: "CtrlCmd+Alt+S" });
  registerCommand("workbench.action.closeActiveEditor", "View: Close Editor", () => editors.active && editors.close(editors.active), { key: ["CtrlCmd+W", "Alt+W"] });
  registerCommand("workbench.action.closeAllEditors", "View: Close All Editors", () => editors.closeAll());
  registerCommand("workbench.action.nextEditor", "View: Open Next Editor", () => cycleTab(1), { key: ["Ctrl+Tab", "CtrlCmd+Alt+ArrowRight", "CtrlCmd+Shift+]"] });
  registerCommand("workbench.action.previousEditor", "View: Open Previous Editor", () => cycleTab(-1), { key: ["Ctrl+Shift+Tab", "CtrlCmd+Alt+ArrowLeft", "CtrlCmd+Shift+["] });
  registerCommand("workbench.action.navigateBack", "Go Back", () => editors.navigate(-1), { key: "Ctrl+-" });
  registerCommand("workbench.action.navigateForward", "Go Forward", () => editors.navigate(1), { key: "Ctrl+Shift+-" });
  $("nav-back").addEventListener("click", () => editors.navigate(-1));
  $("nav-fwd").addEventListener("click", () => editors.navigate(1));
  registerCommand("workbench.action.toggleSidebarVisibility", "View: Toggle Primary Side Bar Visibility", () => ((layout.sidebar = !layout.sidebar), applyLayout()), { key: "CtrlCmd+B" });
  registerCommand("workbench.action.togglePanel", "View: Toggle Panel Visibility", () => {
    layout.panel = !layout.panel;
    applyLayout();
    if (layout.panel && layout.panelView === "terminal") terminal.focus();
    else if (!layout.panel) editors.focus();
  }, { key: "CtrlCmd+J" });
  registerCommand("workbench.action.toggleMaximizedPanel", "View: Toggle Maximized Panel", () => ((layout.panel = true), (layout.panelMax = !layout.panelMax), applyLayout()));
  registerCommand("workbench.action.terminal.toggleTerminal", "View: Toggle Terminal", () => {
    if (layout.panel && layout.panelView === "terminal" && document.activeElement?.closest?.("#panel-terminal")) {
      layout.panel = false;
      applyLayout();
      editors.focus();
    } else showPanel("terminal", { focus: true });
  }, { key: ["Ctrl+`", "CtrlCmd+`", "Ctrl+'"] });
  registerCommand("workbench.action.terminal.clear", "Terminal: Clear", () => terminal.clear());
  registerCommand("workbench.view.explorer", "View: Show Explorer", () => showView("explorer"), { key: "CtrlCmd+Shift+E" });
  registerCommand("workbench.view.search", "View: Show Search", () => {
    showView("search");
    const sel = editors.activeDoc ? editors.selection().text : "";
    search.focus(sel && !sel.includes("\n") ? sel : "");
  }, { key: "CtrlCmd+Shift+F" });
  registerCommand("workbench.view.packages", "View: Show Python Packages", () => showView("packages"), { key: "CtrlCmd+Shift+X" });
  registerCommand("workbench.view.problems", "View: Show Problems", () => showPanel("problems"), { key: "CtrlCmd+Shift+M" });
  registerCommand("workbench.view.plots", "View: Show Plots", () => showPanel("plots"));
  registerCommand("workbench.action.openSettings", "Preferences: Open Settings", () => showView("settings"), { key: "CtrlCmd+," });
  registerCommand("workbench.action.toggleTheme", "Preferences: Toggle Light/Dark Theme", () =>
    settings.set("workbench.colorTheme", settings.get("workbench.colorTheme") === "light" ? "dark" : "light"));
  registerCommand("workbench.action.selectTheme", "Preferences: Color Theme", async () => {
    const r = await quickPick({ placeholder: "Select Color Theme", items: [{ label: "Dark Modern", id: "dark" }, { label: "Light Modern", id: "light" }] });
    if (r?.id) settings.set("workbench.colorTheme", r.id);
  });
  registerCommand("editor.action.fontZoomIn", "View: Zoom In (Editor Font)", () => settings.set("editor.fontSize", Math.min(40, settings.get("editor.fontSize") + 1)), { key: ["CtrlCmd+=", "CtrlCmd+Shift+="] });
  registerCommand("editor.action.fontZoomOut", "View: Zoom Out (Editor Font)", () => settings.set("editor.fontSize", Math.max(8, settings.get("editor.fontSize") - 1)), { key: "CtrlCmd+-" });
  registerCommand("editor.action.toggleWordWrap", "View: Toggle Word Wrap", () => settings.set("editor.wordWrap", settings.get("editor.wordWrap") === "off" ? "on" : "off"), { key: "Alt+Z" });
  registerCommand("editor.action.formatDocument", "Format Document (Black)", () => formatDocument(), { key: "Shift+Alt+F" });
  registerCommand("workbench.action.keybindings", "Preferences: Open Keyboard Shortcuts", () =>
    quickPick({
      placeholder: "Keyboard Shortcuts",
      items: allCommands().filter((c) => c.key).map((c) => ({ label: c.title, keybinding: prettyKey(c.key), id: c.id })),
      onAccept: (item) => item && setTimeout(() => runCommand(item.id), 0),
    }));
  registerCommand("workbench.action.reloadWindow", "Developer: Reload Window", () => location.reload());
  registerCommand("explorer.revealActive", "File: Reveal Active File in Explorer", () => editors.active && explorer.reveal(editors.active, true));
  registerCommand("toggle.keybar", "View: Toggle Extra Keys Bar", () => {
    const cur = settings.get("workbench.keybar");
    settings.set("workbench.keybar", cur === "always" ? "never" : "always");
  });

  // Backup / storage
  registerCommand("workbench.backupAll", "Backup: Back Up All Workspaces to Files / iCloud…", () => backupAll());
  registerCommand("workbench.restoreBackup", "Backup: Restore from Backup…", () => restoreBackup(() => runCommand("workbench.switchWorkspace")));
  registerCommand("workbench.storageInfo", "Backup: Show Storage Info", () => showStorage());
  installBackupReminder();

  // Sharing
  const modelText = (p) => editors.text(p);
  registerCommand("workbench.action.share", "Share…", async (path) => {
    const target = typeof path === "string" ? path : editors.active && !editors.active.startsWith("lib:") ? editors.active : null;
    await shareMenu(target, modelText);
  }, { key: "Alt+S" });
  $("share-btn").addEventListener("click", () => runCommand("workbench.action.share"));
  editors.contextItems.unshift(() =>
    editors.activeDoc && !editors.activeDoc.readOnly && isPython(editors.active)
      ? [
          { label: "Run Python File", key: "F5", run: () => runCommand("python.runFile") },
          { label: "Run Selection/Line in Python Terminal", key: "Shift+Enter", run: () => runCommand("python.execSelectionInTerminal") },
        ]
      : [],
  );
  editors.contextItems.push(() => (editors.activeDoc && !editors.activeDoc.readOnly ? [{ label: "Share…", run: () => runCommand("workbench.action.share") }] : []));
  registerCommand("actions.find", "Find", () => editors.openFind(), { key: "CtrlCmd+F", when: () => !!editors.activeDoc && !document.activeElement?.closest?.("#panel-terminal, .quick-input") });
  registerCommand("editor.action.revealDefinition", "Go to Definition", () => editors.activeDoc && goToDefinition());
  registerCommand("editor.action.goToReferences", "Find All References", () => editors.activeDoc && findReferences());
  registerCommand("editor.action.rename", "Rename Symbol", () => editors.activeDoc && renameSymbol());

  // Workspaces
  registerCommand("workbench.switchWorkspace", "Workspaces: Switch Workspace…", async () => {
    const list = await vfs.workspaces();
    const r = await quickPick({
      placeholder: "Select a workspace to open",
      items: [...list.map((w) => ({ label: w, description: w === vfs.ws ? "current" : "", icon: "folder", id: w })), { separator: true }, { label: "New Workspace…", icon: "add", id: "\u0000new" }],
    });
    if (!r) return;
    if (r.id === "\u0000new") return runCommand("workbench.newWorkspace");
    if (r.id !== vfs.ws) await switchWorkspace(r.id);
  });
  registerCommand("workbench.newWorkspace", "Workspaces: New Workspace…", async () => {
    const list = await vfs.workspaces();
    const name = await prompt({ placeholder: "Workspace name", prompt: "Name of the new project", validate: (v) => (!v.trim() ? "Please enter a name" : list.includes(v.trim()) ? "A workspace with this name already exists" : /[/\\]/.test(v) ? "Name cannot contain slashes" : null) });
    if (!name) return;
    await switchWorkspace(name.trim(), true);
  });
  registerCommand("workbench.deleteWorkspace", "Workspaces: Delete Workspace…", async () => {
    const list = (await vfs.workspaces()).filter((w) => w !== vfs.ws);
    if (!list.length) return notify("There are no other workspaces to delete (you cannot delete the open one).");
    const r = await quickPick({ placeholder: "Select a workspace to delete", items: list.map((w) => ({ label: w, icon: "trash", id: w })) });
    if (r && (await confirmDialog(`Delete workspace '${r.id}' and all its files? This cannot be undone.`, "Delete"))) await vfs.deleteWorkspace(r.id);
  });
  registerCommand("workbench.exportZip", "Workspaces: Export Project as .zip", () => {
    const files = {};
    for (const f of vfs.files()) files[f.path] = f.data ?? new TextEncoder().encode(f.content);
    const zip = zipSync(files, { level: 6 });
    const a = el("a", { href: URL.createObjectURL(new Blob([zip], { type: "application/zip" })), download: `${vfs.ws}.zip` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  });
  registerCommand("workbench.importZip", "Workspaces: Import Project from .zip…", () => {
    const input = el("input", { type: "file", accept: ".zip,application/zip" });
    input.addEventListener("change", async () => {
      const file = input.files[0];
      if (!file) return;
      const entries = unzipSync(new Uint8Array(await file.arrayBuffer()));
      const paths = Object.keys(entries).filter((p) => !p.endsWith("/") && !p.startsWith("__MACOSX") && !p.includes("/."));
      // strip a common top-level folder (zip of a folder)
      const tops = new Set(paths.map((p) => p.split("/")[0]));
      const strip = tops.size === 1 && paths.every((p) => p.includes("/")) ? [...tops][0].length + 1 : 0;
      const base = file.name.replace(/\.zip$/i, "");
      const list = await vfs.workspaces();
      let name = base;
      for (let i = 2; list.includes(name); i++) name = `${base} ${i}`;
      await switchWorkspace(name, true, true);
      for (const p of paths) {
        const data = entries[p];
        let text = null;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(data);
          if (text.includes("\u0000")) text = null;
        } catch {}
        vfs.write(normalize(p.slice(strip)), text ?? data);
      }
      notify(`Imported ${paths.length} files into workspace '${name}'.`);
    });
    input.click();
  });

  async function switchWorkspace(name, fresh = false, empty = false) {
    await editors.saveAll();
    await vfs.load(name);
    if (fresh && !vfs.nodes.size && !empty) vfs.write("main.py", 'print("Hello from ' + name.replace(/["\\]/g, "") + '!")\n');
    $("cc-label").textContent = name;
    python.restart();
    terminal.mode = "shell";
    terminal.write(`\r\n\x1b[90mOpened workspace ${name}\x1b[0m\r\n`);
    terminal.showPrompt();
    if (!editors.restoreTabs() && vfs.exists("main.py")) editors.open("main.py", { pin: true });
  }

  function cycleTab(d) {
    const tabs = editors.tabs;
    if (!tabs.length) return;
    const i = tabs.findIndex((t) => t.path === editors.active);
    editors.open(tabs[(i + d + tabs.length) % tabs.length].path);
  }

  /* ---------------- command palette ---------------- */
  const recent = () => state.get(`recent.${vfs.ws}`, []);
  editors.addEventListener("active", (e) => {
    if (!e.detail.path || e.detail.path.startsWith("lib:")) return;
    state.set(`recent.${vfs.ws}`, [e.detail.path, ...recent().filter((p) => p !== e.detail.path)].slice(0, 30));
  });
  const recentCommands = () => state.get("recentCommands", []);

  async function openPalette(prefix) {
    let symbols = null;
    let symbolsFor = null;
    const editorActions = () => [];
    const r = await quickPick({
      value: prefix,
      placeholder: "Search files by name (append : to go to line or @ to go to symbol)",
      filterText: (v) => (v.startsWith(">") ? v.slice(1).trim() : v.startsWith(":") || v.startsWith("@") ? v.slice(1).trim() : v.trim()),
      provider: async (v) => {
        if (v.startsWith(">")) {
          const seen = new Set();
          const cmds = [...allCommands(), ...editorActions()].filter((c) => !seen.has(c.title) && seen.add(c.title));
          const rec = recentCommands();
          cmds.sort((a, b) => {
            const ra = rec.indexOf(a.id);
            const rb = rec.indexOf(b.id);
            if (ra !== rb) return (ra < 0 ? 999 : ra) - (rb < 0 ? 999 : rb);
            return a.title.localeCompare(b.title);
          });
          return cmds.map((c) => ({ label: c.title, keybinding: prettyKey(c.key), id: c.id, run: c.run, description: rec.includes(c.id) && !v.slice(1).trim() ? "recently used" : "" }));
        }
        if (v.startsWith(":")) {
          if (!editors.activeDoc) return [{ label: "Open a text editor first to go to a line." }];
          const [ln, col] = v.slice(1).split(/[:,]/).map((n) => parseInt(n, 10));
          const pos = editors.cursor();
          return [{ label: ln ? `Go to line ${ln}${col ? `, character ${col}` : ""}` : `Current Line: ${pos.line}, Character: ${pos.col}. Type a line number between 1 and ${editors.lineCount()} to navigate to.`, goto: ln ? { line: ln, col: col || 1 } : null }];
        }
        if (v.startsWith("@")) {
          const d = editors.activeDoc;
          if (!d) return [{ label: "Open a text editor first to go to a symbol." }];
          const code = editors.text(editors.active);
          if (symbolsFor !== code) {
            symbolsFor = code;
            symbols = await lsp.request("symbols", { code, path: editors.active.startsWith("lib:") ? "lib.py" : editors.active }, false).catch(() => []);
          }
          return (symbols ?? []).map((s) => ({ label: s.name, description: s.container, icon: s.type === "class" ? "symbol-class" : s.type === "function" ? "symbol-method" : "symbol-variable", goto: { line: s.line, col: s.col } }));
        }
        const rec = recent();
        const files = vfs.files().map((f) => f.path);
        const q = v.trim();
        const items = files.map((p) => ({ label: basename(p), description: p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "", path: p, icon: "file" }));
        if (!q) {
          const recentItems = rec.filter((p) => files.includes(p)).map((p) => items.find((i) => i.path === p));
          const rest = items.filter((i) => !rec.includes(i.path));
          return [...recentItems.map((i) => ({ ...i, description: (i.description ? i.description + "  " : "") + "recently opened" })), ...rest];
        }
        return items.map((i) => ({ ...i, _full: fuzzyMatch(q, i.path) })).filter((i) => i._full || fuzzyMatch(q, i.label));
      },
      onAccept: (item, v) => {
        if (!item) return "keep";
        if (item.run) {
          state.set("recentCommands", [item.id, ...recentCommands().filter((c) => c !== item.id)].slice(0, 10));
          setTimeout(() => item.run(), 0);
        } else if (item.goto) {
          setTimeout(() => {
            editors.setCursor(item.goto.line, item.goto.col);
            editors.focus();
          }, 0);
        } else if (item.path) {
          editors.open(item.path, { pin: true });
        } else return "keep";
      },
    });
    return r;
  }

  installKeybindings({});
  window.__pycode = { editors, python, lsp, vfs, terminal, runBackup: backupAll, runRestore: () => restoreBackup() };

  /* ---------------- extra keys bar ---------------- */
  setupKeybar(terminal);

  /* ---------------- restore session ---------------- */
  if (!editors.restoreTabs()) {
    if (vfs.exists("main.py")) editors.open("main.py", { pin: true, focus: false });
  }
  const importShared = async () => {
    const shared = readShareLink();
    if (!shared) return;
    clearShareHash();
    const count = Object.keys(shared.files ?? {}).length;
    if (!count) return;
    const ok = await confirmDialog(`Open shared code '${shared.name}' (${count} file${count > 1 ? "s" : ""}) in a new workspace?`, "Open");
    if (!ok) return;
    const list = await vfs.workspaces();
    const base = `shared - ${String(shared.name).replace(/\.py$/, "").replace(/[/\\]/g, "") || "code"}`;
    let name = base;
    for (let i = 2; list.includes(name); i++) name = `${base} ${i}`;
    await switchWorkspace(name, true, true);
    for (const [p, c] of Object.entries(shared.files)) if (typeof c === "string") vfs.write(normalize(p), c);
    const open = shared.open && vfs.exists(shared.open) ? shared.open : Object.keys(shared.files)[0];
    editors.open(open, { pin: true });
  };
  window.addEventListener("hashchange", importShared);
  app.classList.remove("booting");
  importShared();
  setTimeout(() => terminal.refit(), 100);
  if (isSelfTest) selfTest();

  // save before the app goes to the background (iPadOS may kill it)
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      editors.saveAll();
      vfs.flush();
    }
  });
  window.addEventListener("pagehide", () => vfs.flush());
}

/* ---------------- on-screen keyboard helpers ---------------- */
function setupKeybar(terminal) {
  const bar = $("keybar");
  let lastFocus = "editor";
  editors.view.contentDOM.addEventListener("focus", () => (lastFocus = "editor"));
  $("panel-terminal").addEventListener("focusin", () => (lastFocus = "terminal"));

  const send = (kind, value) => {
    if (lastFocus === "terminal") {
      const seq = { left: "\x1b[D", right: "\x1b[C", up: "\x1b[A", down: "\x1b[B", tab: "\t", esc: "\x1b", home: "\x01", end: "\x05", ctrlc: "\x03" }[value];
      terminal.onData(kind === "text" ? value : seq ?? "");
      return;
    }
    if (!editors.activeDoc) return;
    if (kind === "text") {
      editors.focus();
      editors.insert(value);
    } else editors.key(value);
  };
  const keys = [
    ["Esc", "key", "esc", "wide"], ["Tab", "key", "tab", "wide"], ["⇤", "key", "outdent"],
    "|", ["←", "key", "left"], ["↓", "key", "down"], ["↑", "key", "up"], ["→", "key", "right"],
    "|", ["(", "text", "("], [")", "text", ")"], ["[", "text", "["], ["]", "text", "]"], ["{", "text", "{"], ["}", "text", "}"],
    [":", "text", ":"], ["=", "text", "="], ['"', "text", '"'], ["'", "text", "'"], ["_", "text", "_"], ["#", "text", "#"],
    ["<", "text", "<"], [">", "text", ">"], ["+", "text", "+"], ["-", "text", "-"], ["*", "text", "*"], ["/", "text", "/"],
    ["\\", "text", "\\"], ["|", "text", "|"], [",", "text", ","], [".", "text", "."],
    "|", ["Ctrl+C", "key", "ctrlc", "wide"], ["⌘/", "key", "comment", "wide"], ["⤺", "key", "undo"], ["⤻", "key", "redo"], ["Hints", "key", "suggest", "wide"],
    ["▶ Run", "run", "", "wide"],
  ];
  for (const k of keys) {
    if (k === "|") {
      bar.append(el("span", { class: "kb-sep" }));
      continue;
    }
    const [label, kind, value, cls] = k;
    const b = el("button", { class: cls ?? "" }, label);
    b.addEventListener("pointerdown", (e) => e.preventDefault()); // keep the keyboard open
    b.addEventListener("click", (e) => {
      e.preventDefault();
      if (kind === "run") return runCommand("python.runFile");
      send(kind, value);
    });
    bar.append(b);
  }
  $("sb-keys").addEventListener("click", () => runCommand("toggle.keybar"));

  const vv = window.visualViewport;
  const update = () => {
    const height = vv ? vv.height : innerHeight;
    const keyboardOpen = vv ? innerHeight - vv.height > 120 : false;
    const mode = settings.get("workbench.keybar");
    const show = mode === "always" || (mode === "auto" && keyboardOpen);
    bar.hidden = !show;
    app.classList.toggle("keybar-on", show);
    app.style.setProperty("--app-height", `${height}px`);
    app.style.top = vv ? `${vv.offsetTop}px` : "0";
  };
  vv?.addEventListener("resize", update);
  vv?.addEventListener("scroll", update);
  settings.onChange((k) => k === "workbench.keybar" && update());
  update();
}

boot().catch((e) => {
  console.error(e);
  document.body.append(el("pre", { style: { color: "#f88", padding: "20px", position: "fixed", inset: "0", zIndex: 999, background: "#181818", whiteSpace: "pre-wrap" } }, `PyCode failed to start:\n${e.stack ?? e}`));
});

/** Started by the iPad app with "-selftest 1" (CI on a simulator): checks Pyodide inside the app. */
async function selfTest() {
  const rt = python.local;
  const outText = [];
  for (const t of ["out", "err"]) rt.addEventListener(t, (e) => outText.push(e.detail.text));
  const timeout = (ms, what) => new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout: ${what}`)), ms));
  try {
    nativeLog("selftest: starting Pyodide");
    await Promise.race([rt.status === "off" || rt.status === "error" ? rt.start() : rt.ready, timeout(180000, "Pyodide start")]);
    nativeLog("selftest: Pyodide ready", rt.version, "isolated:", rt.isolated);
    await Promise.race([rt.replLine('import sys; print("PYODIDE_OK", sys.version.split()[0])'), timeout(60000, "print")]);
    await Promise.race([rt.replLine('import numpy; print("NUMPY_OK", numpy.__version__)'), timeout(180000, "numpy")]);
  } catch (e) {
    nativeLog("selftest: FAIL", e);
  }
  try {
    await Promise.race([rt.pip(["pyfiglet"]), timeout(180000, "Pyodide pip")]);
    await Promise.race([rt.replLine('import pyfiglet; print("PYODIDE_PIP_OK")'), timeout(60000, "pyfiglet")]);
  } catch (e) {
    nativeLog("selftest: Pyodide pip FAIL", e);
  }
  nativeLog("selftest: output:", outText.join(""));
  // native Python (the app's embedded server)
  const nat = python.remote;
  const natText = [];
  for (const t of ["out", "err", "info"]) nat.addEventListener(t, (e) => natText.push(e.detail.text));
  try {
    if (nat.status !== "ready") await Promise.race([new Promise((r) => nat.addEventListener("status", () => nat.status === "ready" && r())), timeout(30000, "native connect")]);
    await Promise.race([nat.pip(["six"]), timeout(180000, "native pip")]);
    vfs.write("selftest_native.py", 'import six, sys\nprint("NATIVE_PIP_OK", sys.platform, six.__version__)\n');
    await Promise.race([nat.run("selftest_native.py"), timeout(60000, "native run")]);
    vfs.delete?.("selftest_native.py");
  } catch (e) {
    nativeLog("selftest: native FAIL", e);
  }
  nativeLog("selftest: native output:", natText.join(""));
  nativeLog("selftest: done");
}
