import type { EditorView } from "@codemirror/view";
import { App, MarkdownView, Modal, Notice, Plugin, requestUrl } from "obsidian";
import type { Editor, MarkdownFileInfo } from "obsidian";
import {
  ApiClient, ApiError, CREDITS_URL, KEY_URL, UNEXPECTED_ERROR, formatBalance, formatDetection, formatHumanize,
} from "./api";
import type { HttpRequest, HttpResponse, RewriteSettings } from "./api";
import {
  beginHighlightCheck, beginRewrite, captureSelection, clearHighlights, editorView, finishHighlightCheck,
  finishRewrite, highlights, replaceOriginalSelection,
} from "./editor";
import type { SelectionSnapshot } from "./editor";
import { CheckerSettingTab, DEFAULT_SETTINGS, KeyPrompt, readSettings } from "./settings";

const SECRET_ID = "ai-checker-humanizer-api-key";
const CHECK_NAME = "Check selection for AI";
const HUMANIZE_NAME = "Humanize selection";
const MISSING_KEY = "Add your AI Checker Humanizer API key first.";

const SELECTION_COMMANDS = {
  check: {
    name: CHECK_NAME,
    empty: "Select the text you want to check first.",
    busy: "A check is already running.",
    working: "Checking for AI…",
  },
  humanize: {
    name: HUMANIZE_NAME,
    empty: "Select the text you want to humanize first.",
    busy: "A rewrite is already running.",
    working: "Humanizing… this can take a few minutes.",
  },
} as const;

type Operation = keyof typeof SELECTION_COMMANDS;
type Action = { label: string; click: () => void } | { label: string; url: string };

async function send(request: HttpRequest): Promise<HttpResponse> {
  const response = await requestUrl({ ...request, throw: false });
  let body: unknown;
  try {
    body = response.json;
  } catch {
    // The status is still usable if the response body is not JSON.
  }
  return { status: response.status, headers: response.headers, body };
}

export default class AICheckerHumanizer extends Plugin {
  settings: RewriteSettings = DEFAULT_SETTINGS;
  private readonly lifetime = new AbortController();
  private readonly running = new WeakMap<Window, Set<Operation>>();
  private readonly workingNotices = new Set<Notice>();
  private settingsWrite = Promise.resolve();

  async onload(): Promise<void> {
    this.settings = readSettings(await this.loadData());
    this.addSettingTab(new CheckerSettingTab(this.app, this));
    this.registerEditorExtension(highlights);

    this.addCommand({
      id: "check-selection",
      name: CHECK_NAME,
      editorCallback: (editor, context) => void this.runSelection("check", editor, context),
    });
    this.addCommand({
      id: "humanize-selection",
      name: HUMANIZE_NAME,
      editorCallback: (editor, context) => void this.runSelection("humanize", editor, context),
    });
    this.addCommand({
      id: "show-credit-balance",
      name: "Show API credit balance",
      callback: () => void this.showBalance(),
    });
    this.addCommand({
      id: "clear-highlights",
      name: "Clear AI highlights",
      editorCheckCallback: (checking, editor, context) => {
        const view = editorView(editor);
        if (!view) return false;
        if (!checking) {
          let hadHighlights = false;
          for (const documentEditor of this.documentEditors(context.file, view)) {
            if (clearHighlights(documentEditor)) hadHighlights = true;
          }
          if (!hadHighlights) new Notice("There are no AI highlights to clear.");
        }
        return true;
      },
    });

    this.registerEvent(this.app.workspace.on("editor-menu", (menu, editor, context) => {
      if (!editor.somethingSelected()) return;
      for (const operation of ["check", "humanize"] as const) {
        menu.addItem((item) => item.setTitle(SELECTION_COMMANDS[operation].name)
          .onClick(() => void this.runSelection(operation, editor, context)));
      }
    }));
  }

  onunload(): void {
    this.lifetime.abort();
    for (const notice of this.workingNotices) notice.hide();
    this.workingNotices.clear();
  }

  getKey(): string {
    return this.app.secretStorage.getSecret(SECRET_ID) ?? "";
  }

  setKey(key: string): void {
    if (key !== this.getKey()) this.app.secretStorage.setSecret(SECRET_ID, key);
  }

  updateSettings(update: Partial<RewriteSettings>): Promise<void> {
    const settings = { ...this.settings, ...update };
    this.settings = settings;
    this.settingsWrite = this.settingsWrite.then(() => this.saveData(settings)).catch(() => {
      new Notice("Couldn't save your rewrite settings. Try again.");
    });
    return this.settingsWrite;
  }

  async showBalance(): Promise<void> {
    const key = this.requireKey();
    if (!key) return;

    try {
      const balance = await this.client(key).getBalance();
      if (this.lifetime.signal.aborted) return;
      const message = formatBalance(balance);
      if (balance.creditsRemaining === 0) {
        this.showActions(message, [{ label: "Buy credits", url: CREDITS_URL }]);
      } else {
        new Notice(message, 7_000);
      }
    } catch (error) {
      this.showError(error);
    }
  }

  private client(key: string): ApiClient {
    return new ApiClient(key, send, this.lifetime.signal);
  }

