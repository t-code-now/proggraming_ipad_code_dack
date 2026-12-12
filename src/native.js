// Running inside the native iPad app? The app opens http://127.0.0.1:<port>/?native=<token>
// and runs Python natively behind the same WebSocket protocol as "run on computer".
const params = new URLSearchParams(location.search);
const fromUrl = params.get("native");
if (fromUrl) sessionStorage.setItem("pycode.native", fromUrl);
export const NATIVE_TOKEN = fromUrl || sessionStorage.getItem("pycode.native") || null;
export const isNativeApp = !!NATIVE_TOKEN;
export const NATIVE_URL = `ws://${location.host}`;
