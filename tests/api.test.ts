import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiClient, ApiError, KEY_URL, formatBalance, formatDetection, formatHumanize, shouldReplaceSelection,
} from "../src/api";
import type { Detection, HttpRequest, HttpResponse, HumanizeTask } from "../src/api";

const fakeKey = "ach_live_" + "x".repeat(32);
const taskId = "0f92ace1-57c9-4dd1-a675-5c3967295244";
const baseUrl = "https://aicheckerhumanizer.com/api/v1";
const networkMessage = "Couldn't reach AI Checker Humanizer. Check your connection, then check your credit balance before trying again.";
const pollTimeout = "We stopped waiting for the rewrite after 10 minutes. It may still finish and use credits. Check your balance before trying again.";
const serviceBusy = "The service is busy right now. No credits were used. Try again in a minute.";
const tooManyChecks = "Too many checks are running on your account. Wait for one to finish, then try again. No credits were used.";
const checkInProgress = "This check is still running. Wait a moment, then check your credit balance before running it again.";
const notHumanized = "No rewrite came back with a likely human-written rating from our detector, so your text is unchanged. No credits were used. Try again, or choose a different rewrite mode.";
const invalidKey = "Your API key didn't work. It may be mistyped or revoked. Enter it again, or create a new key at " + KEY_URL;
const expired = "This rewrite expired before we could collect it. It may have used credits, so check your balance before running Humanize selection again.";
const task = (status: HumanizeTask["status"], fields: Partial<HumanizeTask> = {}): HumanizeTask => ({
  taskId, status, ...fields,
});
const ok = (body: unknown = {}, status = 200): HttpResponse => ({ status, body });

function scenario(...replies: (HttpResponse | Error)[]) {
  const transport = vi.fn(async (_request: HttpRequest) => {
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected test request");
    if (reply instanceof Error) throw reply;
    return reply;
  });
  return { api: new ApiClient(fakeKey, transport), transport };
}

function capture<T>(promise: Promise<T>): Promise<T | ApiError> {
  return promise.catch((error: ApiError) => error);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
});

afterEach(() => vi.useRealTimers());

describe("requests", () => {
  it("sends unchanged text and settings to the expected URLs, with fresh UUID v4 keys for POSTs", async () => {
    const { api, transport } = scenario(ok(), ok(task("queued"), 202), ok(task("completed")), ok());
    await api.detect(" A sentence.\n");
    await api.startHumanize(" A sentence.\n", { mode: "concise", strength: "heavy" });
    await api.getHumanizeTask(taskId);
    await api.getBalance();
    const requests = transport.mock.calls.map(([request]) => request);

    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ["POST", baseUrl + "/detect"],
      ["POST", baseUrl + "/humanize"],
      ["GET", baseUrl + "/humanize/" + taskId],
      ["GET", baseUrl + "/balance"],
    ]);
    expect(requests[0].body).toBe(JSON.stringify({ text: " A sentence.\n" }));
    expect(requests[1].body).toBe(JSON.stringify({ text: " A sentence.\n", mode: "concise", strength: "heavy" }));
    expect(requests[0].headers["Idempotency-Key"]).not.toBe(requests[1].headers["Idempotency-Key"]);
    for (const request of requests) {
      expect(request.headers.Authorization).toBe("Bearer " + fakeKey);
      expect(request.body ?? "").not.toContain(fakeKey);
      if (request.method === "POST") {
        expect(request.headers["Content-Type"]).toBe("application/json");
        expect(request.headers["Idempotency-Key"]).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
      } else {
        expect(Object.keys(request.headers)).toEqual(["Authorization"]);
        expect(request.body).toBeUndefined();
      }
    }
  });

  it("does not send a selection containing the configured key", async () => {
    const { api, transport } = scenario();
    await expect(api.detect("API key: " + fakeKey)).rejects.toThrow("The selection contains your API key.");
    expect(transport).not.toHaveBeenCalled();
  });
});

