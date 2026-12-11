// Connects Monaco to the Jedi/pyflakes worker: completion, hover, signature help,
// go to definition, references, highlights, rename, outline, diagnostics and formatting.
import LspWorker from "./lsp.worker.js?worker";
import { monaco, editors, pathFor } from "../editor/editor.js";
import { vfs } from "../vfs.js";
import { settings } from "../settings.js";

const K = monaco.languages.CompletionItemKind;
const KIND = {
  module: K.Module, class: K.Class, instance: K.Variable, function: K.Function, param: K.Variable,
  path: K.File, keyword: K.Keyword, property: K.Property, statement: K.Variable,
};
const SYMBOL = { class: monaco.languages.SymbolKind.Class, function: monaco.languages.SymbolKind.Function, statement: monaco.languages.SymbolKind.Variable };

class LspClient extends EventTarget {
  constructor() {
    super();
    this.seq = 0;
    this.calls = new Map();
    this.ready = null;
  }

  start() {
    this.worker = new LspWorker({ name: "python-language-server" });
    this.worker.onmessage = (e) => {
      const { id, result, error, cancelled } = e.data;
      const c = this.calls.get(id);
      if (!c) return;
      this.calls.delete(id);
      if (error) c.reject(new Error(error));
      else c.resolve(cancelled ? null : result);
    };
    this.ready = this.call("init").then(() => {
      this.dispatchEvent(new Event("ready"));
      this.syncFiles();
    });
    return this.ready;
  }

  call(method, params, cancellable = false) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.worker.postMessage({ id, method, params, cancellable });
    });
  }
  async request(method, params, cancellable = true) {
    await this.ready;
    return this.call(method, params, cancellable);
  }

  /** Other project files are written into the worker FS so imports between modules resolve. */
  syncFiles() {
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      const files = vfs
        .files()
        .filter((f) => typeof f.content === "string" && /\.(py|pyi|txt|json|csv)$/.test(f.path))
        .map((f) => {
          const m = monaco.editor.getModel(monaco.Uri.from({ scheme: "file", path: "/" + f.path }));
          return { path: f.path, content: m ? m.getValue() : f.content };
        });
      this.request("sync", { files }, false).catch(() => {});
    }, 300);
  }
}

export const lsp = new LspClient();

function args(model, position) {
  return { code: model.getValue(), path: pathFor(model.uri), line: position.lineNumber, col: position.column - 1 };
}

