import type { App, Command, Editor, MarkdownFileInfo, PluginManifest } from "obsidian";
import { beforeEach, expect, it, vi } from "vitest";
import { CREDITS_URL, KEY_URL } from "../src/api";
import AICheckerHumanizer from "../src/main";
import { KeyPrompt } from "../src/settings";

const mocks = vi.hoisted(() => ({
  addCommand: vi.fn<(command: Command) => void>(),
  beginRewrite: vi.fn(),
  captureSelection: vi.fn(),
  clearHighlights: vi.fn(),
  editorView: vi.fn(),
  finishRewrite: vi.fn(),
  notice: vi.fn(),
  replaceOriginalSelection: vi.fn(),
  requestUrl: vi.fn(),
  setDesc: vi.fn(),
  createLink: vi.fn(),
  testKey: vi.fn<() => Promise<void>>(),
  setDisabled: vi.fn(),
  input: Object.assign(new EventTarget(), {
    value: "",
    setCustomValidity: vi.fn(),
    reportValidity: vi.fn(),
  }),
}));

vi.mock("obsidian", () => ({
  Modal: class {
    contentEl = { empty: vi.fn() };
    setTitle = vi.fn();
  },
  Plugin: class {
    constructor(readonly app: App) {}
    addCommand = mocks.addCommand;
    addSettingTab = vi.fn();
    loadData = async () => null;
    registerEditorExtension = vi.fn();
    registerEvent = vi.fn();
  },
  PluginSettingTab: class {},
  Notice: class {
    constructor(message: string, duration?: number) { mocks.notice(message, duration); }
    hide = vi.fn();
  },
  Setting: class {
    setName() { return this; }
    setDesc(description: unknown) { mocks.setDesc(description); return this; }
    addText(callback: (component: {
      inputEl: typeof mocks.input;
      getValue(): string;
      setValue(value: string): void;
    }) => void) {
      callback({
        inputEl: mocks.input,
        getValue: () => mocks.input.value,
        setValue: (value) => { mocks.input.value = value; },
      });
    }
    addButton(callback: (button: {
      setButtonText(text: string): { onClick(handler: () => Promise<void>): void };
      setDisabled(disabled: boolean): void;
    }) => void) {
      callback({
        setButtonText: () => ({ onClick: (handler) => mocks.testKey.mockImplementation(handler) }),
        setDisabled: mocks.setDisabled,
      });
    }
  },
  requestUrl: mocks.requestUrl,
}));

vi.mock("../src/editor", () => ({
  beginRewrite: mocks.beginRewrite,
  captureSelection: mocks.captureSelection,
  clearHighlights: mocks.clearHighlights,
  editorView: mocks.editorView,
  finishRewrite: mocks.finishRewrite,
  highlights: {},
  replaceOriginalSelection: mocks.replaceOriginalSelection,
}));

function setup(apiKey: string) {
  const app = {
    workspace: { on: vi.fn() },
    secretStorage: {
      getSecret: () => apiKey,
      setSecret: vi.fn((_id: string, key: string) => { apiKey = key; }),
    },
  };
  return { app, plugin: new AICheckerHumanizer(app as unknown as App, {} as PluginManifest) };
}

beforeEach(() => {
  mocks.input.value = "";
  vi.clearAllMocks();
});