describe("HTTP errors", () => {
  it("uses the settings action and fixed copy for 401", async () => {
    const { api } = scenario(ok({ message: "Unauthorized" }, 401));
    await expect(api.getBalance()).rejects.toMatchObject({
      message: invalidKey,
      action: "settings",
    });
  });

  it("includes both amounts and offers to buy credits on insufficient credits", async () => {
    const { api } = scenario(ok({
      error: "insufficient_credits",
      message: "The account needs more credits.",
      creditsNeeded: 1_234,
      creditsRemaining: 0,
    }, 402));
    await expect(api.detect("text")).rejects.toMatchObject({
      message: "Not enough API credits: this needs 1,234 and you have 0. No credits were used.",
      action: "buy",
    });
  });

  it.each([{ creditsNeeded: 123 }, { creditsRemaining: 0 }])("offers to buy credits with only %j", async (credits) => {
    const { api } = scenario(ok({ error: "insufficient_credits", message: "Not enough credits.", ...credits }, 402));
    await expect(api.detect("text")).rejects.toMatchObject({
      message: "Not enough API credits for this request. No credits were used.",
      action: "buy",
    });
  });

  it("explains the daily trial pause and offers to buy credits", async () => {
    const { api, transport } = scenario(ok({ error: "trial_paused", message: "API message." }, 402));
    await expect(api.detect("text")).rejects.toMatchObject({
      message: "Your trial credits are paused until midnight UTC. Paid credits still work. No credits were used.",
      action: "buy",
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    [undefined, undefined, "a few minutes"],
    [0, undefined, "0 seconds"],
    [1, undefined, "1 second"],
    [59, "120", "59 seconds"],
    [60, undefined, "about 1 minute"],
    [61, undefined, "about 2 minutes"],
    [undefined, "119", "about 2 minutes"],
    [60_000, undefined, "about 1,000 minutes"],
  ])("formats rate limit waits from retryAfter %s or Retry-After %s", async (retryAfter, header, wait) => {
    const { api, transport } = scenario({
      status: 429,
      headers: header === undefined ? undefined : { "Retry-After": header },
      body: { error: "rate_limited", message: "API message.", retryAfter },
    });
    await expect(api.detect("text")).rejects.toThrow(
      `You've reached the hourly limit for your API key. No credits were used. Try again in ${wait}.`,
    );
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    [429, "api_paused", "Too many checks or rewrites today ended without a result, so new ones are paused until midnight UTC. No credits were used."],
    [409, "busy", "Another rewrite on your account is still running. Wait for it to finish, then try again."],
    [413, "too_many_units", "This selection splits into too many chunks to rewrite at once. Select fewer paragraphs, or part of a long one."],
    [422, "language_unsupported", "This text isn't in a language we support. We work with English, Spanish, Portuguese and French."],
    [422, "mode_unavailable", "The Academic mode isn't available for this language. Choose another rewrite mode in settings."],
    [422, "nothing_to_rewrite", "There's nothing we can rewrite in this selection. Select at least one full sentence."],
  ])("uses plugin copy for %i %s", async (status, error, message) => {
    const { api, transport } = scenario(ok({ error, message: "API message." }, status));
    await expect(api.startHumanize("text", { mode: "academic", strength: "medium" })).rejects.toMatchObject({
      message,
      action: undefined,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("uses the word limit for the requested operation, if given", async () => {
    const { api } = scenario(
      ok({ error: "too_long", maxWords: 10_000 }, 413),
      ok({ error: "too_long", maxWords: 3_000 }, 413),
      ok({ error: "too_long", message: "API message." }, 413),
    );
    await expect(api.detect("text")).rejects.toThrow("The selection is too long. A check takes up to 10,000 words. Select less text and try again.");
    await expect(api.startHumanize("text", { mode: "standard", strength: "medium" })).rejects.toThrow(
      "The selection is too long. A rewrite takes up to 3,000 words. Select less text and try again.",
    );
    await expect(api.detect("text")).rejects.toThrow("The selection is too long. Select less text and try again.");
  });

  it("uses the rewrite chunk limit from the 413 response", async () => {
    const { api } = scenario(ok({ error: "too_many_units", maxUnits: 125 }, 413));
    await expect(api.startHumanize("text", { mode: "standard", strength: "medium" })).rejects.toMatchObject({
      message: "This selection splits into too many chunks to rewrite at once (the limit is 125). Select fewer paragraphs, or part of a long one.",
    });
  });

  it.each([
    [400, "bad_request"],
    [404, "not_found"],
    [422, "idempotency_conflict"],
    [500, "unknown"],
  ])("uses the API message verbatim for %i %s and does not retry a check", async (status, code) => {
    const { api, transport } = scenario(ok({ error: code, message: "Message from the API.\n  Details." }, status));
    await expect(api.detect("text")).rejects.toMatchObject({
      message: "Message from the API.\n  Details.",
      action: undefined,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "<html>Error</html>", { error: "bad_request" }, { message: 42 }, { message: "" }])(
    "uses the HTTP fallback for a missing message (%j)",
    async (body) => {
      const { api } = scenario({ status: 400, body });
      await expect(api.detect("text")).rejects.toThrow("Something went wrong (error 400). Try again.");
    },
  );

  it("uses the expired message for a 410 while polling only", async () => {
    const response = ok({ message: "Service message." }, 410);
    const { api, transport } = scenario(response, response);
    await expect(api.getHumanizeTask(taskId)).rejects.toThrow(expired);
    await expect(api.getBalance()).rejects.toThrow("Service message.");
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("redacts a key echoed in an API error message", async () => {
    const { api } = scenario(ok({ message: "Unexpected key " + fakeKey }, 400));
    await expect(api.getBalance()).rejects.toThrow("Unexpected key [redacted]");
  });

  it("uses the generic message for a malformed success response", async () => {
    const { api, transport } = scenario(ok("Unexpected HTML"));
    await expect(api.detect("text")).rejects.toThrow("Something went wrong. Try again in a minute.");
    await expect(api.getHumanizeTask("../balance")).rejects.toThrow("Something went wrong. Try again in a minute.");
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe("retries and timeouts", () => {
  it("retries a POST network failure, then 503, reusing the original request and idempotency key", async () => {
    const detection: Detection = { verdict: null, score: null };
    const { api, transport } = scenario(new Error("offline"), ok({ retryAfter: 2 }, 503), ok(detection));
    const outcome = capture(api.detect("text"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toEqual(detection);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(transport.mock.calls[1]).toEqual(transport.mock.calls[0]);
    expect(transport.mock.calls[2]).toEqual(transport.mock.calls[0]);
  });

  it("stops after two retries and returns a network message without exception details", async () => {
    const failure = new Error("untrusted details " + fakeKey);
    const { api, transport } = scenario(failure, failure, failure);
    const outcome = capture(api.startHumanize("text", { mode: "standard", strength: "medium" }));
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ message: networkMessage });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(transport.mock.calls[2]).toEqual(transport.mock.calls[0]);
  });

  it("does not retry a balance network failure", async () => {
    const { api, transport } = scenario(new Error("offline"));
    await expect(api.getBalance()).rejects.toThrow(networkMessage);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("waits for the detect 409 body delay and gives it precedence over the header", async () => {
    const response = {
      status: 409,
      body: { error: "in_progress", retryAfter: 2 },
      headers: { "Retry-After": "90" },
    };
    const { api, transport } = scenario(response, ok());
    const outcome = capture(api.detect("text"));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toEqual({});
    expect(transport.mock.calls[1]).toEqual(transport.mock.calls[0]);
  });

  it("does not retry a humanize 409 in_progress", async () => {
    const { api, transport } = scenario(ok({ error: "in_progress", message: "Already running." }, 409));
    await expect(api.startHumanize("text", { mode: "standard", strength: "medium" })).rejects.toThrow("Already running.");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("uses the fixed check-in-progress message after retrying detect twice", async () => {
    const pending = ok({ error: "in_progress", message: "API message.", retryAfter: 1 }, 409);
    const { api, transport } = scenario(pending, pending, pending);
    const outcome = capture(api.detect("text"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await outcome).toMatchObject({ message: checkInProgress });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("retries concurrent detects after the server delay with the same idempotency key", async () => {
    const limited = ok({ error: "rate_limited", reason: "too_many_concurrent", retryAfter: 30 }, 429);
    const detection: Detection = { verdict: null, score: null };
    const { api, transport } = scenario(limited, ok(detection));
    const outcome = capture(api.detect("text"));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toEqual(detection);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1]).toEqual(transport.mock.calls[0]);
  });

  it("shows the concurrent-check message after two retries", async () => {
    const limited = ok({ error: "rate_limited", reason: "too_many_concurrent", retryAfter: 2 }, 429);
    const { api, transport } = scenario(limited, limited, limited);
    const outcome = capture(api.detect("text"));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await outcome).toMatchObject({ message: tooManyChecks });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(transport.mock.calls[2]).toEqual(transport.mock.calls[0]);
  });

  it("shows the concurrent-check message without retrying when the delay exceeds 30 seconds", async () => {
    const { api, transport } = scenario(ok({ error: "rate_limited", reason: "too_many_concurrent", retryAfter: 31 }, 429));
    await expect(api.detect("text")).rejects.toThrow(tooManyChecks);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("does not retry 429 on balance or humanize submission", async () => {
    const limited = ok({ message: "Rate limited.", retryAfter: 0 }, 429);
    const { api, transport } = scenario(limited, limited);
    await expect(api.getBalance()).rejects.toThrow("Rate limited.");
    await expect(api.startHumanize("text", { mode: "casual", strength: "light" })).rejects.toThrow("Rate limited.");
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    { body: { message: "Wait longer.", retryAfter: 31 } },
    { body: { message: "Wait longer." }, headers: { "Retry-After": "31" } },
    { body: { message: "Wait longer." }, headers: { "Retry-After": "Sat, 28 Nov 2026 00:00:31 GMT" } },
  ])("stops when the advertised delay exceeds 30 seconds", async (fields) => {
    const { api, transport } = scenario({ status: 503, ...fields });
    await expect(api.detect("text")).rejects.toThrow(serviceBusy);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("retries a balance 503 at most twice and shows the fixed service message", async () => {
    const { api, transport } = scenario(
      ok({}, 503),
      ok({}, 503),
      ok({ error: "unknown_code", message: "Still busy." }, 503),
    );
    const outcome = capture(api.getBalance());
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ message: serviceBusy });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["detect", 70_000],
    ["humanize", 30_000],
  ] as const)("times out a %s POST after %i ms per attempt", async (endpoint, duration) => {
    const transport = vi.fn(() => new Promise<HttpResponse>(() => {}));
    const api = new ApiClient(fakeKey, transport);
    const outcome = capture<Detection | HumanizeTask>(endpoint === "detect"
      ? api.detect("text")
      : api.startHumanize("text", { mode: "standard", strength: "medium" }));
    await vi.advanceTimersByTimeAsync(duration - 1);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ message: networkMessage });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("times out a balance GET after 30 seconds without retrying", async () => {
    const transport = vi.fn(() => new Promise<HttpResponse>(() => {}));
    const api = new ApiClient(fakeKey, transport);
    const settled = vi.fn();
    const outcome = capture(api.getBalance()).then(settled);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ message: networkMessage }));
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe("humanize polling", () => {
  it.each(["completed", "partial", "unchanged", "failed", "cancelled"] as const)(
    "polls every three seconds through queued/running to %s",
    async (status) => {
      const terminal = task(status);
      const { api, transport } = scenario(ok(task("queued")), ok(task("running")), ok(terminal));
      const outcome = capture(api.pollHumanize(task("queued")));
      expect(transport).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_999);
      expect(transport).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(transport).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await outcome).toEqual(terminal);
      expect(transport).toHaveBeenCalledTimes(3);
      expect(transport.mock.calls.every(([request]) => request.url === baseUrl + "/humanize/" + taskId)).toBe(true);
    },
  );

  it("returns a terminal task replayed by the initial POST without polling", async () => {
    const terminal = task("completed", { output: "Already rewritten" });
    const { api, transport } = scenario();
    await expect(api.pollHumanize(terminal)).resolves.toEqual(terminal);
    expect(transport).not.toHaveBeenCalled();
  });

  it("polls a replayed POST that omits status and GET results with missing or unknown status", async () => {
    const completed = task("completed", { output: "Rewritten" });
    const { api, transport } = scenario(
      ok({ taskId, replayed: true }, 202),
      ok({ taskId }),
      ok(task("processing")),
      ok(completed),
    );
    const initial = await api.startHumanize("text", { mode: "standard", strength: "medium" });
    expect(initial.status).toBeUndefined();
    const outcome = capture(api.pollHumanize(initial));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(await outcome).toEqual(completed);
    expect(transport.mock.calls.map(([request]) => request.method)).toEqual(["POST", "GET", "GET", "GET"]);
  });

  it("keeps polling past two retries and applies bounded Retry-After delays", async () => {
    const completed = task("completed", { output: "Rewritten" });
    const { api, transport } = scenario(
      new Error("offline"),
      { status: 429, headers: { "rEtRy-AfTeR": "30" } },
      ok({ retryAfter: 31 }, 503),
      ok({ retryAfter: 2 }, 502),
      ok({ retryAfter: 1 }, 500),
      ok("Malformed response"),
      ok({ error: "bad_request" }, 400),
      ok(completed),
    );
    const outcome = capture(api.pollHumanize(task("running")));
    const waits = [3_000, 3_000, 30_000, 3_000, 2_000, 1_000, 3_000, 3_000];
    for (const [attempt, wait] of waits.entries()) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(transport).toHaveBeenCalledTimes(attempt);
      await vi.advanceTimersByTimeAsync(1);
      expect(transport).toHaveBeenCalledTimes(attempt + 1);
    }
    expect(await outcome).toEqual(completed);
    expect(transport.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
  });

  it("resumes polling three seconds after a GET times out", async () => {
    const completed = task("completed");
    const transport = vi.fn()
      .mockImplementationOnce(() => new Promise<HttpResponse>(() => {}))
      .mockResolvedValueOnce(ok(completed));
    const api = new ApiClient(fakeKey, transport);
    const outcome = capture(api.pollHumanize(task("running")));
    await vi.advanceTimersByTimeAsync(35_999);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toEqual(completed);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    [401, invalidKey],
    [404, "We couldn't find this rewrite anymore. Check your credit balance before running Humanize selection again."],
    [410, expired],
  ])("ends polling immediately on HTTP %i", async (status, message) => {
    const { api, transport } = scenario(ok({ message: "No such task.", retryAfter: 1 }, status));
    const outcome = capture(api.pollHumanize(task("running")));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await outcome).toMatchObject({ message });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("keeps retrying poll failures until the deadline, even when the next delay would extend past it", async () => {
    const transport = vi.fn(async () => ok({ retryAfter: 30 }, 429));
    const api = new ApiClient(fakeKey, transport);
    const settled = vi.fn();
    const outcome = capture(api.pollHumanize(task("queued"))).then(settled);
    await vi.advanceTimersByTimeAsync(599_999);
    expect(transport).toHaveBeenCalledTimes(20);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ message: pollTimeout }));
    expect(transport).toHaveBeenCalledTimes(20);
  });

  it("stops polling after ten minutes even if a GET is still waiting", async () => {
    const startedAt = Date.now();
    const transport = vi.fn(async () => {
      if (Date.now() - startedAt >= 597_000) return new Promise<HttpResponse>(() => {});
      return ok(task("running"));
    });
    const api = new ApiClient(fakeKey, transport);
    const settled = vi.fn();
    const outcome = capture(api.pollHumanize(task("queued"))).then(settled);
    await vi.advanceTimersByTimeAsync(599_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ message: pollTimeout }));
    expect(transport).toHaveBeenCalledTimes(199);
  });
});

describe("detection messages", () => {
  it.each([
    ["likely_ai", "Likely AI-written"],
    ["mixed", "Mixed"],
    ["likely_human", "Likely human-written"],
  ] as const)("formats the dominant verdict %s and counts only scored sentences", (label, display) => {
    expect(formatDetection({
      score: 73,
      verdict: { basis: "dominant_language", language: "en", label },
      sentences: (["ai", "suspicious", "human", "unscored", "unsupported", null] as const).map((color) => ({
        start: 0, end: 1, color,
      })),
      creditsCharged: 1_000,
      creditsRemaining: 12_345,
    })).toEqual([
      "AI score 73/100: " + display + ".",
      "The detector scored 3 sentences and flagged 2 as AI-written or suspicious.",
      "1,000 credits used, 12,345 left.",
    ]);
  });

  it("formats every language part and falls back to the uppercase code", () => {
    expect(formatDetection({
      score: 50,
      verdict: {
        basis: "per_language",
        parts: ["en", "es", "pt", "fr", "de"].map((language) => ({ language, words: language === "de" ? 1 : 1_250, label: "mixed" })),
      },
      creditsCharged: 6_250,
      sentences: [{ start: 0, end: 1, color: "unsupported" }],
    })).toEqual([
      "Overall AI score 50/100.",
      "English (1,250 words): Mixed.",
      "Spanish (1,250 words): Mixed.",
      "Portuguese (1,250 words): Mixed.",
      "French (1,250 words): Mixed.",
      "DE (1 word): Mixed.",
      "6,250 credits used.",
    ]);
  });

  it.each([[1, "1 sentence"], [2, "2 sentences"]] as const)("formats %i scored sentences and one credit", (scored, sentenceCount) => {
    expect(formatDetection({
      score: 50,
      verdict: { basis: "dominant_language", language: "en", label: "mixed" },
      sentences: (["ai", "human"] as const).slice(0, scored).map((color, start) => ({ start, end: start + 1, color })),
      creditsCharged: 1,
      creditsRemaining: 20,
    })).toEqual([
      "AI score 50/100: Mixed.",
      `The detector scored ${sentenceCount} and flagged 1 as AI-written or suspicious.`,
      "1 credit used, 20 left.",
    ]);
  });

  it.each(["es", "fr"])("explains why a %s verdict with no sentence colors has no highlights", (language) => {
    expect(formatDetection({
      score: 50,
      verdict: { basis: "dominant_language", language, label: "mixed" },
      sentences: [{ start: 0, end: 1, color: null }],
      creditsCharged: 200,
      creditsRemaining: 500,
    })).toEqual([
      "AI score 50/100: Mixed.",
      "200 credits used, 500 left.",
      "Spanish and French get a verdict for the whole text, so no sentences are highlighted.",
    ]);
  });

  it.each(["en", "pt"])("adds no explanation for a %s verdict without sentence colors", (language) => {
    expect(formatDetection({
      score: 50,
      verdict: { basis: "dominant_language", language, label: "mixed" },
      sentences: [{ start: 0, end: 1, color: null }],
    })).toEqual(["AI score 50/100: Mixed."]);
  });

  it.each([
    ["fr", ["French (200 words): Mixed.", "Spanish and French get a verdict for the whole text, so no sentences are highlighted."]],
    ["en", ["English (200 words): Mixed."]],
  ])("checks both verdict parts for es and %s before explaining absent highlights", (language, extraLines) => {
    expect(formatDetection({
      score: 50,
      verdict: {
        basis: "per_language",
        parts: ["es", language].map((language) => ({ language, label: "mixed", words: 200 })),
      },
    })).toEqual(["Overall AI score 50/100.", "Spanish (200 words): Mixed.", ...extraLines]);
  });

  it.each([
    ["too_short", "Not enough text for a verdict. Select at least 150 words of English, or 200 words of Spanish, Portuguese or French. No credits were used."],
    ["no_language_long_enough", "Your selection mixes languages and none of them has enough words for a verdict (150 in English, 200 in Spanish, Portuguese or French). Select a longer passage in one language. No credits were used."],
    ["too_many_unscored", "We couldn't analyze enough of this text for a verdict. No credits were used. Try again in a minute."],
    ["unknown", "No verdict for this text. No credits were used."],
    [null, "No verdict for this text. No credits were used."],
  ])("formats no verdict for %s and omits the credit line", (reason, message) => {
    expect(formatDetection({ verdict: null, score: null, reason, creditsCharged: 0, creditsRemaining: 1_000 })).toEqual([message]);
  });
});

describe("humanize and balance messages", () => {
  it("includes output, credits and skipped words from the initial response on a partial rewrite", () => {
    expect(formatHumanize(task("partial", { output: "result", creditsCharged: 1_000, creditsRemaining: 0 }), 2_000))
      .toEqual({
        output: "result",
        message: "Humanized. 1,000 credits used, 0 left. Some passages couldn't be rewritten and were left unchanged. You weren't charged for them. 2,000 words were skipped because their language or the selected mode isn't supported.",
      });
  });

  it.each([
    ["completed", "", 2_000, " 2,000 credits were used. Contact support@aicheckerhumanizer.com and we'll sort it out."],
    ["partial", "  \n\t", 0, " No credits were used. Try again."],
    ["completed", null, undefined, ""],
    ["partial", undefined, undefined, ""],
  ] as const)("omits empty %s output %j and reports known charges", (status, output, creditsCharged, detail) => {
    expect(formatHumanize(task(status, { output, creditsCharged }), 0)).toEqual({
      message: "The rewrite came back empty, so your text wasn't changed." + detail,
    });
  });

  it.each([
    [task("unchanged"), "The rewrite left your text as it was. No credits were used."],
    [task("failed", { reason: "not_humanized", message: "Please try again with a new Idempotency-Key." }), notHumanized],
    [task("failed", { reason: "not_humanized" }), notHumanized],
    [task("failed", { reason: "queue_timeout" }), "The rewriter is busy right now. No credits were used. Try again in a minute."],
    [task("failed", { reason: "unavailable" }), "The rewriter is busy right now. No credits were used. Try again in a minute."],
    [task("failed", { reason: "other" }), "The rewrite failed. No credits were used. Try again in a minute."],
    [task("failed"), "The rewrite failed. No credits were used. Try again in a minute."],
    [task("cancelled"), "This rewrite was stopped. No credits were used."],
  ] as const)("formats %j without exposing output", (result, message) => {
    expect(formatHumanize({ ...result, output: "ignored" }, 0)).toEqual({ message });
  });

  it("finds the earliest expiry with remaining credits regardless of batch order", () => {
    expect(formatBalance({
      creditsRemaining: 21_000,
      batches: [
        { remaining: 0, expiresAt: "2026-12-01T00:00:00Z" },
        { remaining: 18_000, expiresAt: "2027-05-28T00:00:00Z" },
        { remaining: 3_000, expiresAt: "2026-12-10T00:00:00Z" },
      ],
    })).toBe("You have 21,000 API credits. 3,000 of them expire on 2026-12-10.");
    expect(formatBalance({ creditsRemaining: 0 })).toBe("You have 0 API credits.");
  });

  it("uses one expiry line for the full balance", () => {
    expect(formatBalance({
      creditsRemaining: 3_000,
      batches: [{ remaining: 3_000, expiresAt: "2026-12-10T00:00:00Z" }],
    })).toBe("You have 3,000 API credits. They expire on 2026-12-10.");
  });
});

describe("rewrite placement", () => {
  it.each([
    [true, "original", true],
    [true, "Original", false],
    [true, "original ", false],
    [true, undefined, false],
    [false, "original", false],
  ])("replaces only matching text in the same file and editor (%s, %s)", (sameEditorAndFile, current, replace) => {
    expect(shouldReplaceSelection(sameEditorAndFile, "original", current)).toBe(replace);
  });
});
