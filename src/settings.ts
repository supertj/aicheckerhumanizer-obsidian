import { App, Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import { KEY_URL, MODES, STRENGTHS } from "./api";
import type { RewriteSettings } from "./api";
import type AICheckerHumanizer from "./main";

export const DEFAULT_SETTINGS: RewriteSettings = { mode: "standard", strength: "medium" };

export function readSettings(data: Partial<RewriteSettings> | null): RewriteSettings {
  return {
    mode: data?.mode && Object.prototype.hasOwnProperty.call(MODES, data.mode) ? data.mode : DEFAULT_SETTINGS.mode,
    strength: data?.strength && Object.prototype.hasOwnProperty.call(STRENGTHS, data.strength)
      ? data.strength
      : DEFAULT_SETTINGS.strength,
  };
}

function addKeySetting(container: HTMLElement, plugin: AICheckerHumanizer): void {
  const description = createFragment((fragment) => {
    fragment.append("Create a key on your account page: ");
    fragment.createEl("a", {
      text: KEY_URL,
      href: KEY_URL,
      attr: { target: "_blank", rel: "noopener" },
    });
  });

  const row = new Setting(container).setName("API key").setDesc(description);
  row.addText((component) => {
    const input = component.inputEl;
    input.type = "password";
    input.autocomplete = "off";
    input.spellcheck = false;
    component.setValue(plugin.getKey());

    const saveKey = (): boolean => {
      const key = component.getValue().trim();
      if (key && !key.startsWith("ach_live_")) {
        input.setCustomValidity("API keys start with ach_live_.");
        input.reportValidity();
        return false;
      }
      input.setCustomValidity("");
      plugin.setKey(key);
      return true;
    };

    input.addEventListener("input", saveKey);
    row.addButton((button) => button.setButtonText("Test key").onClick(async () => {
      if (!saveKey()) return;
      if (!plugin.getKey()) {
        new Notice("Enter an API key first.");
        return;
      }
      button.setDisabled(true);
      try {
        await plugin.showBalance();
      } finally {
        button.setDisabled(false);
      }
    }));
  });
}

export class CheckerSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: AICheckerHumanizer) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("API access").setHeading();
    addKeySetting(containerEl, this.plugin);

    new Setting(containerEl).setName("Humanizing").setHeading();
    new Setting(containerEl).setName("Rewrite mode")
      .setDesc("How the rewrite should sound: Standard, Academic, Casual or Concise.")
      .addDropdown((dropdown) => {
        dropdown.addOptions(MODES).setValue(this.plugin.settings.mode).onChange((value) =>
          this.plugin.updateSettings({ mode: value as RewriteSettings["mode"] }));
      });

    new Setting(containerEl).setName("Rewrite strength")
      .setDesc("Sets how much the wording changes when passages are rewritten one by one. For a full English rewrite checked by our detector, only Rewrite mode is used.")
      .addDropdown((dropdown) => {
        dropdown.addOptions(STRENGTHS).setValue(this.plugin.settings.strength).onChange((value) =>
          this.plugin.updateSettings({ strength: value as RewriteSettings["strength"] }));
      });
  }
}

export class KeyPrompt extends Modal {
  constructor(app: App, private readonly plugin: AICheckerHumanizer) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("API key");
    addKeySetting(this.contentEl, this.plugin);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
