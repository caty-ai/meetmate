"use strict";

// #300 src/decision-client.js and its two callers. fetch is always injected;
// nothing here reaches the network. Timeout tests use real timers.

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  JEV_ENDPOINT, D2_ENDPOINT, D2_COOLDOWN_MS, askDecision, resetD2CooldownForTest,
} = require("../src/decision-client");
const { judgeTurn, buildQuestions } = require("../src/turn-judge");
const { judgeEmotion } = require("../src/emotion");
const { questions: emotionQuestions } = require("../src/emotion/jev-questions");

const D2_KEY = ["synthetic", "d2", "value"].join("-");
const JEV_KEY = ["synthetic", "jev", "value"].join("-");
const STATE = { assistant_name: "Caty", recent_lines: [], latest_line: "参加者A: これ見てもらえる？" };
const QUESTIONS = { ok: { type: "noul", instructions: "ok" } };
const JEV_THRESHOLDS = { addressedMin: 0.75, finishedMin: 0.75 };
const validate = (answers) => typeof answers?.ok?.noul === "number";

const answer = (answers) => ({ ok: true, status: 200, json: async () => ({ answers }) });
const ok = (noul) => answer({ ok: { noul } });
const status = (code) => ({ ok: false, status: code });
const scores = (addressed, finished) => answer({ addressed: { noul: addressed }, finished: { noul: finished } });
const hangUntilAborted = (init) => new Promise((_resolve, reject) => {
  init.signal.addEventListener("abort", () => reject(new Error("AbortError")), { once: true });
});

const unhandled = [];
process.on("unhandledRejection", (reason) => unhandled.push(reason));

function stubFetch({ d2, jev }) {
  const calls = [];
  const fetch = async (url, init) => {
    const provider = url === D2_ENDPOINT ? "d2" : "jev";
    calls.push({ provider, url, init });
    return (provider === "d2" ? d2 : jev)(init);
  };
  return { fetch, calls, providers: () => calls.map((call) => call.provider) };
}

function decisionTest(name, keys, fn) {
  test(name, { concurrency: false }, async (t) => {
    const names = ["GEMINI_DECISION_API_KEY", "TYPESAFE_API_KEY"];
    const previous = names.map((key) => process.env[key]);
    const set = (key, value) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
    names.forEach((key, index) => set(key, keys[index]));
    resetD2CooldownForTest();
    unhandled.length = 0;
    try {
      await fn(t);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(unhandled, [], "no unhandled rejection");
    } finally {
      names.forEach((key, index) => set(key, previous[index]));
      resetD2CooldownForTest();
    }
  });
}

const ask = (fetch, extra = {}) => askDecision({ state: STATE, questions: QUESTIONS, validate, fetch, ...extra });
const BOTH = [D2_KEY, JEV_KEY];

decisionTest("Decision 2 answers first and Jev is not asked", BOTH, async () => {
  const stub = stubFetch({ d2: () => ok(0.4), jev: () => ok(0.9) });
  assert.deepEqual(await ask(stub.fetch), { answers: { ok: { noul: 0.4 } }, provider: "d2", fallbackReason: null });
  assert.deepEqual(stub.providers(), ["d2"]);
  const { url, init } = stub.calls[0];
  assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/decisions");
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, { "x-goog-api-key": D2_KEY, "Content-Type": "application/json" });
  assert.deepEqual(JSON.parse(init.body), {
    model: "gemini-decision-2", input: [{ type: "text", text: JSON.stringify(STATE) }], questions: QUESTIONS,
  });
});

decisionTest("every Decision 2 failure goes to Jev at once with a reason; only 429 and a rejected key start the cooldown", BOTH, async () => {
  const cases = [
    [() => status(500), "http_500", false],
    [() => status(400), "http_400", true],
    [() => status(429), "http_429", true],
    [() => status(401), "http_401", true],
    [() => status(403), "http_403", true],
    [() => { throw new Error("network down"); }, "error", false],
    [() => ({ ok: true, json: async () => { throw new Error("bad json"); } }), "error", false],
    [() => answer({}), "invalid_answer", false],
    [() => ({ ok: true, json: async () => null }), "invalid_answer", false],
  ];
  for (const [d2, reason, cools] of cases) {
    resetD2CooldownForTest();
    const stub = stubFetch({ d2, jev: () => ok(0.9) });
    assert.deepEqual(await ask(stub.fetch), { answers: { ok: { noul: 0.9 } }, provider: "jev", fallbackReason: reason });
    assert.deepEqual(stub.providers(), ["d2", "jev"], reason);
    const next = await ask(stub.fetch);
    assert.equal(next.fallbackReason, cools ? "cooldown" : reason);
    assert.deepEqual(stub.providers().slice(2), cools ? ["jev"] : ["d2", "jev"], reason);
  }
});

