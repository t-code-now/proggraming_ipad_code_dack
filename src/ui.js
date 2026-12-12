// Workbench widgets: command registry + keybindings, quick input, context menu, notifications.
const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform) || navigator.userAgent.includes("Mac");

export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "style" && typeof v === "object") Object.assign(e.style, v);
    else if (k === "html") e.innerHTML = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(c));
  return e;
}
export const icon = (name, extra = "") => el("i", { class: `codicon codicon-${name} ${extra}` });
export const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/* ---------------- Commands & keybindings ---------------- */
const commands = new Map();
const bindings = []; // {key: normalized, id, when}

export function registerCommand(id, title, run, { key, category, when, palette = true } = {}) {
  commands.set(id, { id, title, run, category, palette, key });
  if (key) for (const k of [].concat(key)) bindings.push({ key: normKey(k), id, when });
}
export function runCommand(id, ...args) {
  const c = commands.get(id);
  if (!c) return console.warn("unknown command", id);
  return c.run(...args);
}
export function allCommands() {
  return [...commands.values()].filter((c) => c.palette);
}
function normKey(k) {
  // "CtrlCmd+Shift+P" -> "meta+shift+p" on iPad/Mac, "ctrl+shift+p" elsewhere
  return k
    .toLowerCase()
    .split("+")
    .map((p) => (p === "ctrlcmd" ? (isMac ? "meta" : "ctrl") : p))
    .sort()
    .join("+");
}
function eventKey(e) {
  const parts = [];
  if (e.ctrlKey) parts.push("ctrl");
  if (e.metaKey) parts.push("meta");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  let k = e.key.toLowerCase();
  if (e.code?.startsWith("Key")) k = e.code.slice(3).toLowerCase();
  else if (e.code?.startsWith("Digit")) k = e.code.slice(5);
  else if (e.code === "Backquote") k = "`";
  else if (e.code === "Comma") k = ",";
  else if (e.code === "Minus") k = "-";
  else if (e.code === "Equal") k = "=";
  else if (e.code === "Backslash") k = "\\";
  else if (k === " ") k = "space";
  parts.push(k);
  return parts.sort().join("+");
}
export function prettyKey(k) {
  if (!k) return "";
  const k0 = [].concat(k)[0];
  const map = isMac
    ? { ctrlcmd: "⌘", shift: "⇧", alt: "⌥", ctrl: "⌃", enter: "↵", escape: "Esc" }
    : { ctrlcmd: "Ctrl+", shift: "Shift+", alt: "Alt+", ctrl: "Ctrl+", enter: "Enter", escape: "Esc" };
  return k0
    .split("+")
    .map((p) => map[p.toLowerCase()] ?? (p.length === 1 ? p.toUpperCase() : p))
    .join("");
}
export function installKeybindings(context) {
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing) return;
      if (document.body.classList.contains("pty-open")) return; // every key goes to the computer terminal (nvim)
      const k = eventKey(e);
      const hit = bindings.find((b) => b.key === k && (!b.when || b.when(context, e)));
      if (hit) {
        e.preventDefault();
        e.stopPropagation();
        runCommand(hit.id);
      }
    },
    true,
  );
}

/* ---------------- Quick input ---------------- */
const qi = { root: null, input: null, list: null, items: [], active: 0, opts: null, resolve: null, filtered: [] };

export function fuzzyMatch(query, text) {
  if (!query) return { score: 0, hits: [] };
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const idx = t.indexOf(q);
  if (idx >= 0) return { score: 1000 - idx - t.length * 0.01, hits: [...Array(q.length)].map((_, i) => idx + i) };
  let ti = 0;
  const hits = [];
  for (const ch of q) {
    ti = t.indexOf(ch, ti);
    if (ti < 0) return null;
    hits.push(ti++);
  }
  let score = 100 - (hits[hits.length - 1] - hits[0]) - t.length * 0.01;
  return { score, hits };
}
function highlight(text, hits) {
  if (!hits?.length) return escapeHtml(text);
  const set = new Set(hits);
  let out = "";
  for (let i = 0; i < text.length; i++) out += set.has(i) ? `<b>${escapeHtml(text[i])}</b>` : escapeHtml(text[i]);
  return out;
}

/**
 * Shows the quick input. opts: {placeholder, value, items | provider(value)->items, onAccept(item, value), onChange(value), matchOn}
 * item: {label, description, detail, icon, keybinding, separator}
 */
