export const KEY_URL = "https://aicheckerhumanizer.com/account#api";
export const CREDITS_URL = "https://aicheckerhumanizer.com/pricing#api";
const BASE_URL = "https://aicheckerhumanizer.com/api/v1";
const NETWORK_ERROR = "Couldn't reach AI Checker Humanizer. Check your connection, then check your credit balance before trying again.";
export const UNEXPECTED_ERROR = "Something went wrong. Try again in a minute.";
const POLL_TIMEOUT =
  "We stopped waiting for the rewrite after 10 minutes. It may still finish and use credits. Check your balance before trying again.";
const POLL_INTERVAL = 3_000;
const POLL_LIMIT = 600_000;
const MAX_RETRY_DELAY = 30_000;
const MAX_RETRIES = 2;
const TERMINAL_STATUSES = new Set(["completed", "partial", "unchanged", "failed", "cancelled"]);

export const MODES = {
  standard: "Standard",
  academic: "Academic",
  casual: "Casual",
  concise: "Concise",
};

export const STRENGTHS = {
  light: "Light",
  medium: "Medium",
  heavy: "Heavy",
};

export interface RewriteSettings {
  mode: keyof typeof MODES;
  strength: keyof typeof STRENGTHS;
}

type VerdictLabel = "likely_ai" | "mixed" | "likely_human";

export interface Sentence {
  start: number;
  end: number;
  color: "ai" | "suspicious" | "human" | "unscored" | "unsupported" | null;
}

interface Credits {
  creditsCharged?: number;
  creditsRemaining?: number;
}

export interface Detection extends Credits {
  score: number | null;
  verdict: {
    basis: "dominant_language";
    language: string;
    label: VerdictLabel;
  } | {
    basis: "per_language";
    parts: { language: string; words: number; label: VerdictLabel }[];
  } | null;
  reason?: string | null;
  sentences?: Sentence[];
}

export interface HumanizeTask extends Credits {
  taskId: string;
  status?: string;
  reason?: string;
  message?: string;
  output?: string | null;
  skippedWords?: number;
}

export interface Balance {
  creditsRemaining: number;
  batches?: { remaining: number; expiresAt: string }[];
}

export interface HttpRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  headers?: Readonly<Record<string, string>>;
  body?: unknown;
}

type Transport = (request: HttpRequest) => Promise<HttpResponse>;
type Endpoint = "detect" | "startHumanize" | "poll" | "balance";

interface ErrorBody {
  error?: string;
  reason?: string;
  message?: string;
  creditsNeeded?: number;
  creditsRemaining?: number;
  retryAfter?: number;
  maxWords?: number;
  maxUnits?: number;
}

export class ApiError extends Error {
  constructor(message: string, readonly action?: "settings" | "buy") {
    super(message);
  }
}

function httpFallback(status: number): string {
  return `Something went wrong (error ${status}). Try again.`;
}

function redactKey(message: string, key: string): string {
  return key ? message.split(key).join("[redacted]") : message;
}

function asObject<T>(value: unknown): T | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as T : undefined;
}

