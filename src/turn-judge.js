"use strict";

// #267 opt-in reply trigger: ask the external judge whether the latest meeting
// line is spoken to the assistant and whether the speaker has finished their
// turn. src/decision-client.js owns the HTTP calls (Decision 2 first, Jev as the
// fallback, #300). judgeTurn() never throws or rejects: every failure is
// { decision: "ignore", reason }.

const { JEV_ENDPOINT: ENDPOINT, JEV_MODEL: MODEL, askDecision } = require("./decision-client");

// Decision 2 scores sit on a different scale from Jev's. Chosen on the tune half
// of the eval set (docs/turn-judge-eval.md); the settings apply to Jev only.
const D2_THRESHOLDS = Object.freeze({ addressedMin: 0.25, finishedMin: 0.8 });
const UNKNOWN_LABEL = "unknown";

function buildQuestions(assistantLabel = "Caty") {
  const name = String(assistantLabel || "Caty");
  return {
    addressed: {
      type: "noul",
      instructions: `The latest line is spoken to ${name} (the AI assistant in this meeting) and expects ${name} to answer or act, including a reply to something ${name} just asked or offered, rather than being said to other people in the meeting, being a remark about ${name}, or being only a filler or backchannel such as "um" or "uh-huh".`,
    },
    finished: {
      type: "noul",
      instructions: "The speaker has finished their turn with the latest line (a complete question, request, answer or statement), rather than pausing mid-sentence and about to continue; a line that stops in the middle of a phrase, such as on a particle or an unfinished modifier, is not finished.",
    },
  };
}

function participantLabel(index) {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  return `参加者${index < letters.length ? letters[index] : index + 1}`;
}

/**
 * Build the judge request state. Speakers are identified by an opaque key and
 * sent as stable pseudonyms (参加者A, 参加者B, …), never by display name;
 * unattributed lines are labelled "unknown" and assistant lines use
 * `assistantLabel`.
 *
 * @param {{ assistantName: string, assistantLabel?: string,
 *   lines: Array<{ speakerKey?: string|null, assistant?: boolean, text: string }>,
 *   latest: { speakerKey?: string|null, text: string } }} input
 */
function buildJudgeState({ assistantName, assistantLabel, lines = [], latest }) {
  const labels = new Map();
  const labelFor = (item) => {
    if (item?.assistant) return assistantLabel || assistantName;
    const key = item?.speakerKey;
    if (key === null || key === undefined || key === "" || key === UNKNOWN_LABEL) return UNKNOWN_LABEL;
    if (!labels.has(key)) labels.set(key, participantLabel(labels.size));
    return labels.get(key);
  };
  const format = (item) => `${labelFor(item)}: ${String(item?.text || "").trim()}`;
  const recent = lines.filter((item) => String(item?.text || "").trim()).map(format);
  return {
    assistant_name: assistantName,
    recent_lines: recent,
    latest_line: format(latest),
  };
}

function decide(addressed, finished, addressedMin, finishedMin) {
  if (addressed >= addressedMin && finished >= finishedMin) return "speak";
  if (addressed >= addressedMin) return "wait";
  return "ignore";
}

const isScore = (value) => typeof value === "number" && Number.isFinite(value);
const clampScore = (value) => Math.max(0, Math.min(1, value));

/**
 * `addressedMin` / `finishedMin` are Jev's thresholds; Decision 2 answers use
 * D2_THRESHOLDS.
 *
 * @param {{ state: object, addressedMin: number, finishedMin: number,
 *   timeoutMs?: number, signal?: AbortSignal|null, fetch?: Function,
 *   questions?: object }} options
 * @returns {Promise<{ decision: "speak"|"wait"|"ignore", addressed: number|null,
 *   finished: number|null, latencyMs: number, reason: string,
 *   provider: "d2"|"jev"|null, fallbackReason: string|null }>}
 */
async function judgeTurn(options = {}) {
  const startedAt = performance.now();
  const result = (decision, reason, { provider = null, fallbackReason = null } = {}, addressed = null, finished = null) => ({
    decision,
    addressed,
    finished,
    latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
    reason,
    provider,
    fallbackReason,
  });
  try {
    const { state, addressedMin, finishedMin, timeoutMs, signal, fetch, questions = buildQuestions() } = options;
    if (signal?.aborted) return result("ignore", "aborted");
    if (!Number.isFinite(addressedMin) || !Number.isFinite(finishedMin)) return result("ignore", "invalid_threshold");
    const judged = await askDecision({
      state, questions, timeoutMs, signal, fetch,
      validate: (answers) => isScore(answers?.addressed?.noul) && isScore(answers?.finished?.noul),
    });
    if (!judged.answers) return result("ignore", judged.reason, judged);
    const addressed = clampScore(judged.answers.addressed.noul);
    const finished = clampScore(judged.answers.finished.noul);
    const min = judged.provider === "d2" ? D2_THRESHOLDS : { addressedMin, finishedMin };
    return result(decide(addressed, finished, min.addressedMin, min.finishedMin), "scores", judged, addressed, finished);
  } catch {
    return result("ignore", "error");
  }
}

module.exports = { ENDPOINT, MODEL, D2_THRESHOLDS, buildQuestions, buildJudgeState, judgeTurn };
