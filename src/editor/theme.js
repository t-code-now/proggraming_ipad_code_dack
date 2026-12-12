// VS Code "Dark Modern" / "Light Modern" look for CodeMirror 6.
import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

const palettes = {
  dark: {
    bg: "#1f1f1f", fg: "#cccccc", gutter: "#6e7681", gutterActive: "#cccccc", activeLine: "#ffffff0a",
    selection: "#264f78", selectionMatch: "#add6ff26", cursor: "#aeafad", bracket: "#ffffff1a", bracketBorder: "#888888",
    panel: "#181818", border: "#2b2b2b", widget: "#202020", widgetBorder: "#454545", hoverRow: "#2a2d2e", activeRow: "#04395e",
    accent: "#0078d4", match: "#2aaaff", indent: "#404040", indentActive: "#707070", search: "#623315", searchActive: "#9e6a03",
    syntax: {
      keyword: "#569cd6", control: "#c586c0", fn: "#dcdcaa", cls: "#4ec9b0", string: "#ce9178", number: "#b5cea8",
      comment: "#6a9955", variable: "#9cdcfe", constant: "#569cd6", operator: "#d4d4d4", escape: "#d7ba7d", deco: "#dcdcaa", fstring: "#569cd6",
    },
  },
  light: {
    bg: "#ffffff", fg: "#3b3b3b", gutter: "#6e7681", gutterActive: "#171184", activeLine: "#0000000a",
    selection: "#add6ff", selectionMatch: "#add6ff80", cursor: "#000000", bracket: "#0064001a", bracketBorder: "#b9b9b9",
    panel: "#f8f8f8", border: "#e5e5e5", widget: "#f8f8f8", widgetBorder: "#c8c8c8", hoverRow: "#f2f2f2", activeRow: "#e8e8e8",
    accent: "#005fb8", match: "#0066bf", indent: "#d3d3d3", indentActive: "#939393", search: "#ea5c0055", searchActive: "#a8ac94",
    syntax: {
      keyword: "#0000ff", control: "#af00db", fn: "#795e26", cls: "#267f99", string: "#a31515", number: "#098658",
      comment: "#008000", variable: "#001080", constant: "#0000ff", operator: "#000000", escape: "#ee0000", deco: "#795e26", fstring: "#0000ff",
    },
  },
};

export function editorTheme(kind) {
  const p = palettes[kind] ?? palettes.dark;
  const dark = kind !== "light";
  const view = EditorView.theme(
    {
      "&": { color: p.fg, backgroundColor: p.bg, height: "100%" },
      ".cm-content": { caretColor: p.cursor, padding: "4px 0" },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: p.cursor, borderLeftWidth: "2px" },
      "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": { backgroundColor: p.selection + (dark ? "" : "") },
      ".cm-selectionMatch": { backgroundColor: p.selectionMatch },
      ".cm-activeLine": { backgroundColor: p.activeLine },
      ".cm-gutters": { backgroundColor: p.bg, color: p.gutter, border: "none" },
      ".cm-activeLineGutter": { backgroundColor: "transparent", color: p.gutterActive },
      ".cm-lineNumbers .cm-gutterElement": { padding: "0 12px 0 16px", minWidth: "40px" },
      ".cm-foldGutter .cm-gutterElement": { padding: "0 4px", color: p.gutter, cursor: "pointer" },
      "&.cm-focused .cm-matchingBracket": { backgroundColor: p.bracket, outline: `1px solid ${p.bracketBorder}` },
      ".cm-nonmatchingBracket": { color: "#f14c4c" },
      ".cm-searchMatch": { backgroundColor: p.search },
      ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: p.searchActive },
      ".cm-foldPlaceholder": { backgroundColor: "transparent", border: "none", color: p.gutter },
      ".cm-tooltip": { backgroundColor: p.widget, color: p.fg, border: `1px solid ${p.widgetBorder}`, borderRadius: "4px", boxShadow: dark ? "0 2px 8px #0000005c" : "0 2px 8px #00000029" },
      ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--editor-font)", maxHeight: "16em" },
      ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "2px 8px 2px 4px", lineHeight: "22px" },
      ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: p.activeRow, color: p.fg },
      ".cm-completionMatchedText": { textDecoration: "none", color: p.match, fontWeight: "600" },
      ".cm-completionDetail": { fontStyle: "normal", opacity: 0.6, marginLeft: "1em", float: "right" },
      ".cm-completionInfo": { padding: "6px 10px", maxWidth: "460px", whiteSpace: "pre-wrap", fontSize: "12px" },
      ".cm-panels": { backgroundColor: p.panel, color: p.fg },
      ".cm-panels.cm-panels-top": { borderBottom: `1px solid ${p.border}` },
      ".cm-panels.cm-panels-bottom": { borderTop: `1px solid ${p.border}` },
      ".cm-diagnostic": { padding: "4px 8px" },
      ".cm-lintRange-hint": { backgroundImage: "none", opacity: 0.6 },
      ".cm-indentation-marker": {},
    },
    { dark },
  );
  const s = p.syntax;
  const style = HighlightStyle.define([
    { tag: [t.keyword, t.definitionKeyword, t.modifier, t.self], color: s.keyword },
    { tag: [t.controlKeyword, t.moduleKeyword, t.operatorKeyword], color: s.control },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.function(t.definition(t.variableName))], color: s.fn },
    { tag: [t.className, t.definition(t.className), t.typeName], color: s.cls },
    { tag: [t.string], color: s.string },
    { tag: [t.special(t.string)], color: s.string },
    { tag: [t.escape], color: s.escape },
    { tag: [t.number], color: s.number },
    { tag: [t.lineComment, t.comment], color: s.comment },
    { tag: [t.variableName, t.propertyName], color: s.variable },
    { tag: [t.bool, t.null], color: s.constant },
    { tag: [t.meta], color: s.deco },
    { tag: [t.operator, t.arithmeticOperator, t.compareOperator, t.updateOperator, t.definitionOperator, t.bitwiseOperator], color: s.operator },
    { tag: [t.heading], color: s.keyword, fontWeight: "bold" },
    { tag: [t.emphasis], fontStyle: "italic" },
    { tag: [t.strong], fontWeight: "bold" },
    { tag: [t.invalid], color: "#f14c4c" },
  ]);
  return [view, syntaxHighlighting(style)];
}

export function indentMarkerColors(kind) {
  const p = palettes[kind] ?? palettes.dark;
  return { light: p.indent, dark: p.indent, activeLight: p.indentActive, activeDark: p.indentActive };
}
