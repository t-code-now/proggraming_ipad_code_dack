// Keeps projects safe: asks iPadOS for persistent storage, and backs up / restores
// every workspace as one .zip (saved to the Files app / iCloud Drive via the share sheet).
import { zipSync, unzipSync, strToU8, strFromU8 } from "fflate";
import { vfs, normalize } from "./vfs.js";
import { notify, el } from "./ui.js";
import { state } from "./settings.js";

const MARKER = "pycode-backup.json";

export async function requestPersistentStorage() {
  if (!navigator.storage?.persist) return null;
  try {
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export async function storageInfo() {
  const persisted = navigator.storage?.persisted ? await navigator.storage.persisted().catch(() => false) : false;
  const est = navigator.storage?.estimate ? await navigator.storage.estimate().catch(() => ({})) : {};
  return { persisted, usage: est.usage ?? 0, quota: est.quota ?? 0 };
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;

export async function backupAll() {
  await vfs.flush();
  const workspaces = await vfs.workspaces();
  const files = {};
  let count = 0;
  for (const ws of workspaces) {
    for (const row of await vfs.readWorkspace(ws)) {
      if (row.type !== "file") continue;
      files[`${ws}/${row.path}`] = row.data ?? strToU8(row.content ?? "");
      count++;
    }
  }
  files[MARKER] = strToU8(JSON.stringify({ app: "PyCode", version: 1, created: new Date().toISOString(), workspaces }, null, 2));
  const stamp = new Date().toISOString().slice(0, 16).replace("T", "_").replace(":", "-");
  const file = new File([zipSync(files, { level: 6 })], `PyCode-backup_${stamp}.zip`, { type: "application/zip" });
  let shared = false;
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: file.name });
      shared = true;
    } catch (e) {
      if (e.name === "AbortError") return false;
    }
  }
  if (!shared) {
    const a = el("a", { href: URL.createObjectURL(file), download: file.name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 20000);
  }
  state.set("lastBackup", { at: Date.now(), changes: changeCounter() });
  notify(`Backed up ${workspaces.length} workspace${workspaces.length > 1 ? "s" : ""} (${count} files). Choose "Save to Files" to keep it in iCloud Drive.`);
  return true;
}

/** Restores a backup zip (all workspaces) or imports a plain project zip. */
export async function restoreBackup(onDone) {
  const input = el("input", { type: "file", accept: ".zip,application/zip" });
  input.addEventListener("change", async () => {
    const f = input.files[0];
    if (!f) return;
    const entries = unzipSync(new Uint8Array(await f.arrayBuffer()));
    if (!entries[MARKER]) return notify("This is not a PyCode backup. To import a single project use 'Import Project (.zip)'.", { type: "warning" });
    const byWs = new Map();
    for (const [p, data] of Object.entries(entries)) {
      if (p === MARKER || p.endsWith("/")) continue;
      const i = p.indexOf("/");
      if (i < 0) continue;
      const ws = p.slice(0, i);
      let value = data;
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
        if (!text.includes("\u0000")) value = text;
      } catch {}
      if (!byWs.has(ws)) byWs.set(ws, []);
      byWs.get(ws).push({ path: normalize(p.slice(i + 1)), value });
    }
    let n = 0;
    for (const [ws, files] of byWs) {
      await vfs.writeWorkspace(ws, files);
      n += files.length;
    }
    notify(`Restored ${byWs.size} workspace${byWs.size > 1 ? "s" : ""} (${n} files). Existing files with the same name were replaced.`);
    onDone?.();
  });
  input.click();
}

let changes = state.get("changeCounter", 0);
function changeCounter() {
  return changes;
}
/** Tracks edits and reminds to back up once a week when there are unsaved-to-Files changes. */
export function installBackupReminder() {
  let t;
  vfs.addEventListener("change", () => {
    changes++;
    clearTimeout(t);
    t = setTimeout(() => state.set("changeCounter", changes), 2000);
  });
  setTimeout(() => {
    const last = state.get("lastBackup", null);
    const week = 7 * 24 * 3600 * 1000;
    const since = last ? Date.now() - last.at : Infinity;
    const dirty = !last || changes - last.changes > 20;
    const snoozed = state.get("backupSnooze", 0) > Date.now();
    if (dirty && since > week && !snoozed && vfs.files().length > 4) {
      notify("Your projects live on this iPad only. Back them up to the Files app / iCloud Drive?", {
        type: "info",
        timeout: 0,
        actions: [
          { label: "Back Up Now", run: () => backupAll() },
          { label: "Later", run: () => state.set("backupSnooze", Date.now() + 3 * 24 * 3600 * 1000) },
        ],
      });
    }
  }, 15000);
}

export async function showStorage() {
  const info = await storageInfo();
  notify(
    `Projects are stored on this iPad (inside PyCode). ${info.persisted ? "Storage is persistent: iPadOS will not clear it automatically." : "Storage is not marked persistent yet — install PyCode to the Home Screen and keep backups."} Using ${mb(info.usage)}${info.quota ? ` of ${mb(info.quota)}` : ""}.`,
    { timeout: 12000, actions: [{ label: "Back Up Now", run: () => backupAll() }] },
  );
}