decisionTest("a failed Decision 2 request is closed before Jev is asked, and never follows a redirect", BOTH, async () => {
  let closed = null;
  const stub = stubFetch({ d2: () => status(503), jev: () => { closed = stub.calls[0].init.signal.aborted; return ok(0.9); } });
  assert.equal((await ask(stub.fetch)).provider, "jev");
  assert.equal(closed, true);
  assert.equal(stub.calls[0].init.redirect, "error");
});

decisionTest("the cooldown lasts 60 s and Decision 2 is asked again afterwards", BOTH, async (t) => {
  let now = 1_000;
  t.mock.method(performance, "now", () => now);
  let limited = true;
  const stub = stubFetch({ d2: () => (limited ? status(429) : ok(0.4)), jev: () => ok(0.9) });
  await ask(stub.fetch);
  limited = false;
  assert.equal(D2_COOLDOWN_MS, 60_000);
  now += 59_999;
  assert.equal((await ask(stub.fetch)).fallbackReason, "cooldown");
  now += 1;
  assert.equal((await ask(stub.fetch)).provider, "d2");
  assert.deepEqual(stub.providers(), ["d2", "jev", "jev", "d2"]);
});

decisionTest("a hanging Decision 2 is aborted at half the budget and Jev answers inside 800 ms", BOTH, async () => {
  for (const d2 of [hangUntilAborted, () => ({ ok: true, json: () => new Promise(() => {}) })]) {
    const startedAt = performance.now();
    let jevStartedAt = null;
    const stub = stubFetch({
      d2,
      jev: async () => {
        jevStartedAt = performance.now() - startedAt;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return ok(0.9);
      },
    });
    const result = await ask(stub.fetch, { timeoutMs: 800 });
    const elapsed = performance.now() - startedAt;
    assert.deepEqual([result.provider, result.fallbackReason], ["jev", "timeout"]);
    assert.equal(stub.calls[0].init.signal.aborted, true, "the Decision 2 request is cancelled");
    assert.ok(jevStartedAt >= 390 && jevStartedAt < 600, `Jev started at ${jevStartedAt}`);
    assert.ok(elapsed < 800, `took ${elapsed}`);
  }
});

decisionTest("both hanging: the total stays at the caller's timeout and both requests are cancelled", BOTH, async () => {
  const stub = stubFetch({ d2: hangUntilAborted, jev: hangUntilAborted });
  const startedAt = performance.now();
  const result = await ask(stub.fetch, { timeoutMs: 300 });
  const elapsed = performance.now() - startedAt;
  assert.deepEqual(result, { answers: null, provider: "jev", fallbackReason: "timeout", reason: "timeout" });
  assert.ok(elapsed >= 280 && elapsed < 420, `took ${elapsed}; a full second budget would take 450`);
  assert.deepEqual(stub.calls.map((call) => call.init.signal.aborted), [true, true]);
});

decisionTest("both failing reports the Jev reason and the Decision 2 reason", BOTH, async () => {
  const stub = stubFetch({ d2: () => status(503), jev: () => status(500) });
  assert.deepEqual(await ask(stub.fetch), { answers: null, provider: "jev", fallbackReason: "http_503", reason: "http_500" });
});