  private documentEditors(file: MarkdownFileInfo["file"], origin?: EditorView): Set<EditorView> {
    const editors = new Set<EditorView>();
    if (origin) editors.add(origin);
    if (!file) return editors;

    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (view instanceof MarkdownView && view.file === file && view.getMode() === "source") {
        const cm = editorView(view.editor);
        if (cm) editors.add(cm);
      }
    });
    return editors;
  }

  private async runSelection(operation: Operation, editor: Editor, context: MarkdownFileInfo): Promise<void> {
    const copy = SELECTION_COMMANDS[operation];
    const selection = captureSelection(editor, context);
    if (!selection.text.trim()) {
      new Notice(copy.empty);
      return;
    }

    const active = this.running.get(selection.window) ?? new Set<Operation>();
    if (active.has(operation)) {
      new Notice(copy.busy);
      return;
    }

    const key = this.requireKey();
    if (!key) return;

    this.running.set(selection.window, active);
    active.add(operation);
    const working = new Notice(copy.working, 0);
    this.workingNotices.add(working);
    try {
      if (operation === "check") await this.checkSelection(selection, this.client(key));
      else await this.humanizeSelection(selection, this.client(key));
    } catch (error) {
      this.showError(error);
    } finally {
      working.hide();
      this.workingNotices.delete(working);
      active.delete(operation);
    }
  }

  private async checkSelection(selection: SelectionSnapshot, api: ApiClient): Promise<void> {
    const editors = this.documentEditors(selection.file, selection.view);
    const token = Symbol();
    beginHighlightCheck(editors, selection, token);
    let sentences: Parameters<typeof finishHighlightCheck>[3] = [];
    try {
      const result = await api.detect(selection.text);
      if (this.lifetime.signal.aborted) return;
      sentences = result.sentences ?? [];
      new DetectionModal(this.app, formatDetection(result)).open();
    } finally {
      if (!this.lifetime.signal.aborted) finishHighlightCheck(editors, selection, token, sentences);
    }
  }

  private async humanizeSelection(selection: SelectionSnapshot, api: ApiClient): Promise<void> {
    const token = Symbol();
    beginRewrite(selection, token);
    try {
      const initial = await api.startHumanize(selection.text, this.settings);
      const task = await api.pollHumanize(initial);
      if (this.lifetime.signal.aborted) return;
      const result = formatHumanize(task, initial.skippedWords ?? 0);

      if (result.output !== undefined && !replaceOriginalSelection(selection, token, result.output)) {
        try {
          await selection.window.navigator.clipboard.writeText(result.output);
          if (!this.lifetime.signal.aborted) {
            new Notice("We couldn't replace the selection, so the rewrite is on your clipboard.", 10_000);
          }
        } catch {
          if (!this.lifetime.signal.aborted) new RewriteModal(this.app, result.output).open();
        }
      }
      if (!this.lifetime.signal.aborted) new Notice(result.message, 10_000);
    } finally {
      finishRewrite(selection, token);
    }
  }

  private requireKey(): string {
    const key = this.getKey();
    if (!key) {
      this.showActions(MISSING_KEY, [
        { label: "Open settings", click: () => this.openSettings() },
        { label: "Get a key", url: KEY_URL },
      ]);
    }
    return key;
  }

  private showError(error: unknown): void {
    if (this.lifetime.signal.aborted) return;
    if (error instanceof ApiError) {
      if (error.action === "settings") {
        this.showActions(error.message, [{ label: "Open settings", click: () => this.openSettings() }]);
      } else if (error.action === "buy") {
        this.showActions(error.message, [{ label: "Buy credits", url: CREDITS_URL }]);
      } else {
        new Notice(error.message, 10_000);
      }
    } else {
      new Notice(UNEXPECTED_ERROR);
    }
  }

  private showActions(message: string, actions: Action[]): void {
    const fragment = document.createDocumentFragment();
    fragment.append(message);
    const controls = fragment.createDiv({ cls: "ach-notice-actions" });
    for (const action of actions) {
      if ("url" in action) {
        controls.createEl("a", { text: action.label, href: action.url, attr: { target: "_blank", rel: "noopener" } });
      } else {
        const button = controls.createEl("button", { text: action.label, type: "button" });
        button.addEventListener("click", action.click);
      }
    }
    new Notice(fragment, 12_000);
  }

  private openSettings(): void {
    // Opening a specific tab is not exposed in the public settings API.
    const settings = (this.app as App & { setting?: { open?(): void; openTabById?(id: string): void } }).setting;
    if (settings?.open && settings.openTabById) {
      try {
        settings.open();
        settings.openTabById(this.manifest.id);
        return;
      } catch {
        // The key prompt also works on versions where settings navigation changes.
      }
    }
    new KeyPrompt(this.app, this).open();
  }
}

class DetectionModal extends Modal {
  constructor(app: App, private readonly lines: string[]) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("AI check result");
    for (const line of this.lines) this.contentEl.createEl("p", { text: line });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class RewriteModal extends Modal {
  constructor(app: App, private readonly output: string) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("Rewrite result");
    this.contentEl.createEl("p", {
      text: "We couldn't replace your selection or copy the rewrite. Copy it from the box below.",
    });
    const text = this.contentEl.createEl("textarea", {
      cls: "ach-rewrite-output",
      attr: { "aria-label": "Rewritten text", readonly: "" },
    });
    text.value = this.output;
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
