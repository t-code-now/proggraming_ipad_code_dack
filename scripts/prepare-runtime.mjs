// Copies the Pyodide runtime into public/pyodide and vendors the pure-Python
// wheels needed offline (IntelliSense, linting, pip). Everything else is
// fetched from the Pyodide CDN on demand and then cached by the service worker.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "node_modules/pyodide");
const out = join(root, "public/pyodide");
const cache = join(root, ".wheel-cache");
mkdirSync(out, { recursive: true });
mkdirSync(cache, { recursive: true });

const version = JSON.parse(readFileSync(join(src, "package.json"), "utf8")).version;
const CDN = `https://cdn.jsdelivr.net/pyodide/v${version}/full/`;

for (const f of ["pyodide.mjs", "pyodide.asm.mjs", "pyodide.asm.wasm", "python_stdlib.zip"]) {
  copyFileSync(join(src, f), join(out, f));
}

const lock = JSON.parse(readFileSync(join(src, "pyodide-lock.json"), "utf8"));

// Pure-python packages bundled locally so the editor works fully offline.
const vendored = {
  jedi: lock.packages.jedi.version,
  parso: lock.packages.parso.version,
  micropip: lock.packages.micropip.version,
  pyflakes: "", // latest from PyPI
};
if (lock.packages.packaging) vendored.packaging = lock.packages.packaging.version;

function download(name, ver) {
  const meta = JSON.parse(
    execFileSync("curl", ["-sSfL", `https://pypi.org/pypi/${name}/${ver ? ver + "/" : ""}json`], { encoding: "utf8" }),
  );
  const whl = meta.urls.find((u) => u.filename.endsWith("-none-any.whl"));
  if (!whl) throw new Error(`no pure wheel for ${name} ${ver}`);
  const dest = join(cache, whl.filename);
  if (!existsSync(dest)) execFileSync("curl", ["-sSfL", "-o", dest, whl.url]);
  return whl.filename;
}

for (let [name, ver] of Object.entries(vendored)) {
  const file = download(name, ver);
  copyFileSync(join(cache, file), join(out, file));
  ver = file.split("-")[1];
  const sha256 = createHash("sha256").update(readFileSync(join(out, file))).digest("hex");
  const entry = lock.packages[name] ?? {
    name, version: ver, depends: [], imports: [name], install_dir: "site",
    package_type: "package", tool: {}, unvendored_tests: false,
  };
  Object.assign(entry, { file_name: file, sha256, version: ver });
  lock.packages[name] = entry;
}

// Every non-vendored package is loaded from the CDN by absolute URL.
for (const [name, pkg] of Object.entries(lock.packages)) {
  if (!(name in vendored) && !/^https?:/.test(pkg.file_name)) pkg.file_name = CDN + pkg.file_name;
}
writeFileSync(join(out, "pyodide-lock.json"), JSON.stringify(lock));
writeFileSync(join(out, "version.json"), JSON.stringify({ version, python: lock.info.python, cdn: CDN }));
console.log(`pyodide ${version} (Python ${lock.info.python}) ready; vendored: ${Object.keys(vendored).join(", ")}`);
