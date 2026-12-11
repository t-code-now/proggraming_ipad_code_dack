// Registers the offline service worker. The worker also adds the COOP/COEP headers that
// make the page "cross-origin isolated", which enables SharedArrayBuffer for input() / Stop.
// Returns true when the page is about to reload to become isolated.
export async function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || !import.meta.env.PROD) return false;
  try {
    const reg = await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL });
    reg.addEventListener("updatefound", () => {
      const w = reg.installing;
      w?.addEventListener("statechange", () => {
        if (w.state === "activated" && navigator.serviceWorker.controller) {
          window.dispatchEvent(new CustomEvent("pycode-update"));
        }
      });
    });
    if (self.crossOriginIsolated) {
      sessionStorage.removeItem("pycode.coiReload");
      return false;
    }
    await navigator.serviceWorker.ready;
    if (!sessionStorage.getItem("pycode.coiReload")) {
      sessionStorage.setItem("pycode.coiReload", "1");
      if (!navigator.serviceWorker.controller) {
        await new Promise((r) => {
          navigator.serviceWorker.addEventListener("controllerchange", r, { once: true });
          setTimeout(r, 3000);
        });
      }
      location.reload();
      return true;
    }
  } catch (e) {
    console.warn("Service worker registration failed", e);
  }
  return false;
}
