// Obsidian supplies this module alongside its other CodeMirror externals.
declare module "@codemirror/commands" {
  import type { AnnotationType } from "@codemirror/state";

  export const isolateHistory: AnnotationType<"before" | "after" | "full">;
}