function formatApiError(
  response: HttpResponse,
  body: ErrorBody | undefined,
  endpoint: Endpoint,
  key: string,
  mode: RewriteSettings["mode"] = "standard",
): ApiError {
  const { status } = response;
  if (status === 401) {
    return new ApiError(`Your API key didn't work. It may be mistyped or revoked. Enter it again, or create a new key at ${KEY_URL}`, "settings");
  }
  if (endpoint === "poll") {
    if (status === 404) {
      return new ApiError("We couldn't find this rewrite anymore. Check your credit balance before running Humanize selection again.");
    }
    if (status === 410) {
      return new ApiError("This rewrite expired before we could collect it. It may have used credits, so check your balance before running Humanize selection again.");
    }
  }
  if (status === 503) {
    // API docs (/docs/api#errors): 503 responses are not charged.
    return new ApiError("The service is busy right now. No credits were used. Try again in a minute.");
  }

  switch (`${status}/${body?.error}`) {
    case "402/insufficient_credits": {
      const { creditsNeeded, creditsRemaining } = body ?? {};
      const message = typeof creditsNeeded === "number" && typeof creditsRemaining === "number"
        ? `Not enough API credits: this needs ${integer(creditsNeeded)} and you have ${integer(creditsRemaining)}. No credits were used.`
        : "Not enough API credits for this request. No credits were used.";
      return new ApiError(message, "buy");
    }
    case "402/trial_paused":
      return new ApiError("Your trial credits are paused until midnight UTC. Paid credits still work. No credits were used.", "buy");
    case "429/rate_limited": {
      if (endpoint === "detect" && body?.reason === "too_many_concurrent") {
        return new ApiError("Too many checks are running on your account. Wait for one to finish, then try again. No credits were used.");
      }
      const delay = retryDelay(body, response.headers);
      const wait = delay === undefined ? "a few minutes" : formatWait(delay);
      return new ApiError(`You've reached the hourly limit for your API key. No credits were used. Try again in ${wait}.`);
    }
    case "429/api_paused":
      return new ApiError("Too many checks or rewrites today ended without a result, so new ones are paused until midnight UTC. No credits were used.");
    case "409/busy":
      return new ApiError("Another rewrite on your account is still running. Wait for it to finish, then try again.");
    case "409/in_progress":
      if (endpoint === "detect") {
        return new ApiError("This check is still running. Wait a moment, then check your credit balance before running it again.");
      }
      break;
    case "413/too_long": {
      const operation = endpoint === "detect" ? "check" : "rewrite";
      const detail = typeof body?.maxWords === "number"
        ? ` A ${operation} takes up to ${formatCount(body.maxWords, "word")}.`
        : "";
      return new ApiError(`The selection is too long.${detail} Select less text and try again.`);
    }
    case "413/too_many_units": {
      const limit = typeof body?.maxUnits === "number" ? ` (the limit is ${integer(body.maxUnits)})` : "";
      return new ApiError(`This selection splits into too many chunks to rewrite at once${limit}. Select fewer paragraphs, or part of a long one.`);
    }
    case "422/language_unsupported":
      return new ApiError("This text isn't in a language we support. We work with English, Spanish, Portuguese and French.");
    case "422/mode_unavailable":
      return new ApiError(`The ${MODES[mode]} mode isn't available for this language. Choose another rewrite mode in settings.`);
    case "422/nothing_to_rewrite":
      return new ApiError("There's nothing we can rewrite in this selection. Select at least one full sentence.");
  }

  const message = typeof body?.message === "string" && body.message ? body.message : httpFallback(status);
  return new ApiError(redactKey(message, key));
}

function retryDelay(body: ErrorBody | undefined, headers: HttpResponse["headers"]): number | undefined {
  if (typeof body?.retryAfter === "number" && Number.isFinite(body.retryAfter) && body.retryAfter >= 0) {
    return body.retryAfter * 1_000;
  }

  const header = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === "retry-after")?.[1].trim();
  if (header) {
    if (/^\d+$/.test(header)) return Number(header) * 1_000;
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return undefined;
}

function formatWait(milliseconds: number): string {
  return milliseconds < 60_000
    ? formatCount(Math.ceil(milliseconds / 1_000), "second")
    : `about ${formatCount(Math.ceil(milliseconds / 60_000), "minute")}`;
}

function sleep(milliseconds: number, deadline = Infinity): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.min(milliseconds, Math.max(0, deadline - Date.now()))));
}

function idempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function withTimeout<T>(request: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ApiError(NETWORK_ERROR)), milliseconds);
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class ApiClient {
  constructor(
    private readonly key: string,
    private readonly transport: Transport,
    private readonly signal?: AbortSignal,
  ) {}

  detect(text: string): Promise<Detection> {
    return this.request("detect", "/detect", { text });
  }

  startHumanize(text: string, settings: RewriteSettings): Promise<HumanizeTask> {
    return this.request("startHumanize", "/humanize", { text, mode: settings.mode, strength: settings.strength });
  }

  async getHumanizeTask(taskId: string, deadline = Date.now() + POLL_LIMIT): Promise<HumanizeTask> {
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(taskId)) {
      throw new ApiError(UNEXPECTED_ERROR);
    }
    return this.request("poll", `/humanize/${taskId}`, undefined, deadline);
  }

  getBalance(): Promise<Balance> {
    return this.request("balance", "/balance");
  }

  async pollHumanize(initial: HumanizeTask): Promise<HumanizeTask> {
    const deadline = Date.now() + POLL_LIMIT;
    let task = initial;
    while (!TERMINAL_STATUSES.has(task.status ?? "")) {
      if (this.signal?.aborted) throw new ApiError(NETWORK_ERROR);
      await sleep(POLL_INTERVAL, deadline);
      task = await this.getHumanizeTask(initial.taskId, deadline);
    }
    return task;
  }

  private async request<T>(
    endpoint: Endpoint,
    path: string,
    payload?: { text: string } & Partial<RewriteSettings>,
    deadline = Infinity,
  ): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.key}` };
    const isPost = payload !== undefined;
    const isPoll = endpoint === "poll";
    const request: HttpRequest = { url: BASE_URL + path, method: isPost ? "POST" : "GET", headers };

    if (isPost) {
      if (this.key && payload.text.includes(this.key)) {
        throw new ApiError("The selection contains your API key. Select text without the key and try again.");
      }
      headers["Content-Type"] = "application/json";
      headers["Idempotency-Key"] = idempotencyKey();
      request.body = JSON.stringify(payload);
    }

    const timeout = endpoint === "detect" ? 70_000 : 30_000;
    const expectedStatus = endpoint === "startHumanize" ? 202 : 200;

    for (let attempt = 0; ; attempt++) {
      if (this.signal?.aborted) throw new ApiError(NETWORK_ERROR);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ApiError(POLL_TIMEOUT);

      let response: HttpResponse;
      try {
        response = await withTimeout(this.transport(request), Math.min(timeout, remaining));
      } catch {
        if (deadline <= Date.now()) throw new ApiError(POLL_TIMEOUT);
        if (this.signal?.aborted || (!isPoll && (!isPost || attempt === MAX_RETRIES))) {
          throw new ApiError(NETWORK_ERROR);
        }
        await sleep(isPoll ? POLL_INTERVAL : 1_000, deadline);
        continue;
      }

      if (deadline <= Date.now()) throw new ApiError(POLL_TIMEOUT);
      if (response.status === expectedStatus) {
        const result = asObject<T>(response.body);
        if (result) return result;
        if (!isPoll) throw new ApiError(UNEXPECTED_ERROR);
      }

      const body = asObject<ErrorBody>(response.body);
      const delay = retryDelay(body, response.headers);
      if (isPoll && ![401, 404, 410].includes(response.status)) {
        await sleep(delay !== undefined && delay <= MAX_RETRY_DELAY ? delay : POLL_INTERVAL, deadline);
        continue;
      }

      const retryable = response.status === 503 || (endpoint === "detect" && (
        (response.status === 409 && body?.error === "in_progress") ||
        (response.status === 429 && body?.error === "rate_limited" && body.reason === "too_many_concurrent")
      ));
      if (!retryable || attempt === MAX_RETRIES || (delay ?? 0) > MAX_RETRY_DELAY) {
        throw formatApiError(response, body, endpoint, this.key, payload?.mode);
      }
      await sleep(delay ?? 1_000, deadline);
    }
  }
}

const LABELS: Record<VerdictLabel, string> = {
  likely_ai: "Likely AI-written",
  mixed: "Mixed",
  likely_human: "Likely human-written",
};

const LANGUAGES = new Map([["en", "English"], ["es", "Spanish"], ["pt", "Portuguese"], ["fr", "French"]]);
const DOCUMENT_ONLY_LANGUAGES = new Set(["es", "fr"]);
// API docs (/docs/api#detect): detection requests without a verdict are not charged.
const NO_VERDICT = new Map([
  ["too_short", "Not enough text for a verdict. Select at least 150 words of English, or 200 words of Spanish, Portuguese or French. No credits were used."],
  ["no_language_long_enough", "Your selection mixes languages and none of them has enough words for a verdict (150 in English, 200 in Spanish, Portuguese or French). Select a longer passage in one language. No credits were used."],
  ["too_many_unscored", "We couldn't analyze enough of this text for a verdict. No credits were used. Try again in a minute."],
]);

function integer(value: number): string {
  return value.toLocaleString("en-US");
}

function formatCount(value: number, unit: string): string {
  return `${integer(value)} ${unit}${value === 1 ? "" : "s"}`;
}

function creditUsage({ creditsCharged, creditsRemaining }: Credits): string {
  const parts = [];
  if (typeof creditsCharged === "number") parts.push(`${formatCount(creditsCharged, "credit")} used`);
  if (typeof creditsRemaining === "number") {
    parts.push(`${integer(creditsRemaining)}${parts.length ? "" : " credits"} left`);
  }
  return parts.length ? `${parts.join(", ")}.` : "";
}

export function formatDetection(result: Detection): string[] {
  const { verdict, reason, score, sentences } = result;
  const lines: string[] = [];

  if (verdict?.basis === "dominant_language") {
    lines.push(`AI score ${score}/100: ${LABELS[verdict.label]}.`);
  } else if (verdict?.basis === "per_language") {
    lines.push(`Overall AI score ${score}/100.`);
    for (const { language, words, label } of verdict.parts) {
      lines.push(`${LANGUAGES.get(language) ?? language.toUpperCase()} (${formatCount(words, "word")}): ${LABELS[label]}.`);
    }
  } else {
    lines.push(NO_VERDICT.get(reason ?? "") ?? "No verdict for this text. No credits were used.");
  }

  let flagged = 0;
  let scored = 0;
  for (const { color } of sentences ?? []) {
    if (color === "ai" || color === "suspicious") flagged++;
    if (color === "ai" || color === "suspicious" || color === "human") scored++;
  }
  if (scored) {
    lines.push(`The detector scored ${formatCount(scored, "sentence")} and flagged ${integer(flagged)} as AI-written or suspicious.`);
  }

  const credits = verdict ? creditUsage(result) : "";
  if (credits) lines.push(credits);
  if (verdict && !sentences?.some(({ color }) => color != null)) {
    const documentOnly = verdict.basis === "dominant_language"
      ? DOCUMENT_ONLY_LANGUAGES.has(verdict.language)
      : verdict.parts.length > 0 && verdict.parts.every(({ language }) => DOCUMENT_ONLY_LANGUAGES.has(language));
    if (documentOnly) lines.push("Spanish and French get a verdict for the whole text, so no sentences are highlighted.");
  }
  return lines;
}

export function formatHumanize(
  task: HumanizeTask,
  skippedWords: number,
): { message: string; output?: string } {
  if (task.status === "completed" || task.status === "partial") {
    if (typeof task.output !== "string" || !task.output.trim()) {
      const message = "The rewrite came back empty, so your text wasn't changed.";
      const charged = task.creditsCharged;
      if (charged === 0) return { message: `${message} No credits were used. Try again.` };
      if (typeof charged === "number" && charged > 0) {
        const verb = charged === 1 ? "was" : "were";
        return { message: `${message} ${formatCount(charged, "credit")} ${verb} used. Contact support@aicheckerhumanizer.com and we'll sort it out.` };
      }
      return { message };
    }

    const lines = ["Humanized.", creditUsage(task)];
    if (task.status === "partial") lines.push("Some passages couldn't be rewritten and were left unchanged. You weren't charged for them.");
    if (skippedWords > 0) {
      const detail = skippedWords === 1 ? "was skipped because its language" : "were skipped because their language";
      lines.push(`${formatCount(skippedWords, "word")} ${detail} or the selected mode isn't supported.`);
    }
    return { message: lines.filter(Boolean).join(" "), output: task.output };
  }
  // API docs (/docs/api#result), Task statuses: unchanged, failed and cancelled tasks are charged 0 credits.
  if (task.status === "unchanged") return { message: "The rewrite left your text as it was. No credits were used." };
  if (task.status === "failed" && task.reason === "not_humanized") {
    return { message: "No rewrite came back with a likely human-written rating from our detector, so your text is unchanged. No credits were used. Try again, or choose a different rewrite mode." };
  }
  if (task.status === "failed" && (task.reason === "queue_timeout" || task.reason === "unavailable")) {
    return { message: "The rewriter is busy right now. No credits were used. Try again in a minute." };
  }
  if (task.status === "failed") {
    return { message: "The rewrite failed. No credits were used. Try again in a minute." };
  }
  if (task.status === "cancelled") {
    return { message: "This rewrite was stopped. No credits were used." };
  }
  return { message: UNEXPECTED_ERROR };
}

export function formatBalance(balance: Balance): string {
  let message = `You have ${integer(balance.creditsRemaining)} API credits.`;
  if (balance.creditsRemaining === 0) return message;
  const eligible = balance.batches?.filter((batch) => batch.remaining > 0) ?? [];
  const next = eligible.reduce<(typeof eligible)[number] | undefined>((earliest, batch) => {
    return !earliest || Date.parse(batch.expiresAt) < Date.parse(earliest.expiresAt) ? batch : earliest;
  }, undefined);
  if (next) {
    const subject = next.remaining === balance.creditsRemaining ? "They" : `${integer(next.remaining)} of them`;
    message += ` ${subject} expire on ${next.expiresAt.slice(0, 10)}.`;
  }
  return message;
}

export function shouldReplaceSelection(sameFileInEditor: boolean, original: string, current: string | undefined): boolean {
  return sameFileInEditor && current === original;
}
