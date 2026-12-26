"use strict";

// #300 one structured judgement for src/turn-judge.js and src/emotion/jev.js.
// Gemini Decision 2 ("d2") is asked first when GEMINI_DECISION_API_KEY is set;
// Jev is the fallback. Without that key only Jev is asked, with the full budget.

const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const JEV_MODEL = "jev-latest";
const D2_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
const D2_MODEL = "gemini-decision-2";
const D2_COOLDOWN_MS = 60_000;
// Rate limited, or a rejected key (an invalid Gemini key answers 400).
const D2_COOLDOWN_REASONS = new Set(["http_429", "http_400", "http_401", "http_403"]);

let d2CooldownUntil = 0;

function d2Request(key, state, questions) {
  return [D2_ENDPOINT, {
    method: "POST",
    redirect: "error", // a custom key header would follow a redirect to another host
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ model: D2_MODEL, input: [{ type: "text", text: JSON.stringify(state) }], questions }),
  }];
}

function jevRequest(key, state, questions) {
  return [JEV_ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: JEV_MODEL, state, questions }),
  }];
}

// One HTTP call, body reading included, bounded by timeoutMs and the caller's
// signal. Resolves to { answers } or { reason }; never rejects.
async function attempt(buildRequest, { fetchImpl, validate, signal, timeoutMs }) {
  const controller = new AbortController();
  let stop;
  const stopped = new Promise((resolve) => {
    stop = (reason) => {
      resolve({ reason });
      controller.abort();
    };
  });
  const onAbort = () => stop("aborted");
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => stop("timeout"), timeoutMs);
  timer.unref?.();
  const ask = async () => {
    try {
      const [url, init] = buildRequest();
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      if (response?.ok !== true) {
        const status = Number(response?.status);
        return { reason: Number.isInteger(status) && status > 0 ? `http_${status}` : "http_error" };
      }
      const answers = (await response.json())?.answers;
      return validate(answers) ? { answers } : { reason: "invalid_answer" };
    } catch {
      // Upstream messages may carry request details; only the code leaves here.
      return { reason: "error" };
    }
  };
  try {
    return await Promise.race([stopped, ask()]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    controller.abort(); // an unread error body must not keep the request open
  }
}

/**
 * Never rejects. On failure `answers` is null and `reason` is a short code;
 * `fallbackReason` says why Jev was asked instead of D2 (null when it was not).
 *
 * @param {{ state: object, questions: object, timeoutMs?: number,
 *   signal?: AbortSignal|null, fetch?: Function, validate: (answers: any) => boolean }} options
 * @returns {Promise<{ answers: object|null, provider: "d2"|"jev"|null,
 *   fallbackReason: string|null, reason?: string }>}
 */
async function askDecision({ state, questions, timeoutMs = 800, signal = null, fetch: fetchImpl = globalThis.fetch, validate }) {
  const startedAt = performance.now();
  const budgetMs = Math.max(0, Number(timeoutMs) || 0);
  const failure = (reason, provider = null, fallbackReason = null) => ({ answers: null, provider, fallbackReason, reason });
  if (signal?.aborted) return failure("aborted");
  // Deliberately lazy: never registry/startup credentials.
  const d2Key = process.env.GEMINI_DECISION_API_KEY;
  const jevKey = process.env.TYPESAFE_API_KEY;
  if (!d2Key && !jevKey) return failure("no_key");
  if (typeof fetchImpl !== "function") return failure("no_fetch");
  const shared = { fetchImpl, validate, signal };

  let fallbackReason = null;
  let jevBudgetMs = budgetMs;
  if (d2Key) {
    // Skipping D2 only makes sense while Jev can answer instead.
    if (jevKey && startedAt < d2CooldownUntil) {
      fallbackReason = "cooldown";
    } else {
      const result = await attempt(() => d2Request(d2Key, state, questions),
        { ...shared, timeoutMs: jevKey ? budgetMs / 2 : budgetMs });
      if (result.answers) return { answers: result.answers, provider: "d2", fallbackReason: null };
      if (D2_COOLDOWN_REASONS.has(result.reason)) d2CooldownUntil = performance.now() + D2_COOLDOWN_MS;
      if (signal?.aborted) return failure("aborted", "d2");
      fallbackReason = result.reason;
      jevBudgetMs = budgetMs - (performance.now() - startedAt);
    }
    if (!jevKey) return failure(fallbackReason, "d2");
    if (jevBudgetMs <= 0) return failure("timeout", "d2", fallbackReason);
  }

  const result = await attempt(() => jevRequest(jevKey, state, questions), { ...shared, timeoutMs: jevBudgetMs });
  if (result.answers) return { answers: result.answers, provider: "jev", fallbackReason };
  return failure(result.reason, "jev", fallbackReason);
}

function resetD2CooldownForTest() {
  d2CooldownUntil = 0;
}

module.exports = { JEV_ENDPOINT, JEV_MODEL, D2_ENDPOINT, D2_MODEL, D2_COOLDOWN_MS, askDecision, resetD2CooldownForTest };
