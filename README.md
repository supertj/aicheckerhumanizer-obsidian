# AI Checker Humanizer for Obsidian

Select a passage in a note and check whether it reads as AI-written, or rewrite it so it sounds more natural. It works through the <a href="https://aicheckerhumanizer.com/ai-detector-api">AI detector API</a> and the humanizer API from [AI Checker Humanizer](https://aicheckerhumanizer.com/), with your own API key.

## What it does

- **Check selection for AI** sends the selected text. When there's enough text for a verdict, it shows an AI score from 0 to 100 and a label: Likely AI-written, Mixed or Likely human-written; otherwise it tells you why there's no verdict. In English and Portuguese, sentences that look AI-written are highlighted in the note (red for likely AI, amber for suspicious). Spanish and French get a verdict for the text as a whole.
- **Humanize selection** rewrites the selected text and puts the result in place of the selection. It's a normal edit, so undo brings the original back. You can keep writing elsewhere in the note while it runs. If the selected text itself was edited, or the note was closed, the note isn't touched and the rewrite is copied to your clipboard instead (if copying isn't possible, the plugin shows the rewrite so you can copy it).
- **Show API credit balance** shows how many credits you have left.
- **Clear AI highlights** removes the sentence highlights.

All four are in the command palette. Check and Humanize are also in the editor's right-click menu when text is selected. The plugin adds no hotkeys; set your own in Settings → Hotkeys.

A verdict needs at least 150 words of English, or 200 words of Spanish, Portuguese or French. One check takes up to 10,000 words and one rewrite up to 3,000.

For English selections of 150 words or more, our detector checks the rewrite before it comes back. If the detector doesn't rate it as likely human, the note stays as it was and no credits are used.

## Get an API key

1. Sign in at [aicheckerhumanizer.com](https://aicheckerhumanizer.com/) with Google or a code sent to your email.
2. On your [account page](https://aicheckerhumanizer.com/account#api), create an API key. It starts with `ach_live_` and is shown only once.
3. In Obsidian, open Settings → Community plugins → AI Checker Humanizer, paste the key and click **Test key**.

Your first key comes with 5,000 trial credits for 30 days if your email is verified and isn't a disposable address. That's enough for about 1,000 words of rewriting, or 5,000 words of checks.

## Pricing

API credits are prepaid and separate from the website's plans. They last 12 months.

| Pack | Price | Credits |
|---|---|---|
| Starter | $10 | 250,000 |
| Growth | $50 | 1,500,000 (+20%) |
| Scale | $200 | 6,500,000 (+30%) |

A check costs 1 credit per scored word, and only when it returns a verdict. A rewrite costs 5 credits per original word of each chunk that was rewritten; chunks shorter than 10 words count as 10. Chunks that fail or come back unchanged cost nothing. With the Starter pack that works out to $0.04 per 1,000 words checked and $0.20 per 1,000 words rewritten. Current prices are on the [pricing page](https://aicheckerhumanizer.com/pricing#api).

## Settings

- **API key**: your `ach_live_` key.
- **Rewrite mode**: Standard (default), Academic, Casual or Concise.
- **Rewrite strength**: Light, Medium (default) or Heavy. How much the wording changes. English rewrites that our detector checks ignore this and use the rewrite mode.

## Network use, account and payment

- The plugin connects to one server, `https://aicheckerhumanizer.com/api/v1`, and only when you run a check, a rewrite or a balance check (including **Test key** in settings). Nothing is sent in the background.
- It needs an AI Checker Humanizer account and an API key. Beyond the trial credits, checks and rewrites need paid API credits.
- No telemetry, no analytics, no ads.

## Privacy

- A check sends only the selected text. A rewrite sends the selected text with your rewrite mode and strength. Every request carries your API key. Nothing else from the note or the vault is sent.
- The plugin saves your API key in Obsidian's secret storage, not in the plugin's settings file. If the key is missing on another device, paste it in again.
- What happens on our side is set out in the [privacy policy](https://aicheckerhumanizer.com/privacy): text sent for a check isn't stored in our database; a rewrite can be fetched for about 70 minutes, and its encrypted text is deleted at the next cleanup after that; for each request we keep the time, the key ID, the word count, the credits charged and our processing cost, without any text, for 90 days. The text is processed by the model providers behind our engine, which don't train on it; the policy names them.
- The full details are in our [privacy policy](https://aicheckerhumanizer.com/privacy).

## Install

From Obsidian: Settings → Community plugins → Browse, search for "AI Checker Humanizer", install and enable it.

Manually (Obsidian 1.11.4 or later): download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/supertj/aicheckerhumanizer-obsidian/releases/latest) into `<vault>/.obsidian/plugins/ai-checker-humanizer/`, then enable the plugin.

## Build

```sh
npm ci
npm run typecheck
npm test
npm run build
```

The API is documented at [aicheckerhumanizer.com/docs/api](https://aicheckerhumanizer.com/docs/api). Questions and bug reports: [GitHub issues](https://github.com/supertj/aicheckerhumanizer-obsidian/issues) or support@aicheckerhumanizer.com.

## License

MIT
