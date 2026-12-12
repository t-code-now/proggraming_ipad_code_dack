// Running inside the native iPad app? The app opens http://127.0.0.1:<port>/?native=<token>
// and runs Python natively behind the same WebSocket protocol as "run on computer".
const params = new URLSearchParams(location.search);
const fromUrl = params.get("native");
if (fromUrl) sessionStorage.setItem("pycode.native", fromUrl);
export const NATIVE_TOKEN = fromUrl || sessionStorage.getItem("pycode.native") || null;
export const isNativeApp = !!NATIVE_TOKEN;
export const NATIVE_URL = `ws://${location.host}`;
export const isSelfTest = isNativeApp && params.get("selftest") === "1";

/** Diagnostics: in the app, errors are written to Documents/.pycode-web.log by the embedded server. */
export function nativeLog(...parts) {
  if (!isNativeApp) return;
  const text = parts.map((p) => (p instanceof Error ? `${p.name}: ${p.message}\n${p.stack ?? ""}` : typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  try {
    fetch("/__log", { method: "POST", body: text, keepalive: true }).catch(() => {});
  } catch {}
}

if (isNativeApp) {
  addEventListener("error", (e) => nativeLog("window error:", e.message, `${e.filename}:${e.lineno}:${e.colno}`, e.error ?? ""));
  addEventListener("unhandledrejection", (e) => nativeLog("unhandled rejection:", e.reason ?? ""));
  nativeLog(`start: ${navigator.userAgent} crossOriginIsolated=${self.crossOriginIsolated} SAB=${typeof SharedArrayBuffer !== "undefined"}`);
}