export function quickPick(opts) {
  qi.opts = opts;
  qi.root ??= document.getElementById("quickinput");
  qi.input ??= document.getElementById("qi-input");
  qi.list ??= document.getElementById("qi-list");
  qi.root.hidden = false;
  qi.input.placeholder = opts.placeholder ?? "";
  qi.input.value = opts.value ?? "";
  qi.prevFocus = document.activeElement;
  refreshQuickPick();
  requestAnimationFrame(() => {
    qi.input.focus();
    if (opts.selectRange) qi.input.setSelectionRange(...opts.selectRange);
  });
  return new Promise((r) => (qi.resolve = r));
}
export function closeQuickPick(result) {
  if (!qi.root || qi.root.hidden) return;
  qi.root.hidden = true;
  const r = qi.resolve;
  qi.resolve = null;
  r?.(result);
  if (result === undefined) qi.opts?.onCancel?.();
  if (!qi.opts?.keepFocus) qi.prevFocus?.focus?.();
}
export function refreshQuickPick() {
  const value = qi.input.value;
  qi.opts.onChange?.(value);
  if (!qi.root || qi.root.hidden) return;
  const source = qi.opts.provider ? qi.opts.provider(value) : qi.opts.items;
  Promise.resolve(source).then((items) => {
    if (qi.input.value !== value) return;
    const query = qi.opts.provider ? (qi.opts.filterText?.(value) ?? null) : value;
    let filtered = items;
    if (query) {
      filtered = items
        .filter((i) => !i.separator)
        .map((i) => ({ i, m: fuzzyMatch(query, i.label) ?? (i.description && fuzzyMatch(query, i.description) ? { score: -50, hits: [] } : null) }))
        .filter((x) => x.m)
        .sort((a, b) => b.m.score - a.m.score)
        .map((x) => ({ ...x.i, hits: x.m.hits }));
    }
    qi.filtered = filtered;
    qi.active = filtered.findIndex((i) => !i.separator);
    renderQuickPick();
  });
}
function renderQuickPick() {
  qi.list.innerHTML = "";
  if (!qi.filtered.length) {
    qi.list.append(el("div", { class: "qi-empty" }, qi.opts.emptyText ?? "No matching results"));
    return;
  }
  qi.filtered.slice(0, 300).forEach((item, idx) => {
    if (item.separator) return qi.list.append(el("div", { class: "qi-sep" }));
    const row = el(
      "div",
      { class: `qi-item${idx === qi.active ? " active" : ""}`, role: "option" },
      item.icon ? icon(item.icon, item.iconClass ?? "") : null,
      el("span", { class: "qi-label", html: highlight(item.label, item.hits) }),
      item.description ? el("span", { class: "qi-desc" }, item.description) : null,
      item.keybinding ? el("span", { class: "qi-kb" }, el("kbd", {}, item.keybinding)) : null,
    );
    row.addEventListener("pointerdown", (e) => e.preventDefault());
    row.addEventListener("click", () => accept(idx));
    qi.list.append(row);
  });
  qi.list.querySelector(".active")?.scrollIntoView({ block: "nearest" });
}
function accept(idx = qi.active) {
  const item = qi.filtered[idx];
  const value = qi.input.value;
  const keep = qi.opts.onAccept?.(item, value);
  if (keep === "keep") return;
  closeQuickPick(item ?? null);
}
export function initQuickInput() {
  const input = document.getElementById("qi-input");
  input.addEventListener("input", refreshQuickPick);
  input.addEventListener("keydown", (e) => {
    const n = qi.filtered.length;
    const move = (d) => {
      if (!n) return;
      let i = qi.active;
      do i = (i + d + n) % n;
      while (qi.filtered[i]?.separator);
      qi.active = i;
      renderQuickPick();
    };
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) (e.preventDefault(), move(1));
    else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) (e.preventDefault(), move(-1));
    else if (e.key === "Enter") (e.preventDefault(), accept());
    else if (e.key === "Escape") (e.preventDefault(), closeQuickPick());
    e.stopPropagation();
  });
  document.getElementById("quickinput").addEventListener("pointerdown", (e) => {
    if (e.target.id === "quickinput") closeQuickPick();
  });
}
/** Single-line text prompt (rename, new file, …). Resolves to string or null. */
export function prompt({ placeholder, value = "", prompt: hint, validate, select }) {
  return new Promise((resolve) => {
    let current = value;
    quickPick({
      placeholder,
      value,
      selectRange: select,
      provider: (v) => {
        current = v;
        const err = validate?.(v);
        return [{ label: err || hint || "Press Enter to confirm or Escape to cancel", icon: err ? "error" : "info", iconClass: err ? "err" : "" }];
      },
      onAccept: () => {
        if (validate?.(current)) return "keep";
      },
    }).then((r) => resolve(r === undefined || r === null ? (r === null ? current : null) : current));
  });
}
export async function confirmDialog(message, okLabel = "OK") {
  const r = await quickPick({
    placeholder: message,
    items: [
      { label: okLabel, icon: "check", id: "ok" },
      { label: "Cancel", icon: "close", id: "cancel" },
    ],
  });
  return r?.id === "ok";
}