it("validates and saves key input immediately and explains how to test an empty field", async () => {
  const fragment = { append: vi.fn(), createEl: mocks.createLink };
  vi.stubGlobal("createFragment", (callback: (value: typeof fragment) => void) => {
    callback(fragment);
    return fragment;
  });
  try {
    const { app, plugin } = setup("");
    const prompt = new KeyPrompt(plugin.app, plugin);
    prompt.onOpen();
    expect(mocks.setDesc).toHaveBeenCalledWith(fragment);
    expect(fragment.append).toHaveBeenCalledWith("Create a key on your account page: ");
    expect(mocks.createLink).toHaveBeenCalledWith("a", expect.objectContaining({ href: KEY_URL, text: KEY_URL }));

    mocks.input.value = "old format";
    mocks.input.dispatchEvent(new Event("input"));
    expect(mocks.input.setCustomValidity).toHaveBeenLastCalledWith("API keys start with ach_live_.");
    expect(mocks.input.reportValidity).toHaveBeenCalledOnce();
    expect(app.secretStorage.setSecret).not.toHaveBeenCalled();
    mocks.input.value = "  ach_live_example  ";
    mocks.input.dispatchEvent(new Event("input"));
    expect(mocks.input.setCustomValidity).toHaveBeenLastCalledWith("");
    expect(plugin.getKey()).toBe("ach_live_example");
    mocks.input.value = "";
    mocks.input.dispatchEvent(new Event("input"));
    expect(plugin.getKey()).toBe("");
    await mocks.testKey();
    expect(mocks.notice).toHaveBeenCalledWith("Enter an API key first.", undefined);
    expect(mocks.requestUrl).not.toHaveBeenCalled();
    prompt.onClose();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("offers to buy credits from the zero-balance notice", async () => {
  const { plugin } = setup("ach_live_example");
  const createEl = vi.fn();
  const fragment = { append: vi.fn(), createDiv: vi.fn(() => ({ createEl })) };
  vi.stubGlobal("document", { createDocumentFragment: () => fragment });
  try {
    mocks.requestUrl.mockResolvedValue({ status: 200, json: { creditsRemaining: 0 } });
    await plugin.showBalance();
    expect(fragment.append).toHaveBeenCalledWith("You have 0 API credits.");
    expect(createEl).toHaveBeenCalledWith("a", expect.objectContaining({ text: "Buy credits", href: CREDITS_URL }));
    expect(mocks.notice).toHaveBeenCalledWith(fragment, 12_000);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("shows a notice when clearing highlights finds none", async () => {
  const { plugin } = setup("ach_live_example");
  mocks.editorView.mockReturnValue({});
  mocks.clearHighlights.mockReturnValueOnce(false).mockReturnValueOnce(true);
  await plugin.onload();
  const command = mocks.addCommand.mock.calls.find(([registered]) => registered.id === "clear-highlights")?.[0];
  const editor = {} as Editor;
  const context = { file: null } as MarkdownFileInfo;
  expect(command?.editorCheckCallback?.(true, editor, context)).toBe(true);
  expect(mocks.clearHighlights).not.toHaveBeenCalled();
  expect(command?.editorCheckCallback?.(false, editor, context)).toBe(true);
  expect(mocks.notice).toHaveBeenCalledWith("There are no AI highlights to clear.", undefined);
  expect(command?.editorCheckCallback?.(false, editor, context)).toBe(true);
  expect(mocks.notice).toHaveBeenCalledOnce();
});

it.each([
  ["Rewritten text", 5, "Humanized. 5 credits used."],
  ["  \n", 0, "The rewrite came back empty, so your text wasn't changed. No credits were used. Try again."],
] as const)("handles write-back for rewrite output %j", async (output, creditsCharged, message) => {
  const { plugin } = setup("ach_live_example");
  const writeText = vi.fn(async () => {});
  const selection = { text: "Original text", window: { navigator: { clipboard: { writeText } } } };
  mocks.captureSelection.mockReturnValue(selection);
  mocks.replaceOriginalSelection.mockReturnValue(false);
  mocks.requestUrl.mockResolvedValue({
    status: 202,
    json: { status: "completed", output, creditsCharged },
  });
  await plugin.onload();
  const command = mocks.addCommand.mock.calls.find(([registered]) => registered.id === "humanize-selection")?.[0];
  expect(command?.editorCallback).toBeDefined();
  command?.editorCallback?.({} as Editor, {} as MarkdownFileInfo);
  expect(mocks.notice).toHaveBeenCalledWith("Humanizing… this can take a few minutes.", 0);
  expect(mocks.beginRewrite).toHaveBeenCalledExactlyOnceWith(selection, expect.any(Symbol));
  const token = mocks.beginRewrite.mock.calls[0][1];
  await vi.waitFor(() => expect(mocks.notice).toHaveBeenCalledWith(message, 10_000));
  expect(mocks.finishRewrite).toHaveBeenCalledExactlyOnceWith(selection, token);

  if (output.trim()) {
    expect(mocks.replaceOriginalSelection).toHaveBeenCalledWith(selection, token, output);
    expect(writeText).toHaveBeenCalledWith(output);
    expect(mocks.notice).toHaveBeenCalledWith(
      "We couldn't replace the selection, so the rewrite is on your clipboard.",
      10_000,
    );
  } else {
    expect(mocks.replaceOriginalSelection).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
  }
});
