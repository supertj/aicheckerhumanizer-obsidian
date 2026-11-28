import { EditorState } from "@codemirror/state";
import type { TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import type { Editor, MarkdownFileInfo } from "obsidian";
import { expect, it, vi } from "vitest";
import {
  beginHighlightCheck, beginRewrite, clearHighlights, finishHighlightCheck, finishRewrite, highlights,
  replaceOriginalSelection,
} from "../src/editor";

vi.mock("obsidian", async () => {
  const { StateField } = await import("@codemirror/state");
  return {
    MarkdownView: class {},
    editorInfoField: StateField.define({
      create: () => ({ file: {} }),
      update: (info) => info,
    }),
  };
});

vi.mock("@codemirror/commands", async () => {
  const { Annotation } = await import("@codemirror/state");
  return { isolateHistory: Annotation.define() };
});

function setup() {
  let state = EditorState.create({ doc: "abc def ghi", extensions: [editorInfoField, highlights] });
  const dispatch = (spec: TransactionSpec) => { state = state.update(spec).state; };
  const view = {
    get state() { return state; },
    dom: { isConnected: true },
    dispatch,
  } as unknown as EditorView;
  const file = state.field(editorInfoField).file;
  const editor = { cm: view } as unknown as Editor;
  const context = { editor, file } as MarkdownFileInfo;
  const selection = { editor, context, file, view, window: {} as Window, from: 4, to: 11, text: "def ghi" };
  const views = new Set([view]);
  const token = Symbol();
  beginHighlightCheck(views, selection, token);

  return { view, views, selection, token, dispatch };
}

function markedRanges(view: EditorView): number[][] {
  const ranges: number[][] = [];
  view.state.field(highlights).marks.between(0, view.state.doc.length, (from, to) => {
    ranges.push([from, to]);
  });
  return ranges;
}

it("maps a pending check through edits outside the selection and highlights the moved text", () => {
  const { view, views, selection, token, dispatch } = setup();
  dispatch({ changes: { from: 0, insert: "A " } });
  expect(view.state.field(highlights).pending).toMatchObject({ token, from: 6, to: 13 });
  finishHighlightCheck(views, selection, token, [{ start: 0, end: 3, color: "ai" }]);
  expect(markedRanges(view)).toEqual([[6, 9]]);
});

it("ignores stale results and avoids highlighting text edited inside the pending range", () => {
  const { view, views, selection, token, dispatch } = setup();
  const sentences = [{ start: 4, end: 7, color: "suspicious" }] as const;
  finishHighlightCheck(views, selection, Symbol(), sentences);
  expect(view.state.field(highlights).pending?.token).toBe(token);
  dispatch({ changes: { from: 5, to: 6, insert: "X" } });
  finishHighlightCheck(views, selection, token, sentences);
  expect(view.state.field(highlights).pending).toBeUndefined();
  expect(markedRanges(view)).toEqual([]);
});

it("clears overlapping highlights when writing a rewrite and keeps highlights on other text", () => {
  const { view, views, selection, token } = setup();
  finishHighlightCheck(views, selection, token, [
    { start: 0, end: 3, color: "ai" },
    { start: 4, end: 7, color: "suspicious" },
  ]);
  expect(markedRanges(view)).toEqual([[4, 7], [8, 11]]);
  const original = { ...selection, to: 7, text: "def" };
  const rewriteToken = Symbol();
  beginRewrite(original, rewriteToken);
  expect(replaceOriginalSelection(original, rewriteToken, "rewrite")).toBe(true);
  expect(view.state.doc.toString()).toBe("abc rewrite ghi");
  expect(markedRanges(view)).toEqual([[12, 15]]);
  expect(clearHighlights(view)).toBe(true);
  expect(markedRanges(view)).toEqual([]);
  expect(clearHighlights(view)).toBe(false);
});

it("replaces the original selection after a line is inserted above it during a rewrite", () => {
  const { view, selection, dispatch } = setup();
  const rewriteToken = Symbol();
  beginRewrite(selection, rewriteToken);

  dispatch({ changes: { from: 0, insert: "New line\n" } });
  clearHighlights(view);

  expect(replaceOriginalSelection(selection, rewriteToken, "rewritten text")).toBe(true);
  expect(view.state.doc.toString()).toBe("New line\nabc rewritten text");
});

it("leaves an edited selection alone and clears the range when the rewrite ends", () => {
  const { view, selection, dispatch } = setup();
  const rewriteToken = Symbol();
  beginRewrite(selection, rewriteToken);

  dispatch({ changes: { from: 5, to: 6, insert: "X" } });
  expect(replaceOriginalSelection(selection, rewriteToken, "rewritten text")).toBe(false);
  expect(view.state.doc.toString()).toBe("abc dXf ghi");

  finishRewrite(selection, rewriteToken);
  dispatch({ changes: { from: 5, to: 6, insert: "e" } });
  expect(replaceOriginalSelection(selection, rewriteToken, "rewritten text")).toBe(false);
});