/* ---------------- Context menu ---------------- */
export function contextMenu(x, y, items) {
  const m = document.getElementById("contextmenu");
  m.innerHTML = "";
  for (const it of items) {
    if (!it) continue;
    if (it === "-") {
      m.append(el("div", { class: "cm-sep" }));
      continue;
    }
    const b = el("button", { class: `cm-item${it.danger ? " danger" : ""}` }, it.label, it.key ? el("span", { class: "cm-kb" }, prettyKey(it.key)) : null);
    b.addEventListener("click", () => {
      hideContextMenu();
      it.run();
    });
    m.append(b);
  }
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  m.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
}
export function hideContextMenu() {
  document.getElementById("contextmenu").hidden = true;
}
document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest?.("#contextmenu")) hideContextMenu();
});
/** Right click / two-finger tap / long-press support for touch screens. */
export function onContextMenu(target, handler) {
  target.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    handler(e, e.clientX, e.clientY);
  });
  let timer = null;
  let start = null;
  target.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") return;
    start = { x: e.clientX, y: e.clientY, e };
    timer = setTimeout(() => {
      timer = null;
      handler(start.e, start.x, start.y);
      target.dataset.longpress = "1";
    }, 500);
  });
  const cancel = (e) => {
    if (timer && start && e.type === "pointermove" && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 8) return;
    clearTimeout(timer);
    timer = null;
  };
  target.addEventListener("pointermove", cancel);
  target.addEventListener("pointerup", cancel);
  target.addEventListener("pointercancel", cancel);
  target.addEventListener(
    "click",
    (e) => {
      if (target.dataset.longpress) {
        delete target.dataset.longpress;
        e.stopPropagation();
        e.preventDefault();
      }
    },
    true,
  );
}

/* ---------------- Notifications ---------------- */
export function notify(message, { type = "info", actions = [], timeout = 5000 } = {}) {
  const box = el(
    "div",
    { class: "toast" },
    icon(type),
    el(
      "div",
      { class: "toast-msg" },
      message,
      actions.length
        ? el(
            "div",
            { class: "toast-actions" },
            actions.map((a, i) =>
              el("button", { class: `btn${i ? " secondary" : ""}`, onclick: () => (box.remove(), a.run()) }, a.label),
            ),
          )
        : null,
    ),
    el("button", { class: "tb-btn", onclick: () => box.remove() }, icon("close")),
  );
  document.getElementById("notifications").append(box);
  if (timeout) setTimeout(() => box.remove(), timeout);
  return box;
}

/* ---------------- File icons ---------------- */
const ICONS = {
  py: ["python", "#3b8eea"], pyi: ["python", "#3b8eea"], md: ["markdown", "#519aba"], json: ["json", "#cbcb41"],
  txt: ["file", "#9d9d9d"], csv: ["table", "#89d185"], tsv: ["table", "#89d185"], html: ["code", "#e37933"],
  css: ["symbol-color", "#519aba"], js: ["symbol-misc", "#cbcb41"], png: ["file-media", "#a074c4"],
  jpg: ["file-media", "#a074c4"], jpeg: ["file-media", "#a074c4"], gif: ["file-media", "#a074c4"],
  svg: ["file-media", "#ffb13b"], toml: ["settings", "#9d9d9d"], cfg: ["settings", "#9d9d9d"], ini: ["settings", "#9d9d9d"],
  yml: ["settings", "#cb4b16"], yaml: ["settings", "#cb4b16"], zip: ["file-zip", "#9d9d9d"],
};
export function fileIcon(path, isDir = false, open = false) {
  if (isDir) return el("i", { class: `codicon codicon-${open ? "folder-opened" : "folder"} file-icon`, style: { color: "#c09553" } });
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const name = path.slice(path.lastIndexOf("/") + 1);
  const [ic, color] = name === "requirements.txt" ? ["checklist", "#cbcb41"] : (ICONS[ext] ?? ["file", "#9d9d9d"]);
  return el("i", { class: `codicon codicon-${ic} file-icon`, style: { color } });
}
