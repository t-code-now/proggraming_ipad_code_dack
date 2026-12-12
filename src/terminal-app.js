// PyCode Terminal (the iPad app): a full-screen terminal on the paired computer.
import "@vscode/codicons/dist/codicon.css";
import "./styles.css";
import { PtyView } from "./pty-view.js";
import { normalizeServerUrl, tokenFromLink } from "./pairing.js";

const KEY = "pyterm.computer";
const load = () => {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "null");
  } catch {
    return null;
  }
};
let config = load();

const view = new PtyView(() => config, {
  standalone: true,
  onHello: (hello) => {
    config = { ...config, lan: hello.lan };
    localStorage.setItem(KEY, JSON.stringify(config));
  },
  onSettings: () => showPairing(true),
});

const $ = (id) => document.getElementById(id);
function showPairing(canCancel) {
  view.hide();
  $("pairing").hidden = false;
  $("pair-cancel").hidden = !canCancel;
  $("pair-error").hidden = true;
  $("pair-link").value = "";
  setTimeout(() => $("pair-link").focus(), 50);
}
function showTerminal() {
  $("pairing").hidden = true;
  view.show();
}

$("pair-connect").addEventListener("click", () => {
  const text = $("pair-link").value.trim();
  try {
    const url = normalizeServerUrl(text);
    const token = tokenFromLink(text);
    if (!token) throw new Error("the link has no token. Copy the whole link the server printed (it ends with &token=…)");
    config = { url, token };
    localStorage.setItem(KEY, JSON.stringify(config));
    showTerminal();
    view.connect();
  } catch (e) {
    $("pair-error").textContent = `Could not use this link: ${e.message}`;
    $("pair-error").hidden = false;
  }
});
$("pair-cancel").addEventListener("click", showTerminal);

// ?pair=<link>: pair from a link (CI passes one); ?selftest=1: type a command and report the output
const params = new URLSearchParams(location.search);
const report = (text) => fetch("/__log", { method: "POST", body: text }).catch(() => {});
if (params.get("pair")) {
  const text = params.get("pair");
  config = { url: normalizeServerUrl(text), token: tokenFromLink(text) };
  localStorage.setItem(KEY, JSON.stringify(config));
}
if (params.get("selftest") === "1") {
  const started = Date.now();
  const timer = setInterval(() => {
    const screen = document.querySelector("#ptyview .xterm-rows")?.innerText ?? "";
    const via = document.querySelector(".pty-via")?.textContent ?? "";
    if (view.ws?.readyState === WebSocket.OPEN && !view.typed && Date.now() - started > 3000) {
      view.typed = true;
      view.send("echo TERMINAL_SELFTEST_$((6*7))\r");
    }
    if (screen.includes("TERMINAL_SELFTEST_42") || Date.now() - started > 60000) {
      clearInterval(timer);
      report(`terminal selftest: via=${via} ok=${screen.includes("TERMINAL_SELFTEST_42")}\n${screen.trim()}`);
    }
  }, 500);
}

if (config) showTerminal();
else showPairing(false);