decisionTest("a caller abort cancels the request in flight and never starts the fallback", BOTH, async () => {
  const early = new AbortController();
  early.abort();
  const none = stubFetch({ d2: () => ok(1), jev: () => ok(1) });
  assert.equal((await ask(none.fetch, { signal: early.signal })).reason, "aborted");
  assert.equal(none.calls.length, 0);

  const stages = [
    ["Decision 2 request", { d2: hangUntilAborted }, ["d2"]],
    ["Decision 2 body", { d2: () => ({ ok: true, json: () => new Promise(() => {}) }) }, ["d2"]],
    ["Jev request", { d2: () => status(500), jev: hangUntilAborted }, ["d2", "jev"]],
    ["Jev body", { d2: () => status(500), jev: () => ({ ok: true, json: () => new Promise(() => {}) }) }, ["d2", "jev"]],
  ];
  for (const [stage, responders, expected] of stages) {
    const controller = new AbortController();
    const stub = stubFetch({ jev: () => ok(1), ...responders });
    const pending = ask(stub.fetch, { signal: controller.signal, timeoutMs: 5_000 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(stub.providers(), expected, stage);
    controller.abort();
    assert.equal((await pending).reason, "aborted", stage);
    assert.equal(stub.calls.at(-1).init.signal.aborted, true, stage);
    assert.deepEqual(stub.providers(), expected, `${stage}: nothing is asked after the abort`);
  }
});

decisionTest("without the Decision 2 key both callers send exactly the pre-#300 Jev request with the full budget", [undefined, JEV_KEY], async () => {
  const stub = stubFetch({
    jev: (init) => (JSON.parse(init.body).questions.emotion ? answer({ emotion: { choice: "joy" }, strong: { noul: 0.5 } }) : scores(0.9, 0.9)),
  });
  const judged = await judgeTurn({ state: STATE, ...JEV_THRESHOLDS, fetch: stub.fetch });
  assert.deepEqual([judged.decision, judged.provider, judged.fallbackReason], ["speak", "jev", null]);
  assert.deepEqual(await judgeEmotion("Hello", { mode: "jev", role: "reply", fetch: stub.fetch }), { emotion: "joy", intensity: 0.5 });
  const bodies = [
    { model: "jev-latest", state: STATE, questions: buildQuestions() },
    { model: "jev-latest", state: { speaker: "the speaker", line: "Hello" }, questions: emotionQuestions(false) },
  ];
  assert.equal(stub.calls.length, 2);
  stub.calls.forEach(({ url, init }, index) => {
    assert.equal(url, JEV_ENDPOINT);
    assert.equal(init.method, "POST");
    assert.equal(JSON.stringify(init.headers), JSON.stringify({ Authorization: `Bearer ${JEV_KEY}`, "Content-Type": "application/json" }));
    assert.equal(init.body, JSON.stringify(bodies[index]));
  });

  const slow = stubFetch({ jev: async () => { await new Promise((resolve) => setTimeout(resolve, 200)); return ok(0.9); } });
  assert.equal((await ask(slow.fetch, { timeoutMs: 300 })).provider, "jev", "Jev is not cut at half the budget");
});

decisionTest("with only the Decision 2 key it is used alone with the full budget", [D2_KEY, undefined], async () => {
  const slow = stubFetch({ d2: async () => { await new Promise((resolve) => setTimeout(resolve, 200)); return ok(0.4); } });
  assert.equal((await ask(slow.fetch, { timeoutMs: 300 })).provider, "d2");
  const limited = stubFetch({ d2: () => status(429) });
  assert.deepEqual(await ask(limited.fetch), { answers: null, provider: "d2", fallbackReason: null, reason: "http_429" });
  assert.deepEqual(await ask(limited.fetch), { answers: null, provider: "d2", fallbackReason: null, reason: "http_429" }, "no cooldown without Jev");
  assert.deepEqual(limited.providers(), ["d2", "d2"]);
});

decisionTest("each judge has its own reply thresholds; the caller's apply to Jev only", BOTH, async () => {
  const cases = [
    [0.25, 0.8, "speak", "ignore"],
    [0.25, 0.79, "wait", "ignore"],
    [0.24, 0.99, "ignore", "ignore"],
    [0.75, 0.75, "wait", "speak"],
  ];
  for (const [addressed, finished, d2Decision, jevDecision] of cases) {
    const viaD2 = await judgeTurn({ state: STATE, ...JEV_THRESHOLDS, fetch: stubFetch({ d2: () => scores(addressed, finished) }).fetch });
    assert.deepEqual([viaD2.provider, viaD2.decision], ["d2", d2Decision], `d2 ${addressed}/${finished}`);
    const viaJev = await judgeTurn({ state: STATE, ...JEV_THRESHOLDS, fetch: stubFetch({ d2: () => status(500), jev: () => scores(addressed, finished) }).fetch });
    assert.deepEqual([viaJev.provider, viaJev.fallbackReason, viaJev.decision], ["jev", "http_500", jevDecision], `jev ${addressed}/${finished}`);
  }
});

decisionTest("spoken and listening emotion use the same chain and keep their result shape", BOTH, async () => {
  const joy = answer({ emotion: { choice: "joy" }, strong: { noul: 0.6 } });
  for (const options of [{ role: "reply" }, { listening: true }]) {
    const first = stubFetch({ d2: () => joy });
    assert.deepEqual(await judgeEmotion("Hello", { mode: "jev", ...options, fetch: first.fetch }), { emotion: "joy", intensity: 0.6 });
    assert.deepEqual(first.providers(), ["d2"]);
    const fallback = stubFetch({ d2: () => answer({ emotion: { choice: "bored" }, strong: { noul: 0.6 } }), jev: () => joy });
    assert.deepEqual(await judgeEmotion("Hello", { mode: "jev", ...options, fetch: fallback.fetch }), { emotion: "joy", intensity: 0.6 });
    assert.deepEqual(fallback.providers(), ["d2", "jev"]);
  }
});

decisionTest("no key material appears in any result", BOTH, async () => {
  const leak = () => { throw new Error(`${D2_KEY} ${JEV_KEY}`); };
  const results = [
    await ask(stubFetch({ d2: leak, jev: leak }).fetch),
    await judgeTurn({ state: STATE, ...JEV_THRESHOLDS, fetch: stubFetch({ d2: leak, jev: leak }).fetch }),
  ];
  const text = JSON.stringify(results);
  assert.equal(text.includes(D2_KEY) || text.includes(JEV_KEY), false);
});
