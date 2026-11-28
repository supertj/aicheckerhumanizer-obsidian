import { isolateHistory } from "@codemirror/commands";
import { StateEffect, StateField } from "@codemirror/state";
import type { ChangeDesc, EditorState } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { editorInfoField, MarkdownView } from "obsidian";
import type { Editor, MarkdownFileInfo, TFile } from "obsidian";
import { shouldReplaceSelection } from "./api";
import type { Sentence } from "./api";

interface PendingRange {
  token: symbol;
  from: number;
  to: number;
}

interface HighlightState {
  file: TFile | null;
  marks: DecorationSet;
  pending?: PendingRange;
  rewrite?: PendingRange;
}

const startCheck = StateEffect.define<PendingRange>();
const startRewrite = StateEffect.define<PendingRange>();
const endRewrite = StateEffect.define<symbol>();
const setHighlights = StateEffect.define<{ token: symbol; marks: DecorationSet }>();
const clear = StateEffect.define<null>();
const rewriteEvent = "input.ach-humanize";

const aiMark = Decoration.mark({ class: "ach-ai" });
const suspiciousMark = Decoration.mark({ class: "ach-suspicious" });

function currentFile(state: EditorState): TFile | null {
  return state.field(editorInfoField, false)?.file ?? null;
}

function mapRange(range: PendingRange | undefined, changes: ChangeDesc): PendingRange | undefined {
  if (!range) return;
  const from = changes.mapPos(range.from, 1);
  const to = changes.mapPos(range.to, -1);
  return from < to ? { token: range.token, from, to } : undefined;
}

export const highlights = StateField.define<HighlightState>({
  create: (state) => ({ file: currentFile(state), marks: Decoration.none }),
  update(value, transaction) {
    const file = currentFile(transaction.state);
    let { marks, pending, rewrite } = file === value.file ? value : { marks: Decoration.none };

    if (transaction.isUserEvent(rewriteEvent)) {
      transaction.changes.iterChangedRanges((from, to) => {
        marks = marks.update({ filter: (start, end) => end <= from || start >= to });
      });
    }
    if (transaction.docChanged) {
      marks = marks.map(transaction.changes);
      pending = mapRange(pending, transaction.changes);
      rewrite = mapRange(rewrite, transaction.changes);
    }

    for (const effect of transaction.effects) {
      if (effect.is(startCheck)) {
        marks = Decoration.none;
        pending = effect.value;
      } else if (effect.is(setHighlights) && pending?.token === effect.value.token) {
        marks = effect.value.marks;
        pending = undefined;
      } else if (effect.is(clear)) {
        marks = Decoration.none;
        pending = undefined;
      } else if (effect.is(startRewrite)) {
        rewrite = effect.value;
      } else if (effect.is(endRewrite) && rewrite?.token === effect.value) {
        rewrite = undefined;
      }
    }
    return file === value.file && marks === value.marks && pending === value.pending && rewrite === value.rewrite
      ? value
      : { file, marks, pending, rewrite };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.marks),
});

export function editorView(editor: Editor): EditorView | undefined {
  // Obsidian exposes the CodeMirror editor through its Editor wrapper without a public type.
  return (editor as Editor & { cm?: EditorView }).cm;
}

export interface SelectionSnapshot {
  editor: Editor;
  context: MarkdownFileInfo;
  view?: EditorView;
  file: TFile | null;
  window: Window;
  from: number;
  to: number;
  text: string;
}

export function captureSelection(editor: Editor, context: MarkdownFileInfo): SelectionSnapshot {
  const view = editorView(editor);
  const source = { editor, context, view, file: context.file, window: view?.dom.ownerDocument.defaultView ?? window };
  if (view) {
    const { from, to } = view.state.selection.main;
    return { ...source, from, to, text: view.state.doc.sliceString(from, to) };
  }

  const start = editor.getCursor("from");
  const end = editor.getCursor("to");
  return {
    ...source,
    from: editor.posToOffset(start),
    to: editor.posToOffset(end),
    text: editor.getRange(start, end),
  };
}

function isEditingFile(view: EditorView, file: TFile): boolean {
  const info = view.state.field(editorInfoField, false);
  return view.dom.isConnected && info?.file === file &&
    (!(info instanceof MarkdownView) || info.getMode() === "source");
}

export function beginRewrite(selection: SelectionSnapshot, token: symbol): void {
  const { view, file, from, to, text } = selection;
  if (view && file && isEditingFile(view, file) && to <= view.state.doc.length && view.state.doc.sliceString(from, to) === text) {
    view.dispatch({ effects: startRewrite.of({ token, from, to }) });
  }
}

export function finishRewrite(selection: SelectionSnapshot, token: symbol): void {
  const { view } = selection;
  if (view?.dom.isConnected && view.state.field(highlights, false)?.rewrite?.token === token) {
    view.dispatch({ effects: endRewrite.of(token) });
  }
}

export function replaceOriginalSelection(selection: SelectionSnapshot, token: symbol, output: string): boolean {
  const { editor, context, view, file, text } = selection;
  if (!view || !file || view.state.readOnly) return false;
  const rewrite = view.state.field(highlights, false)?.rewrite;
  if (rewrite?.token !== token) return false;

  const { from, to } = rewrite;
  const sameFile = editorView(editor) === view && context.file === file &&
    (context.editor === editor || context.editor === undefined) && isEditingFile(view, file);
  if (!shouldReplaceSelection(sameFile, text, view.state.doc.sliceString(from, to))) return false;

  view.dispatch({
    changes: { from, to, insert: output },
    annotations: isolateHistory.of("full"),
    userEvent: rewriteEvent,
  });
  return true;
}

export function beginHighlightCheck(
  views: ReadonlySet<EditorView>,
  selection: SelectionSnapshot,
  token: symbol,
): void {
  const { file, from, to, text } = selection;
  if (!file) return;

  for (const view of views) {
    if (!isEditingFile(view, file)) continue;
    if (to <= view.state.doc.length && view.state.doc.sliceString(from, to) === text) {
      view.dispatch({ effects: startCheck.of({ token, from, to }) });
    } else {
      clearHighlights(view);
    }
  }
}

export function finishHighlightCheck(
  views: ReadonlySet<EditorView>,
  selection: SelectionSnapshot,
  token: symbol,
  sentences: readonly Sentence[],
): void {
  const { file, text } = selection;
  if (!file) return;

  for (const view of views) {
    if (!isEditingFile(view, file)) continue;
    const pending = view.state.field(highlights, false)?.pending;
    if (pending?.token !== token) continue;

    const { from, to } = pending;
    const ranges = [];
    if (view.state.doc.sliceString(from, to) === text) {
      for (const sentence of sentences) {
        const { start, end, color } = sentence;
        const mark = color === "ai" ? aiMark : color === "suspicious" ? suspiciousMark : null;
        if (mark && Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end <= text.length && start < end) {
          ranges.push(mark.range(from + start, from + end));
        }
      }
    }
    view.dispatch({ effects: setHighlights.of({ token, marks: Decoration.set(ranges, true) }) });
  }
}

export function clearHighlights(view: EditorView): boolean {
  const hadHighlights = (view.state.field(highlights, false)?.marks.size ?? 0) > 0;
  view.dispatch({ effects: clear.of(null) });
  return hadHighlights;
}
