// Shared loader for the Pyodide runtime used by both workers.
// The runtime lives in /pyodide (copied there by scripts/prepare-runtime.mjs).

export const PYODIDE_BASE = new URL(`${import.meta.env.BASE_URL}pyodide/`, self.location.origin).href;
export const PROJECT_DIR = "/home/pyodide/project";

export async function bootPyodide(extra = {}) {
  const { loadPyodide } = await import(/* @vite-ignore */ `${PYODIDE_BASE}pyodide.mjs`);
  const py = await loadPyodide({
    indexURL: PYODIDE_BASE,
    lockFileURL: `${PYODIDE_BASE}pyodide-lock.json`,
    packageBaseUrl: PYODIDE_BASE,
    env: { HOME: "/home/pyodide", PYTHONUNBUFFERED: "1", MPLBACKEND: "module://ipadcode_backend" },
    ...extra,
  });
  py.FS.mkdirTree(PROJECT_DIR);
  return py;
}

/** Mirror project files into the Emscripten FS. files: [{path, content|data}] */
export function writeProjectFiles(py, files, { prune = true, keep = null } = {}) {
  const wanted = new Set((keep ?? []).map((p) => `${PROJECT_DIR}/${p}`));
  for (const f of files) {
    const full = `${PROJECT_DIR}/${f.path}`;
    wanted.add(full);
    py.FS.mkdirTree(full.slice(0, full.lastIndexOf("/")));
    const value = f.data ?? f.content ?? "";
    let same = false;
    try {
      const cur = py.FS.readFile(full, typeof value === "string" ? { encoding: "utf8" } : {});
      same = typeof value === "string" ? cur === value : cur.length === value.length && cur.every((b, i) => b === value[i]);
    } catch {}
    if (!same) py.FS.writeFile(full, value);
  }
  if (!prune) return;
  const walk = (dir) => {
    for (const name of py.FS.readdir(dir)) {
      if (name === "." || name === ".." || name === "__pycache__") continue;
      const full = `${dir}/${name}`;
      const st = py.FS.stat(full);
      if (py.FS.isDir(st.mode)) walk(full);
      else if (!wanted.has(full)) py.FS.unlink(full);
    }
  };
  walk(PROJECT_DIR);
}