function markdownDoc(doc, signature) {
  const parts = [];
  if (signature) parts.push({ value: "```python\n" + signature + "\n```" });
  if (doc?.trim()) parts.push({ value: doc.replace(/\n/g, "  \n").replace(/([*_`#<>])/g, "\\$1") });
  return parts;
}

function toLocations(list) {
  return (list ?? [])
    .filter((l) => l.path != null)
    .map((l) => ({
      uri: monaco.Uri.from({ scheme: "file", path: "/" + l.path }),
      range: new monaco.Range(l.line, l.col, l.line, l.col + l.len),
    }));
}

export function installPythonLanguageFeatures() {
  lsp.start();

  monaco.languages.registerCompletionItemProvider("python", {
    triggerCharacters: [".", "(", "[", '"', "'", ",", " "],
    async provideCompletionItems(model, position, ctx) {
      const lineText = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
      if (ctx.triggerCharacter === " " && !/\b(import|from)\s+[\w.]*$|\bimport\s+$/.test(lineText)) return { suggestions: [] };
      if (/#/.test(lineText.replace(/(["']).*?\1/g, ""))) return { suggestions: [] };
      const a = args(model, position);
      const list = await lsp.request("complete", a).catch(() => null);
      if (!list) return { suggestions: [], incomplete: true };
      const word = model.getWordUntilPosition(position);
      const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
      return {
        suggestions: list.map((c, i) => ({
          label: c.name,
          kind: KIND[c.type] ?? K.Text,
          insertText: c.name,
          range,
          detail: c.type === "module" ? "module" : c.module ? c.module : c.type,
          sortText: (c.name.startsWith("__") ? "z" : c.name.startsWith("_") ? "y" : "a") + String(i).padStart(4, "0"),
          _resolve: { ...a, name: c.name },
        })),
      };
    },
    async resolveCompletionItem(item) {
      if (!item._resolve) return item;
      const r = await lsp.request("resolve", item._resolve, false).catch(() => null);
      if (r) {
        item.detail = r.detail;
        if (r.doc) item.documentation = { value: r.doc.replace(/([*_`#<>])/g, "\\$1").replace(/\n/g, "  \n") };
      }
      return item;
    },
  });

  monaco.languages.registerHoverProvider("python", {
    async provideHover(model, position) {
      const word = model.getWordAtPosition(position);
      if (!word) return null;
      const h = await lsp.request("hover", args(model, position)).catch(() => null);
      if (!h) return null;
      const label = { function: "(function)", class: "(class)", module: "(module)", param: "(parameter)", variable: "(variable)", instance: "(variable)", keyword: "(keyword)" }[h.kind] ?? "";
      return {
        range: new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn),
        contents: markdownDoc(h.doc, `${label} ${h.head}`.trim()),
      };
    },
  });

  monaco.languages.registerSignatureHelpProvider("python", {
    signatureHelpTriggerCharacters: ["(", ","],
    signatureHelpRetriggerCharacters: [","],
    async provideSignatureHelp(model, position) {
      const sigs = await lsp.request("signatures", args(model, position)).catch(() => null);
      if (!sigs?.length) return null;
      return {
        value: {
          signatures: sigs.map((s) => ({
            label: s.label,
            documentation: s.doc ? { value: s.doc } : undefined,
            parameters: s.params.map((p) => ({ label: p })),
          })),
          activeSignature: 0,
          activeParameter: Math.max(0, sigs[0].index ?? 0),
        },
        dispose() {},
      };
    },
  });

  monaco.languages.registerDefinitionProvider("python", {
    async provideDefinition(model, position) {
      const defs = await lsp.request("definition", args(model, position), false).catch(() => null);
      if (!defs?.length) return null;
      const local = toLocations(defs);
      if (local.length) return local;
      // definition inside the standard library / an installed package: open read-only
      const d = defs[0];
      if (!d.module) return null;
      const uri = monaco.Uri.from({ scheme: "pylib", path: d.module });
      if (!monaco.editor.getModel(uri)) {
        const text = await lsp.request("readModule", { path: d.module }, false).catch(() => null);
        if (text == null) return null;
        monaco.editor.createModel(text, "python", uri);
      }
      return [{ uri, range: new monaco.Range(d.line, d.col, d.line, d.col + d.len) }];
    },
  });

  monaco.languages.registerReferenceProvider("python", {
    async provideReferences(model, position) {
      return toLocations(await lsp.request("references", args(model, position), false).catch(() => []));
    },
  });

  monaco.languages.registerDocumentHighlightProvider("python", {
    async provideDocumentHighlights(model, position) {
      const word = model.getWordAtPosition(position);
      if (!word) return [];
      const list = await lsp.request("highlights", args(model, position)).catch(() => null);
      const p = pathFor(model.uri);
      return (list ?? []).filter((l) => l.path === p).map((l) => ({ range: new monaco.Range(l.line, l.col, l.line, l.col + l.len), kind: 1 }));
    },
  });

  monaco.languages.registerRenameProvider("python", {
    async provideRenameEdits(model, position, newName) {
      await editors.saveAll();
      const edits = await lsp.request("rename", { ...args(model, position), newName }, false);
      return {
        edits: edits.map((e) => {
          const uri = monaco.Uri.from({ scheme: "file", path: "/" + e.path });
          const m = monaco.editor.getModel(uri) ?? editors.getModel(e.path);
          return { resource: uri, versionId: undefined, textEdit: { range: m.getFullModelRange(), text: e.text } };
        }),
      };
    },
    resolveRenameLocation(model, position) {
      const w = model.getWordAtPosition(position);
      if (!w) return { rejectReason: "You cannot rename this element." };
      return { range: new monaco.Range(position.lineNumber, w.startColumn, position.lineNumber, w.endColumn), text: w.word };
    },
  });

  monaco.languages.registerDocumentSymbolProvider("python", {
    displayName: "Python",
    async provideDocumentSymbols(model) {
      const list = await lsp.request("symbols", { code: model.getValue(), path: pathFor(model.uri) }, false).catch(() => []);
      return (list ?? []).map((s) => {
        const r = new monaco.Range(s.line, s.col, s.line, s.col + s.name.length);
        return { name: s.name, detail: "", kind: SYMBOL[s.type] ?? monaco.languages.SymbolKind.Variable, range: r, selectionRange: r, containerName: s.container, tags: [] };
      });
    },
  });

  const formatter = async (model) => {
    const text = await lsp.request("format", { code: model.getValue(), lineLength: settings.get("python.formatting.lineLength") }, false);
    if (text != null && text !== model.getValue()) {
      editors.editor.executeEdits("format", [{ range: model.getFullModelRange(), text }]);
      editors.editor.pushUndoStop();
    }
  };
  editors.formatter = formatter;
  monaco.languages.registerDocumentFormattingEditProvider("python", {
    displayName: "Black",
    async provideDocumentFormattingEdits(model) {
      const text = await lsp.request("format", { code: model.getValue(), lineLength: settings.get("python.formatting.lineLength") }, false);
      return text == null ? [] : [{ range: model.getFullModelRange(), text }];
    },
  });

  // Quick fixes: "Remove unused import"
  monaco.languages.registerCodeActionProvider("python", {
    provideCodeActions(model, range, context) {
      const actions = [];
      for (const m of context.markers) {
        const imp = /^'(.+)' imported but unused$/.exec(m.message);
        if (imp) {
          const line = model.getLineContent(m.startLineNumber);
          if (/^\s*(import|from)\s/.test(line) && !line.includes(",")) {
            actions.push({
              title: `Remove unused import '${imp[1]}'`,
              kind: "quickfix",
              diagnostics: [m],
              isPreferred: true,
              edit: { edits: [{ resource: model.uri, versionId: undefined, textEdit: { range: new monaco.Range(m.startLineNumber, 1, m.startLineNumber + 1, 1), text: "" } }] },
            });
          }
        }
      }
      return { actions, dispose() {} };
    },
  });

  // Diagnostics while typing (debounced)
  const timers = new Map();
  const lint = (model) => {
    const path = pathFor(model.uri);
    if (path == null || model.getLanguageId() !== "python") return;
    clearTimeout(timers.get(path));
    timers.set(
      path,
      setTimeout(async () => {
        if (model.isDisposed()) return;
        if (!settings.get("python.linting.enabled")) return monaco.editor.setModelMarkers(model, "python", []);
        const version = model.getVersionId();
        const diags = await lsp.request("diagnostics", { code: model.getValue(), path }, false).catch(() => null);
        if (!diags || model.isDisposed() || model.getVersionId() !== version) return;
        monaco.editor.setModelMarkers(
          model,
          "python",
          diags.map((d) => ({
            startLineNumber: d.line,
            startColumn: d.col,
            endLineNumber: d.endLine,
            endColumn: Math.max(d.endCol, d.col + 1),
            message: d.message,
            source: d.severity === "error" && d.message.startsWith("SyntaxError") ? "Python" : "Pyflakes",
            severity: d.severity === "error" ? monaco.MarkerSeverity.Error : d.severity === "unused" ? monaco.MarkerSeverity.Hint : monaco.MarkerSeverity.Warning,
            tags: d.severity === "unused" ? [monaco.MarkerTag.Unnecessary] : [],
          })),
        );
      }, 400),
    );
  };
  monaco.editor.onDidCreateModel((model) => {
    if (model.uri.scheme !== "file") return;
    lint(model);
    model.onDidChangeContent(() => {
      lint(model);
      lsp.syncFiles();
    });
  });
  for (const m of monaco.editor.getModels()) lint(m);
  settings.onChange((k) => k === "python.linting.enabled" && monaco.editor.getModels().forEach(lint));
  vfs.addEventListener("change", () => lsp.syncFiles());
}
