// Sharing: iPad share sheet (AirDrop, WhatsApp, Mail…), share links that open the code in PyCode,
// copy code, and share a whole project as .zip.
import { deflateSync, inflateSync, strToU8, strFromU8, zipSync } from "fflate";
import { vfs, basename } from "./vfs.js";
import { quickPick, notify } from "./ui.js";

const toB64Url = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64Url = (str) => Uint8Array.from(atob(str.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

const appUrl = () => new URL(import.meta.env.BASE_URL, location.origin).href;

/** {name, files:{path: text}, open} -> https://…/#share=… */
export function makeShareLink(payload) {
  return `${appUrl()}#share=${toB64Url(deflateSync(strToU8(JSON.stringify(payload)), { level: 9 }))}`;
}

export function readShareLink() {
  const m = location.hash.match(/[#&]share=([A-Za-z0-9_-]+)/);
  if (!m) return null;
  try {
    return JSON.parse(strFromU8(inflateSync(fromB64Url(m[1]))));
  } catch {
    notify("This share link is damaged or incomplete.", { type: "error" });
    return null;
  }
}
export function clearShareHash() {
  history.replaceState(null, "", location.pathname + location.search);
}

function textFiles(paths) {
  const files = {};
  for (const p of paths) {
    const v = vfs.read(p);
    if (typeof v === "string") files[p] = v;
  }
  return files;
}

async function copy(text, what) {
  try {
    await navigator.clipboard.writeText(text);
    notify(`${what} copied to the clipboard.`);
  } catch {
    notify(`Could not access the clipboard. ${what}:\n${text.slice(0, 300)}`, { type: "warning", timeout: 15000 });
  }
}

async function shareSheet({ title, text, url, file }) {
  const data = { title };
  if (file && navigator.canShare?.({ files: [file] })) data.files = [file];
  else if (url) data.url = url;
  if (text && !data.files) data.text = text;
  if (!navigator.share) return false;
  try {
    await navigator.share(data);
  } catch (e) {
    if (e.name !== "AbortError") notify(`Sharing failed: ${e.message}`, { type: "error" });
  }
  return true;
}

export async function shareMenu(path, getText) {
  const hasFile = path && vfs.exists(path) && !vfs.isDir(path);
  const code = hasFile ? (getText?.(path) ?? vfs.read(path)) : null;
  const items = [];
  if (hasFile && typeof code === "string") {
    items.push(
      { id: "sheet-file", label: `Share ${basename(path)}…`, description: "AirDrop, WhatsApp, Mail, Messages, Files", icon: "share" },
      { id: "link-file", label: "Copy Link to This File", description: "anyone with the link can open and run it in PyCode", icon: "link" },
      { id: "copy-code", label: "Copy Code", icon: "copy" },
      { id: "copy-md", label: "Copy as Markdown Code Block", description: "for chats, forums and GitHub", icon: "markdown" },
      { separator: true },
    );
  }
  items.push(
    { id: "link-project", label: "Copy Link to Whole Project", description: `${vfs.ws} — all text files`, icon: "link" },
    { id: "sheet-project", label: "Share Project as .zip…", description: "share sheet / save to Files", icon: "file-zip" },
  );
  const pick = await quickPick({ placeholder: hasFile ? `Share ${path}` : `Share project ${vfs.ws}`, items });
  if (!pick) return;
  if (hasFile) vfs.write(path, code, { silent: true });

  switch (pick.id) {
    case "sheet-file": {
      const file = new File([code], basename(path), { type: "text/x-python" });
      const url = makeShareLink({ name: basename(path), files: { [basename(path)]: code }, open: basename(path) });
      if (!(await shareSheet({ title: basename(path), text: code, url, file }))) await copy(code, "Code");
      break;
    }
    case "link-file": {
      const url = makeShareLink({ name: basename(path), files: { [basename(path)]: code }, open: basename(path) });
      if (url.length > 60000) notify("This file is large; some apps may cut long links. Consider 'Share as .zip'.", { type: "warning" });
      await copy(url, "Link");
      break;
    }
    case "copy-code":
      await copy(code, "Code");
      break;
    case "copy-md":
      await copy("```python\n" + code.replace(/\n$/, "") + "\n```\n", "Markdown");
      break;
    case "link-project": {
      const files = textFiles(vfs.files().map((f) => f.path));
      const open = path && files[path] != null ? path : files["main.py"] != null ? "main.py" : Object.keys(files)[0];
      const url = makeShareLink({ name: vfs.ws, files, open });
      if (url.length > 60000) notify("The project is large; some apps may cut long links. Consider 'Share Project as .zip'.", { type: "warning" });
      await copy(url, "Project link");
      break;
    }
    case "sheet-project": {
      const files = {};
      for (const f of vfs.files()) files[f.path] = f.data ?? strToU8(f.content);
      const zip = new File([zipSync(files, { level: 6 })], `${vfs.ws}.zip`, { type: "application/zip" });
      if (!(await shareSheet({ title: `${vfs.ws}.zip`, file: zip }))) {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(zip);
        a.download = zip.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      }
      break;
    }
  }
}
