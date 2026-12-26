"use strict";
const { askDecision } = require("../decision-client");
const { VOCABULARY, questions } = require("./jev-questions");

async function askJev(text, { fetch, signal, timeoutMs, listening = false } = {}) {
  const { answers, reason } = await askDecision({
    state: { speaker: "the speaker", line: text }, questions: questions(listening), timeoutMs, signal, fetch,
    validate: (value) => Object.hasOwn(VOCABULARY, value?.emotion?.choice) && Number.isFinite(value?.strong?.noul),
  });
  if (!answers) throw new Error(reason);
  const emotion = answers.emotion.choice;
  return emotion === "neutral" ? null : { emotion, intensity: Math.max(0, Math.min(1, answers.strong.noul)) };
}
module.exports = { askJev };
