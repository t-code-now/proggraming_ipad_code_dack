import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import { readdirSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Base path: "/" locally, "/<repo>/" on GitHub Pages (set by the deploy workflow).
const base = process.env.BASE_PATH || "/";

// Writes the list of build files into the service worker so the whole app
// (editor + Python runtime) is cached for offline use on the iPad.
function precacheManifest() {
  return {
    name: "precache-manifest",
    apply: "build",
    closeBundle() {
      const dist = fileURLToPath(new URL("./dist", import.meta.url));
      const files = [];
      const walk = (d) => {
        for (const f of readdirSync(d)) {
          const p = join(d, f);
          if (statSync(p).isDirectory()) walk(p);
          else files.push(relative(dist, p).split("\\").join("/"));
        }
      };
      walk(dist);
      const list = files.filter((f) => f !== "sw.js" && !f.endsWith(".map"));
      const version = Date.now().toString(36);
      const sw = readFileSync(join(dist, "sw.js"), "utf8")
        .replace("self.__PRECACHE__", JSON.stringify(list))
        .replace("__VERSION__", version);
      writeFileSync(join(dist, "sw.js"), sw);
    },
  };
}

export default defineConfig({
  base,
  worker: { format: "es" },
  build: {
    target: "safari16",
    chunkSizeWarningLimit: 6000,
    assetsInlineLimit: 0,
    // index.html: PyCode (Safari / home screen); terminal.html: the iPad app (PyCode Terminal)
    rollupOptions: { input: { main: fileURLToPath(new URL("./index.html", import.meta.url)), terminal: fileURLToPath(new URL("./terminal.html", import.meta.url)) } },
  },
  server: {
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
  },
  preview: {
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
  },
  plugins: [precacheManifest()],
});
