// User settings (persisted in localStorage), VS Code style.
export const SCHEMA = [
  { key: "workbench.colorTheme", title: "Color Theme", desc: "Specifies the color theme used in the workbench.", type: "enum", options: [["dark", "Dark Modern"], ["light", "Light Modern"]], default: "dark" },
  { key: "editor.fontSize", title: "Font Size", desc: "Controls the font size in pixels.", type: "number", min: 8, max: 40, default: 15 },
  { key: "editor.fontFamily", title: "Font Family", desc: "Controls the font family.", type: "text", default: "Menlo, 'SF Mono', Monaco, 'Courier New', monospace" },
  { key: "editor.fontLigatures", title: "Font Ligatures", desc: "Enables font ligatures.", type: "bool", default: false },
  { key: "editor.tabSize", title: "Tab Size", desc: "The number of spaces a tab is equal to.", type: "number", min: 1, max: 8, default: 4 },
  { key: "editor.wordWrap", title: "Word Wrap", desc: "Controls how lines should wrap.", type: "enum", options: [["off", "off"], ["on", "on"], ["bounded", "bounded"]], default: "off" },
  { key: "editor.minimap.enabled", title: "Minimap: Enabled", desc: "Controls whether the minimap is shown.", type: "bool", default: true },
  { key: "editor.lineNumbers", title: "Line Numbers", desc: "Controls the display of line numbers.", type: "enum", options: [["on", "on"], ["relative", "relative"], ["off", "off"]], default: "on" },
  { key: "editor.renderWhitespace", title: "Render Whitespace", desc: "Controls how whitespace characters are rendered.", type: "enum", options: [["selection", "selection"], ["boundary", "boundary"], ["all", "all"], ["none", "none"]], default: "selection" },
  { key: "editor.cursorBlinking", title: "Cursor Blinking", desc: "Controls the cursor animation style.", type: "enum", options: [["blink", "blink"], ["smooth", "smooth"], ["phase", "phase"], ["expand", "expand"], ["solid", "solid"]], default: "smooth" },
  { key: "editor.cursorSmoothCaretAnimation", title: "Smooth Caret Animation", desc: "Controls whether the cursor animates when moving.", type: "enum", options: [["off", "off"], ["explicit", "explicit"], ["on", "on"]], default: "on" },
  { key: "editor.stickyScroll.enabled", title: "Sticky Scroll", desc: "Shows the nested current scopes at the top of the editor.", type: "bool", default: true },
  { key: "editor.bracketPairColorization.enabled", title: "Bracket Pair Colorization", desc: "Colors matching brackets.", type: "bool", default: true },
  { key: "editor.guides.bracketPairs", title: "Bracket Pair Guides", desc: "Shows guides between matching brackets.", type: "bool", default: false },
  { key: "editor.formatOnSave", title: "Format On Save", desc: "Format the file with Black when saving (installs Black on first use, needs internet once).", type: "bool", default: false },
  { key: "editor.quickSuggestions", title: "Quick Suggestions", desc: "Show IntelliSense suggestions automatically while typing.", type: "bool", default: true },
  { key: "python.linting.enabled", title: "Python › Linting", desc: "Show pyflakes problems (unused imports, undefined names…) while typing.", type: "bool", default: true },
  { key: "python.formatting.lineLength", title: "Python › Black Line Length", desc: "Maximum line length used by the formatter.", type: "number", min: 40, max: 200, default: 88 },
  { key: "files.autoSave", title: "Auto Save", desc: "Controls auto save of editors that have unsaved changes.", type: "enum", options: [["afterDelay", "afterDelay"], ["onFocusChange", "onFocusChange"], ["off", "off"]], default: "afterDelay" },
  { key: "files.autoSaveDelay", title: "Auto Save Delay", desc: "Delay in milliseconds after which a dirty editor is saved.", type: "number", min: 100, max: 60000, default: 1000 },
  { key: "python.terminal.clearBeforeRun", title: "Python › Clear Terminal Before Run", desc: "Clears the terminal each time a file is run.", type: "bool", default: false },
  { key: "terminal.integrated.fontSize", title: "Terminal › Font Size", desc: "Controls the font size of the terminal.", type: "number", min: 8, max: 32, default: 14 },
  { key: "workbench.keybar", title: "Extra Keys Bar", desc: "Shows a row of coding keys (Tab, Esc, brackets, arrows…) above the on-screen keyboard.", type: "enum", options: [["auto", "auto (when on-screen keyboard is visible)"], ["always", "always"], ["never", "never"]], default: "auto" },
];

const KEY = "pycode.settings";
const listeners = new Set();
let values = {};
try {
  values = JSON.parse(localStorage.getItem(KEY) || "{}");
} catch {}

export const settings = {
  get(key) {
    if (key in values) return values[key];
    return SCHEMA.find((s) => s.key === key)?.default;
  },
  set(key, value) {
    const def = SCHEMA.find((s) => s.key === key)?.default;
    if (value === def) delete values[key];
    else values[key] = value;
    localStorage.setItem(KEY, JSON.stringify(values));
    for (const fn of listeners) fn(key, value);
  },
  isModified: (key) => key in values,
  onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

// Small persisted UI state (layout sizes, open tabs…)
export const state = {
  get(key, def) {
    try {
      const v = localStorage.getItem(`pycode.state.${key}`);
      return v == null ? def : JSON.parse(v);
    } catch {
      return def;
    }
  },
  set(key, value) {
    localStorage.setItem(`pycode.state.${key}`, JSON.stringify(value));
  },
};
