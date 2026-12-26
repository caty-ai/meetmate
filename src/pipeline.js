// pipeline.js — Orchestrates STT → LLM → TTS pipeline
// Replaces Deepgram Voice Agent (all-in-one) with decomposed components

const { createLlmProvider } = require("./llm-provider");
const { synthesize } = require("./tts-fish");
const { createTtsCache } = require("./tts-cache");
const { getEffectiveValue } = require("./settings/resolver");
const { getExitCommands, detectExitIntent } = require("./exit-handler");
const { shouldSuppressReply, stripEmojis, stripRareScriptCharacters, extractChatTags } = require("./speech-policy");
const { recordEvent } = require("./metrics");
const gatewayEventsClient = require("./gateway-events");
const { scrubLogMessage } = require("./log-scrub");
const { DEFAULT_MESSAGES, renderTemplate, resolveMessages } = require("./messages");
const { createEnvelopeAccumulator } = require("./audio-envelope");

const DEFAULT_RESOLVED_MESSAGES = resolveMessages();

// Two-tier sentence splitter for Japanese + English
// Tier 1: Full sentence boundary (。！？!?\n) — long pause
// Tier 2: Clause boundary (、) — short pause, only when buffer is long enough
const SENTENCE_END_RE = /[。！？!?\n]+/;
const CLAUSE_CHAR = "、";
const MIN_SENTENCE_LEN = 8;
const MIN_CLAUSE_LEN = Number(process.env.MIN_CLAUSE_LEN || 15);       // min buffer length to trigger clause split
const MIN_CLAUSE_PREFIX = Number(process.env.MIN_CLAUSE_PREFIX || 6);   // min chars before 、 to split
const FIRST_CHUNK_MIN_CHARS = Number(process.env.FIRST_CHUNK_MIN_CHARS || 12);

// Inter-segment pauses. Defaults tuned for natural Japanese pacing; both
// are env-overridable for live micro-tuning without redeploy.
const SENTENCE_PAUSE_MS = Number(process.env.SENTENCE_PAUSE_MS || 700); // full sentence boundary (。！？\n)
const CLAUSE_PAUSE_MS = Number(process.env.CLAUSE_PAUSE_MS || 300);     // clause boundary (、)
// Gap between independent TTS utterances (ack vs progress-ping vs LLM reply
// vs followup). Always-ack + progress pings made it possible for two speak
// operations to overlap into onAudio; this gap plus the queue in
// speakSentence keeps utterances cleanly separated.
const TTS_GAP_MS = Number(process.env.TTS_GAP_MS || 250);
const TTS_LEAD_MS = Number(process.env.TTS_LEAD_MS || 200);
const COMFORT_NOISE_AMPLITUDE = Number(process.env.COMFORT_NOISE_AMPLITUDE || 30);
const LOCAL_AVATAR_ENVELOPE_ENABLED = String(process.env.LOCAL_AVATAR_ENVELOPE || "on").toLowerCase() !== "off";
const ENVELOPE_REARM_IDLE_MS = 2_000;
const ENVELOPE_REARM_SLACK_MS = nonNegativeFinite(process.env.LOCAL_AVATAR_ENVELOPE_SLACK_MS, 2_000);

// UX controls
const POST_UTTERANCE_BUFFER_MS = Number(process.env.POST_UTTERANCE_BUFFER_MS || 500);
const PROGRESS_PING_INTERVAL_MS = Number(process.env.PROGRESS_PING_INTERVAL_MS || 10_000);
const PROGRESS_PING_MAX = Number(process.env.PROGRESS_PING_MAX || 3);
const BARGE_IN_MIN_CHARS = Number(process.env.BARGE_IN_MIN_CHARS || 2);
const BARGE_IN_CONFIDENCE_MIN = Number(process.env.BARGE_IN_CONFIDENCE_MIN || 0.45);
const ENABLE_BARGE_IN = String(process.env.ENABLE_BARGE_IN || "true").toLowerCase() !== "false";

const ENABLE_PROGRESS_GUARD = String(process.env.ENABLE_PROGRESS_GUARD || "true").toLowerCase() !== "false";

// Multi-participant meeting mode: Injection Gate
const TRANSCRIPT_BUFFER_MAX = Number(process.env.TRANSCRIPT_BUFFER_MAX || 50);
const PENDING_QUEUE_MAX = Number(process.env.PENDING_QUEUE_MAX || 3);
const MEETING_CONTEXT_RAW_UTTERANCES = positiveInt(process.env.MEETING_CONTEXT_RAW_UTTERANCES, 10);
const MEETING_CONTEXT_RAW_CHARS = positiveInt(process.env.MEETING_CONTEXT_RAW_CHARS, 1800);
// Master kill-switch for unaddressed-utterance injection. Default OFF — when
// false, only the existing addressed-only context flows into LLM prompts
// (current main behavior preserved). Set to "true" to enable T3a's full
// unaddressed-context experiment; effective only in wake/group meetings.
const ENABLE_MEETING_CONTEXT_INJECTION = String(process.env.ENABLE_MEETING_CONTEXT_INJECTION || "false").toLowerCase() === "true";
const readiness = require("./settings/readiness");
const { diagnosticIdFor } = require("./settings/diagnostic-id");

function withLlmResponseStatus(error, openclaw) {
  if (readiness.runtimeStatus(error)) return error;
  const pattern = openclaw
    ? /^OpenClaw Gateway error \((401|402|404)\):/
    : /^OpenAI-compatible error \((401|402|404)\):/;
  const match = pattern.exec(String(error?.message || ""));
  return match ? { statusCode: Number(match[1]) } : error;
}

function scrubErrorMessage(err, secret, ...additionalSecrets) {
  let message = scrubLogMessage(err && err.message ? err.message : err, secret);
  for (const additionalSecret of additionalSecrets) {
    message = scrubLogMessage(message, additionalSecret);
  }
  return message;
}

// Cancel word detection: strict boundary match to avoid false positives
// (e.g. "ストップウォッチ", "キャンセルポリシー" should NOT trigger)
const CANCEL_RE = new RegExp(DEFAULT_MESSAGES.regex.cancelPattern, DEFAULT_MESSAGES.regex.cancelFlags);
function compileRegex(pattern, flags) {
  return new RegExp(pattern, flags);
}

function regexFromConfig(regexConfig, patternKey, flagsKey) {
  return compileRegex(
    regexConfig?.[patternKey] || DEFAULT_RESOLVED_MESSAGES.regex[patternKey],
    regexConfig?.[flagsKey] || DEFAULT_RESOLVED_MESSAGES.regex[flagsKey]
  );
}

function isCancelWord(text, regexConfig = null) {
  const cancelRe = regexConfig ? regexFromConfig(regexConfig, "cancelPattern", "cancelFlags") : CANCEL_RE;
  return cancelRe.test(text.trim());
}

function stripWakePrefix(text, agentProfile = null) {
  const wakePatterns = [
    ...WAKE_WORDS,
    ...EXTENDED_WAKE_VARIANTS,
    ...(agentProfile?.wakeWords || []).map((word) => String(word || "").toLowerCase().trim()),
    ...(agentProfile?.sttWakeVariants || []).map((variant) => String(variant || "").toLowerCase().trim()),
  ];

  const allWakePatterns = wakePatterns.filter(Boolean).join("|");
  if (!allWakePatterns) return String(text || "").trim();
  const wakeStripRe = new RegExp(`^.*?(${allWakePatterns})[ー\\s、,.]*`, "i");
  return String(text || "").replace(wakeStripRe, "").trim();
}

function isWakeCancelText(text, agentProfile = null, regexConfig = null) {
  const cleaned = String(text || "").trim();
  return isCancelWord(stripWakePrefix(cleaned, agentProfile), regexConfig) || isCancelWord(cleaned, regexConfig);
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function nonNegativeFinite(value, fallback) {
  if (typeof value === "string" && value.trim() === "") return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function selectMeetingContextEntries(transcriptBuffer, currentEntry, options = {}) {
  const maxUtterances = positiveInt(options.maxUtterances, MEETING_CONTEXT_RAW_UTTERANCES);
  const maxChars = positiveInt(options.maxChars, MEETING_CONTEXT_RAW_CHARS);
  const includeUnaddressed = options.includeUnaddressed === true;
  const beforeSeq = typeof currentEntry?.seq === "number" ? currentEntry.seq : null;

  const candidates = transcriptBuffer
    .filter((entry) => {
      if (!entry || entry === currentEntry) return false;
      if (entry.sentToLlm === true) return false;
      if (!includeUnaddressed && entry.injectToLlm === false) return false;
      if (beforeSeq !== null && typeof entry.seq === "number") return entry.seq < beforeSeq;
      return true;
    })
    .slice(-maxUtterances);

  const selected = [];
  let usedChars = 0;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const text = String(candidates[i].text || "").trim();
    if (!text) continue;
    const line = `[${candidates[i].timestamp || "unknown-time"}] ${text}`;
    const separatorChars = selected.length > 0 ? 1 : 0;
    if (usedChars + separatorChars + line.length <= maxChars) {
      selected.unshift({ entry: candidates[i], line });
      usedChars += separatorChars + line.length;
      continue;
    }
    if (selected.length === 0) {
      selected.unshift({
        entry: candidates[i],
        line: maxChars <= 3 ? line.slice(0, maxChars) : `${line.slice(0, maxChars - 3)}...`,
      });
    }
    break;
  }

  return selected;
}

function buildMeetingContextBlock(transcriptBuffer, currentEntry, options = {}) {
  return selectMeetingContextEntries(transcriptBuffer, currentEntry, options)
    .map((item) => item.line)
    .join("\n");
}

function buildMeetingContextPrompt(transcriptBuffer, currentEntry, addressedText, options = {}) {
  return buildMeetingContextPromptWithEntries(transcriptBuffer, currentEntry, addressedText, options).text;
}

function buildMeetingContextPromptWithEntries(transcriptBuffer, currentEntry, addressedText, options = {}) {
  const selected = selectMeetingContextEntries(transcriptBuffer, currentEntry, options);
  const meetingContext = selected.map((item) => item.line).join("\n");
  return {
    text: meetingContext.length > 0
      ? `【直近の会議の流れ】\n${meetingContext}\n\n【指名された発言】\n${addressedText}`
      : addressedText,
    entries: selected.map((item) => item.entry),
  };
}

// Wake word detection: only respond when addressed
// In single-agent mode, use the agent's wakeWords from config.json
const _defaultWakeWords = (() => {
  const configuredWakeWords = getEffectiveValue("agent_wake_words");
  if (configuredWakeWords?.length) return configuredWakeWords.join(",");
  try {
    const { resolveAgentProfile } = require("./agent-profile");
    const profile = resolveAgentProfile();
    if (profile?.wakeWords?.length) return profile.wakeWords.join(",");
  } catch { /* fall through */ }
  return "";
})();
const WAKE_WORDS = _defaultWakeWords.toLowerCase().split(",").map(w => w.trim());

// Exit commands: now delegated to exit-handler.js getExitCommands()
// Kept as module-level reference for backward compat (resolved per-call via getExitCommands)
const EXIT_COMMANDS = getExitCommands();

// Extended wake word variants: no built-in defaults.
// All STT transcription variants are loaded per-agent from config.json agent.sttWakeVariants.
const EXTENDED_WAKE_VARIANTS = [];

/**
 * Normalize katakana: strip long vowel marks (ー) and normalize common variations.
 */
function normalizeKana(text) {
  return String(text || "")
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/([エケセテネヘメレゲゼデベペ])(?:ー|イ)/gu, "$1")
    .replace(/[ーッっ]/gu, "")
    .replace(/\s+/gu, "");
}

/**
 * Check if utterance is an exit command.
 * Only active in Meet/Zoom sessions.
 * Now delegates to exit-handler.js detectExitIntent, with wake word check.
 */
function isExitCommand(text, agentProfile = null, exitConfig = null) {
  const resolvedAgentProfile = agentProfile?.exitCommands?.length
    ? agentProfile
    : { ...(agentProfile || {}), exitCommands: exitConfig?.commands || DEFAULT_MESSAGES.exit.commands };
  // Use exit-handler for primary detection
  if (detectExitIntent(text, resolvedAgentProfile)) {
    return true;
  }

  // Also check wake word + exit pattern: e.g. "{agentName}、退出して"
  const exitCmds = getExitCommands(resolvedAgentProfile);
  const lower = text.toLowerCase().trim();
  if (detectWakeAgent(text, agentProfile).detected) {
    for (const cmd of exitCmds) {
      if (lower.includes(cmd.toLowerCase())) return true;
    }
  }

  return false;
}

/**
 * Check if utterance contains a wake word.
 * Uses both exact matching and fuzzy katakana-normalized matching.
 */
function detectWakeAgent(text, agentProfile = null) {
  const lower = String(text || "").normalize("NFKC").toLocaleLowerCase("en-US");
  const normalized = normalizeKana(lower);

  const agentId = agentProfile?.agentId || null;
  const words = [
    ...(agentProfile?.wakeWords || []),
    ...(agentProfile?.sttWakeVariants || []),
  ].map((w) => String(w || "").normalize("NFKC").toLocaleLowerCase("en-US").trim()).filter(Boolean);
  if (words.some((w) => lower.includes(w))) return { detected: true, agentId };
  const normalizedWords = words.map((w) => normalizeKana(w));
  if (normalizedWords.some((w) => normalized.includes(w))) return { detected: true, agentId };

  if (WAKE_WORDS.some((w) => lower.includes(w))) {
    return { detected: true, agentId };
  }
  // Check built-in extended variants after the profile variants were checked above.
  const allExtended = [...EXTENDED_WAKE_VARIANTS];
  if (allExtended.some((v) => lower.includes(v))) {
    return { detected: true, agentId };
  }
  const normalizedWake = WAKE_WORDS.map((w) => normalizeKana(w));
  if (normalizedWake.some((w) => normalized.includes(w))) {
    return { detected: true, agentId };
  }

  return { detected: false, agentId: null };
}

/**
 * Generate a Buffer of PCM "silence" (16-bit LE) for a given duration.
 * Not pure digital zero: fills with low-amplitude white dither so downstream
 * VAD/noise-gates see a live signal instead of true silence. Set
 * COMFORT_NOISE_AMPLITUDE=0 to restore byte-exact pure zeros.
 */
function generateSilence(durationMs, sampleRate) {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const buf = Buffer.alloc(numSamples * 2); // 2 bytes per int16 sample
  if (COMFORT_NOISE_AMPLITUDE > 0) {
    for (let i = 0; i < numSamples; i++) {
      const sample = Math.floor(Math.random() * (2 * COMFORT_NOISE_AMPLITUDE + 1)) - COMFORT_NOISE_AMPLITUDE;
      buf.writeInt16LE(sample, i * 2);
    }
  }
  return buf;
}

/**
 * Find the best split point in a text buffer.
 * Priority 1: Full sentence boundary (。！？!?\n) → long pause
 * Priority 2: Clause boundary (、) when buffer is long enough → short pause
 * Returns { splitAt, pauseMs, type } or null if no split point found.
 */
function findSplitPoint(buffer) {
  // Priority 1: Full sentence boundary
  const sentenceMatch = buffer.match(SENTENCE_END_RE);
  if (sentenceMatch) {
    const idx = buffer.search(SENTENCE_END_RE);
    return {
      splitAt: idx + sentenceMatch[0].length,
      pauseMs: SENTENCE_PAUSE_MS,
      type: "sentence",
    };
  }

  // Priority 2: Clause boundary (、) when buffer is long enough
  if (buffer.length >= MIN_CLAUSE_LEN) {
    const clauseIdx = buffer.indexOf(CLAUSE_CHAR);
    if (clauseIdx >= MIN_CLAUSE_PREFIX) {
      return {
        splitAt: clauseIdx + 1,
        pauseMs: CLAUSE_PAUSE_MS,
        type: "clause",
      };
    }
  }

  return null;
}

// Legacy helper (kept for backward compat)
function splitSentences(text) {
  const parts = text.split(SENTENCE_END_RE).filter((s) => s.trim().length > 0);
  return parts.map((s) => s.trim());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function previewForLog(text, max = 160) {
  const input = String(text || "").replace(/\s+/g, " ").trim();
  return input.length > max ? `${input.slice(0, max)}...` : input;
}

function getAlphaNumericRatio(text) {
  const compact = String(text || "").replace(/\s+/g, "");
  if (!compact) return 0;

  const meaningfulChars = compact.match(/[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]/g) || [];
  return meaningfulChars.length / compact.length;
}

function isNoiseInterim(text) {
  const compact = String(text || "").trim().replace(/\s+/g, "");
  if (!compact) return true;
  if (/^[A-Za-z]{1,4}$/.test(compact)) return true;
  if (/^[0-9０-９]+$/.test(compact)) return true;
  if (getAlphaNumericRatio(compact) < 0.5) return true;
  return false;
}

const IMMEDIATE_ACK_PATTERNS = [
  new RegExp(DEFAULT_MESSAGES.regex.immediateAckPattern, DEFAULT_MESSAGES.regex.immediateAckFlags),
  new RegExp(DEFAULT_MESSAGES.regex.immediateAckEnglishPattern, DEFAULT_MESSAGES.regex.immediateAckEnglishFlags),
];

// Fixed lines below: every line is anchored with an S2-Pro emotion tag.
// Tagless input causes S2-Pro to drift (sudden volume / pitch / voice quality
// changes), so the canonical fallback tag anchors ack / progress / handoff.
// Timeout and farewell use the corresponding canonical situational tags.
const DEFAULT_ACK_VARIANTS = [
  ...DEFAULT_MESSAGES.speech.ackVariants,
];

const PROGRESS_PING_VARIANTS = [
  ...DEFAULT_MESSAGES.speech.progressPings,
];

// Spoken first when the LLM never returns a chunk within the timeout budget.
// Intentionally does NOT promise Slack — that would be a lie if the handoff
// itself fails. The real Slack-confirmation line is spoken later, only on
// success of requestTimeoutHandoff().
const LLM_TIMEOUT_FALLBACK_VOICE = DEFAULT_MESSAGES.speech.timeoutFallback;
const FORCED_DELEGATION_FALLBACK_VOICE = DEFAULT_MESSAGES.speech.forcedDelegationFallback;
const HANDOFF_SUCCESS_VOICE = DEFAULT_MESSAGES.speech.handoffSuccess;
const HANDOFF_FAILURE_VOICE = DEFAULT_MESSAGES.speech.handoffFailure;
const FORCED_DELEGATION_FALLBACK_VOICE_MEET = DEFAULT_MESSAGES.speech.forcedDelegationFallbackMeet;
const HANDOFF_UNCONFIRMED_VOICE_MEET = DEFAULT_MESSAGES.speech.handoffUnconfirmedMeet;
const HANDOFF_BUSY_VOICE_MEET = DEFAULT_MESSAGES.speech.handoffBusyMeet;
const REPORT_POST_UNKNOWN_VOICE = DEFAULT_MESSAGES.speech.reportPostUnknown;
const CIRCUIT_BREAKER_RECOVERY_NOTICE = DEFAULT_MESSAGES.speech.circuitBreakerRecoveryNotice;
const HANDOFF_INFLIGHT_TTL_MS = 5 * 60 * 1000;
const PENDING_HANDOFF_TTL_MS = 5 * 60 * 1000;
const PENDING_HANDOFF_MAX = 5;
const REPORT_VOICE_DROP_MS = 90_000;
const REPORT_QUEUE_MAX = 10;
const LIVE_USER_SPEECH_HOLD_MS = 1_200;
const SEEN_RUN_ID_MAX = 1000;
const SHORT_UTTERANCE_PING_PATTERNS = [
  ...DEFAULT_MESSAGES.regex.shortUtterancePingPatterns.map((pattern) => new RegExp(pattern, DEFAULT_MESSAGES.regex.shortUtterancePingFlags)),
];

function shouldSendImmediateAck(text, force = false) {
  // Always ack on any addressed turn so the user never hears silence after
  // calling the agent. The caller already gates this to addressed (post-wake)
  // turns, and exit/cancel turns short-circuit before reaching the ack path.
  // Pattern matching is preserved internally so pickImmediateAck() can pick
  // a task-flavored variant for request-like utterances.
  if (!getEffectiveValue("immediate_ack_enabled")) return false;
  if (force) return true;
  const t = String(text || "").trim();
  if (!t) return false;
  return true;
}

function pickImmediateAck(text, agentAckVariants = null, regexConfig = null) {
  const variants = agentAckVariants && agentAckVariants.length > 0
    ? agentAckVariants
    : DEFAULT_ACK_VARIANTS;
  const taskRe = regexFromConfig(regexConfig, "immediateAckTaskPattern", "immediateAckTaskFlags");
  const taskVariantRe = regexFromConfig(regexConfig, "immediateAckTaskVariantPattern", "immediateAckTaskVariantFlags");

  // Slightly prefer task-oriented wording when user asks for work.
  if (taskRe.test(String(text || ""))) {
    const taskVariant = variants.find((v) => taskVariantRe.test(v));
    return taskVariant || variants[0];
  }
  return variants[Math.floor(Math.random() * variants.length)];
}

function pickProgressPing(index, customVariants = null) {
  const variants = customVariants && customVariants.length > 0
    ? customVariants
    : PROGRESS_PING_VARIANTS;
  return variants[index % variants.length];
}

function collectFixedTtsPhrases(config, greeting) {
  // The dispatcher falls unknown names back to OpenClaw, so only the one
  // explicitly supported standalone provider is excluded here.
  const isOpenclaw = String(config?.llm?.provider || "openclaw").toLowerCase() !== "openai-compatible";
  const gatewayEventsEnabled = isOpenclaw && config?.gatewayEvents?.enabled === true;
  const messages = config?.messages || DEFAULT_RESOLVED_MESSAGES.speech;
  return [
    ...(config.ackVariants && config.ackVariants.length > 0 ? config.ackVariants : messages.ackVariants),
    ...(config.progressPings && config.progressPings.length > 0 ? config.progressPings : messages.progressPings),
    greeting || config.greeting,
    config.exitFarewell || messages.exitFarewell,
    config.cancelAck,
    ...(isOpenclaw && Number(config?.llm?.firstTokenDelegateMs || 0) > 0 ? [messages.forcedDelegationFallback] : []),
    ...(gatewayEventsEnabled && Number(config?.llm?.firstTokenDelegateMs || 0) > 0 ? [messages.forcedDelegationFallbackMeet] : []),
    config.timeoutFallback || messages.timeoutFallback,
    messages.handoffSuccess,
    messages.handoffFailure,
    ...(gatewayEventsEnabled ? [
      messages.handoffUnconfirmedMeet,
      messages.handoffBusyMeet,
      messages.circuitBreakerRecoveryNotice,
    ] : []),
  ].filter(Boolean);
}

function compileShortUtterancePingPatterns(regexConfig = null) {
  const patterns = regexConfig?.shortUtterancePingPatterns || DEFAULT_RESOLVED_MESSAGES.regex.shortUtterancePingPatterns;
  const flags = regexConfig?.shortUtterancePingFlags || DEFAULT_RESOLVED_MESSAGES.regex.shortUtterancePingFlags;
  return patterns.map((pattern) => new RegExp(pattern, flags));
}

function shouldForceDelegate({ thresholdMs, firstChunkSeen, abortSignal, isProcessing }) {
  // Lane seam: future fast/work intent policy can replace this timer decision
  // without touching the abort, spoken handoff, or metrics sequence below.
  return thresholdMs > 0 && !firstChunkSeen && !abortSignal?.aborted && isProcessing;
}

function getShortUtteranceSkipReason(text, thresholdChars, regexConfig = null) {
  const cleaned = String(text || "").trim();
  const threshold = Number(thresholdChars || 0);
  if (!(threshold > 0)) return null;
  if (cleaned.length > 0 && cleaned.length < threshold) {
    const patterns = regexConfig ? compileShortUtterancePingPatterns(regexConfig) : SHORT_UTTERANCE_PING_PATTERNS;
    return patterns.some((re) => re.test(cleaned)) ? "ping" : "short";
  }
  return null;
}

function rememberBounded(set, key, max = SEEN_RUN_ID_MAX) {
  set.add(key);
  if (set.size <= max) return;
  const first = set.values().next().value;
  if (first !== undefined) set.delete(first);
}

function isTtsCacheEnabled() {
  return getEffectiveValue("tts_cache_enabled");
}

function resolvePipelineTransport(transport) {
  if (transport === undefined) return "meet";
  if (transport === "meet" || transport === "zoom" || transport === "discord") return transport;
  throw new Error(`Unsupported transport: ${transport}`);
}

function resolvePipelineCapabilities(capabilities) {
  if (capabilities === undefined) return null;
  if (!capabilities || typeof capabilities !== "object") {
    throw new Error("options.capabilities must be an object");
  }
  return capabilities;
}

function isAcceptedAudioMeta(meta) {
  if (meta === undefined) return true;
  const speaker = meta && typeof meta === "object" ? meta.speaker : null;
  return (typeof speaker?.id === "string" || typeof speaker?.id === "number")
    && String(speaker.id).length > 0
    && typeof speaker.isBot === "boolean";
}

const MAX_ATTRIBUTED_STT = 4;
const UNKNOWN_SPEAKER_ID = "unknown";
const MIXED_STT_WINDOW_MS = 20;

function cloneSpeakerMeta(speaker) {
  if (!speaker || typeof speaker !== "object") return null;
  const speakerId = String(speaker.id ?? "");
  if (!speakerId) return null;
  const cloned = {
    platform: speaker.platform,
    id: speakerId,
    isBot: speaker.isBot,
  };
  if (typeof speaker.displayName === "string" && speaker.displayName.length > 0) {
    cloned.displayName = speaker.displayName;
  }
  return cloned;
}

function speakerTag(speaker) {
  const speakerId = String(speaker?.id ?? "");
  if (!speakerId || speakerId === UNKNOWN_SPEAKER_ID) return "";
  const tag = typeof speaker.displayName === "string" && speaker.displayName.length > 0
    ? speaker.displayName
    : typeof speaker.platform === "string" && speaker.platform.length > 0
      ? `${speaker.platform}:${speakerId}`
      : speakerId;
  return ` [${tag}]`;
}

/**
 * Create the decomposed voice pipeline.
 *
 * @param {object} session - Meeting session object
 * @param {object} turnState - Shared turn state { isAgentSpeaking, inputCooldownUntil, droppedEchoFrames }
 * @param {function} onAudio - Callback: (buffer: Buffer, metadata: { outputEpoch: number, firstSampleIndex: number, sampleRate: number, envelopeSegments?: object[] }) => void
 * @param {object} config - Pipeline config from getPipelineConfig()
 * @param {object} [options] - Agent profile and transport options
 * @param {"meet"|"zoom"|"discord"} [options.transport] - Canonical transport literal for sessionUser names
 * @param {{ chat?: boolean, perSpeakerAudio?: boolean, avatarStream?: boolean, supportsFlush?: boolean, echoesOwnOutput?: boolean }} [options.capabilities]
 * @param {boolean} [options.suppressGreeting] - Skip pipeline-owned greeting while preserving initial agent identity
 * @returns {{ sendAudio(buf: Buffer, meta?: { speaker?: { platform: string, id: string, displayName?: string, isBot: boolean } }): void, releaseSpeaker(speakerId: string): boolean, close(): void }}
 */
function createPipeline(session, turnState, onAudio, config, options = {}) {
  const pipelineTimers = options.timers || globalThis;
  const sleep = (ms) => new Promise((resolve) => pipelineTimers.setTimeout(resolve, ms));
  const { EventEmitter } = require("events");
  const { createSTT } = require("./stt-provider");
  const { FloorClient, STATES: FLOOR_STATES } = require("./floor-client");
  const { sessionUserFor } = require("./session-user");
  const emitter = new EventEmitter();
  const faceMode = session.localAvatarSession?.mode === "face-package";
  let faceSequence = 0, activeFace = 0;
  let faceListenTimer = null;
  let faceCueAt = -Infinity;
  let faceCueGeneration = 0;
  const transport = resolvePipelineTransport(options.transport);
  const capabilities = resolvePipelineCapabilities(options.capabilities);
  const echoesOwnOutput = capabilities ? capabilities.echoesOwnOutput === true : true;
  const perSpeakerAudioEnabled = capabilities ? capabilities.perSpeakerAudio === true : false;
  const suppressGreeting = options.suppressGreeting === true;
  if (turnState.lastTurnEndAt == null) turnState.lastTurnEndAt = null;

  // Additive output observability for the existing PCM callback. Epoch 0 is
  // the initial output stream; an authoritative playback abort invalidates it
  // synchronously and advances the coordinate for subsequent PCM. The
  // transport callback still receives the same Buffer as its first argument.
  let outputEpoch = 0;
  let firstSampleIndex = 0;
  let envelopeAccumulator = null;
  if (LOCAL_AVATAR_ENVELOPE_ENABLED) {
    try {
      envelopeAccumulator = createEnvelopeAccumulator({ sampleRate: config.tts.sampleRate });
    } catch {
      envelopeAccumulator = null;
    }
  }
  let lastAudioSendAt = null;
  let projectedEnd = -Infinity;
  let llmStreamOpen = false;
  const cancelledAbortControllers = new WeakSet();

  function resetEnvelopeEpoch() {
    firstSampleIndex = 0;
    projectedEnd = -Infinity;
    try {
      envelopeAccumulator?.reset();
    } catch {
      envelopeAccumulator = null;
    }
  }

  function clearAgentSpeaking() {
    const wasSpeaking = turnState.isAgentSpeaking === true;
    turnState.isAgentSpeaking = false;
    if (wasSpeaking) turnState.lastTurnEndAt = Date.now();
  }

  function shouldRearmEnvelopeEpoch(now) {
    return LOCAL_AVATAR_ENVELOPE_ENABLED
      && turnState.lastTurnEndAt !== null
      && now - turnState.lastTurnEndAt >= ENVELOPE_REARM_IDLE_MS
      && !llmStreamOpen
      && lastAudioSendAt !== null
      && now - lastAudioSendAt >= ENVELOPE_REARM_IDLE_MS
      && now >= projectedEnd + ENVELOPE_REARM_SLACK_MS;
  }

  function deliverAudio(buffer, speakChain = null, deliveryOptions = {}) {
    if (floorEnabled && floorClient?.isMuted?.() && deliveryOptions.manual !== true) return false;
    if (
      speakChain?.rearmEnvelopeEpoch
      && !speakChain.delivered
      && speakChain.snapshotEpoch === outputEpoch
    ) {
      outputEpoch += 1;
      resetEnvelopeEpoch();
    }
    if (speakChain) speakChain.delivered = true;

    let outputBuffer = buffer;
    if (
      floorEnabled
      && deliveryOptions.floorExempt === true
      && deliveryOptions.manual !== true
      && !floorFallbackActive
    ) {
      const paddingFence = speakChain?.floorFence || floorClient?.fence();
      if (!floorClient?.isFenceCurrent(paddingFence)) outputBuffer = Buffer.alloc(buffer.length);
    }

    const sendNow = Date.now();
    const metadata = {
      outputEpoch,
      firstSampleIndex,
      sampleRate: config.tts.sampleRate,
    };
    if (faceMode && deliveryOptions.face) {
      const face = deliveryOptions.face;
      face.outputEpoch = outputEpoch;
      activeFace = face.id;
      metadata.utteranceId = face.id;
      metadata.emotion = face.emotion;
      metadata.intensity = face.intensity;
      metadata.emotionRevision = face.revision;
      metadata.sampleCount = Math.floor(outputBuffer.length / 2);
    }
    if (envelopeAccumulator) {
      try {
        const segments = envelopeAccumulator.push(outputBuffer);
        if (segments.length > 0) metadata.envelopeSegments = segments;
      } catch {
        // Envelope computation is visual-only and must never block PCM.
      }
    }
    const sampleCount = Math.floor(outputBuffer.length / 2);
    if (floorEnabled && deliveryOptions.floorExempt !== true) {
      const permitted = floorFallbackActive || floorClient?.isFenceCurrent(speakChain?.floorFence);
      if (!permitted) {
        cancelFloorSpeechController(speakChain?.controller, "floor_fence");
        return false;
      }
      if (!floorSpeechStarted) {
        floorSpeechStarted = true;
        floorClient.speech("started", config.hub.tailMs);
      }
      floorPcmMs += sampleCount / config.tts.sampleRate * 1000;
    }
    onAudio(outputBuffer, metadata);
    firstSampleIndex += sampleCount;
    lastAudioSendAt = sendNow;
    projectedEnd = Math.max(projectedEnd, sendNow) + (sampleCount / config.tts.sampleRate * 1000);
  }

  function emitObserverEvent(type, event) {
    for (const listener of emitter.rawListeners(type)) {
      try {
        listener.call(emitter, event);
      } catch {
        // Output observers are diagnostic-only and must never affect audio,
        // turn handling, or cancellation.
      }
    }
  }

  function abortPlayback(controller, reason) {
    if (controller !== currentAbort) return false;
    if (!controller || controller.signal?.aborted || cancelledAbortControllers.has(controller)) return false;

    const cancelledEpoch = outputEpoch;
    controller.abort();
    cancelledAbortControllers.add(controller);
    outputEpoch += 1;
    resetEnvelopeEpoch();
    emitObserverEvent("playback_cancelled", {
      outputEpoch: cancelledEpoch,
      reason,
      monotonicTime: Number(process.hrtime.bigint()) / 1e6,
    });
    return true;
  }

  // TTS serialization: every speakSentence call chains onto this lock so
  // ack / progress-ping / LLM stream chunks / fallback never overlap into
  // onAudio. ttsHasSpoken selects first-utterance lead vs later gaps.
  let ttsLock = Promise.resolve();
  let ttsHasSpoken = false;
  const floorSpeechControllers = new Set();
  const usePipelineTtsCache = !options._testExposeInternals;
  const ttsCache = createTtsCache({ synthesizeFn: synthesize });
  const prewarmAbort = new AbortController();

  const dgKey = config.dgKey;
  const fishKey = config.fishKey;
  const gatewayToken = config.llm.gateway?.token;
  const hubAuthToken = config.hub?.authToken;
  const agentProfile = options.agentProfile || { agentId: "agent" };
  const onChatMessage = options.onChatMessage;
  const agentId = agentProfile.agentId;
  const floorEnabled = config?.hub?.enabled === true;
  let floorFallbackActive = false;
  let floorFallbackGeneration = 0;
  let floorPcmMs = 0;
  let floorSpeechStarted = false;
  const floorClient = floorEnabled
    ? (options.floorClient || new FloorClient({
        url: config.hub.url,
        roomCode: config.hub.roomCode,
        authToken: hubAuthToken,
        mode: config.hub.mode,
        debug: config.hub.debug,
        agentId,
        displayName: agentProfile?.displayName || agentProfile?.name || agentId,
        wakeWords: agentProfile.wakeWords || [],
        onAbortPlayback: ({ cause }) => handleFloorAbort(cause),
        onReady: ({ members }) => {
          if (typeof onChatMessage === "function") {
            Promise.resolve(onChatMessage(`調停ON / room=${config.hub.roomCode} / members=${members.length}`))
              .catch((error) => console.warn("⚠️  floor status chat failed:", scrubErrorMessage(error, gatewayToken, hubAuthToken)));
          }
        },
      }))
    : null;
  const gatewayEventsConfig = config.gatewayEvents || {};
  const llmProvider = createLlmProvider({ provider: config?.llm?.provider });
  const isOpenclawProvider = llmProvider.name === "openclaw";
  const gatewayEventsEnabled = isOpenclawProvider && gatewayEventsConfig.enabled === true;
  const clientHistory = new Map();
  const resolvedSpeech = config.messages || DEFAULT_RESOLVED_MESSAGES.speech;
  const resolvedRegex = config.regex || DEFAULT_RESOLVED_MESSAGES.regex;
  const resolvedPrompts = config.prompts || DEFAULT_RESOLVED_MESSAGES.prompts;
  const resolvedDelegation = config.delegation || DEFAULT_RESOLVED_MESSAGES.delegation;
  const reportResults = [];
  const reportQueue = [];
  const handoffInflight = new Map();
  const relayedDelegateRunIds = new Set();
  const compactTimers = new Set();
  const pendingHandoffQueue = [];
  let lastUserSpeechAt = 0;
  let liveUserSpeechUntil = 0;
  // #267 jev reply trigger (P1/P3/P6/P8). These are plain field writes on
  // every path; only jev mode (agent.replyTrigger === "jev", hub off) reads them.
  let lastLiveSpeechSpeakerId = null;
  let liveInterimSeq = 0;
  let agentTurnGeneration = 0;
  let decisionGeneration = 0;
  let holdGeneration = 0;
  let turnHold = null;
  let hubReplyTriggerWarned = false;
  let turnJudgeModule = null;
  const turnJudgeControllers = new Set();
  let lastHandoffDispatchAt = 0;
  let pendingHandoffSeq = 0;
  let pendingHandoffDrainTimer = null;
  let greetingTimer = null;
  let reportDrainSleepTimer = null;
  let reportDrainSleepResolve = null;
  let reportQueueDraining = false;
  let stopped = false;
  let consecutiveTimerATimeouts = 0;
  let circuitBreakerOpen = false;
  let circuitBreakerNoticeQueued = false;
  let floorReason = config?.hub?.reason || null;
  let terminalChatPosted = false;
  let outageChatPosted = false;
  let mutedLogPosted = false;

  // Preserve the prior boot-time profile-over-session voice/model precedence (#127).
  // The agent-scoped session user must be set before every greeting path.
  const agentState = {
    voiceId: agentProfile.voiceId || config.tts.referenceId || null,
    model: agentProfile.model || config.llm.model,
    openclawSystemAddendum: config.llm.openclawSystemAddendum,
    sessionUser: sessionUserFor(transport, session.id, agentProfile.agentId),
  };

  if (isOpenclawProvider) console.log("🔗  OpenClaw Gateway モード ✨");

  // Current LLM/TTS abort controller (for interruption)
  let currentAbort = null;
  let isProcessing = false;
  let lastUserTranscript = "";
  let hasSentInitialWakeAck = false;
  let metricsTurnSeq = 0;
  const ttsPlaybackStartRecordedTurnIds = new Set();

  function cancelFloorSpeechController(controller, reason) {
    if (!controller || controller.signal?.aborted) return false;
    if (controller === currentAbort) return abortPlayback(controller, reason);
    controller.abort();
    outputEpoch += 1;
    resetEnvelopeEpoch();
    emitObserverEvent("playback_cancelled", {
      outputEpoch: outputEpoch - 1,
      reason,
      monotonicTime: Number(process.hrtime.bigint()) / 1e6,
    });
    return true;
  }

  function setFloorFallbackActive(active) {
    floorFallbackGeneration += 1;
    floorFallbackActive = active;
    return floorFallbackGeneration;
  }

  function isFloorFallbackGenerationActive(generation) {
    return floorFallbackActive && generation === floorFallbackGeneration;
  }

  function handleFloorAbort(reason, generation = undefined) {
    if (generation !== undefined && !isFloorFallbackGenerationActive(generation)) return false;
    setFloorFallbackActive(false);
    for (const controller of floorSpeechControllers) cancelFloorSpeechController(controller, reason);
    if (currentAbort) cancelFloorSpeechController(currentAbort, reason);
    return true;
  }

  function suppressForFloorMute(source = "speech", options = {}) {
    if (options.manual === true) return false;
    if (!floorClient?.isMuted?.()) return false;
    setFloorFallbackActive(false);
    if (!mutedLogPosted) {
      mutedLogPosted = true;
      console.warn(`🔇  Self-initiated speech suppressed while floor is muted (${source})`);
    }
    return true;
  }

  function floorChatMessage(message) {
    const displayName = agentProfile?.displayName || agentProfile?.name || agentId;
    switch (message?.code) {
      case "auth_failed":
        return `${displayName} は調停に参加できません（設定の確認が必要です）`;
      case "plan_meeting_quota":
        return "調停OFF（今月の無料枠 5/5 を使い切りました）。この会議では自動発話を停止します";
      case "plan_agent_limit": {
        const limit = message.agentLimit ?? message.limit ?? message.maxAgents ?? 2;
        return `${displayName} は調停に参加できません（この部屋の同時エージェント上限 ${limit}体）`;
      }
      case "plan_room_limit":
        return "調停OFF（同時に開ける会議は1つまで）";
      case "room_expired":
        return "2時間の上限に達したため調停を終了しました（入り直すと次の1回としてカウントされます）";
      case "proto_mismatch":
        return "調停OFF（プロトコル不一致・meetmate の更新が必要です）";
      case "hub_unavailable":
        return "調停OFF（クラウド調停に接続できません・自動で再試行します）";
      default:
        return null;
    }
  }

  function postFloorChat(message) {
    const text = floorChatMessage(message);
    if (!text || typeof onChatMessage !== "function") return;
    Promise.resolve(onChatMessage(text)).catch((error) => {
      console.warn("⚠️  floor status chat failed:", scrubErrorMessage(error, gatewayToken, hubAuthToken));
    });
  }

  function handleHubError(message) {
    floorReason = message?.code || "hub_error";
    if (message?.terminal === true) {
      handleFloorAbort(floorReason);
      if (!terminalChatPosted) {
        terminalChatPosted = true;
        postFloorChat(message);
      }
      return;
    }
    if (message?.code === "hub_unavailable" && !outageChatPosted) {
      outageChatPosted = true;
      postFloorChat(message);
    }
  }

  function handleFloorState(event) {
    if (floorClient?.isMuted?.()) {
      floorReason = floorClient.terminalReason?.() || event?.cause || "floor_muted";
      handleFloorAbort(floorReason);
      if (!terminalChatPosted && floorClient.terminal) {
        terminalChatPosted = true;
        postFloorChat({ terminal: true, ...floorClient.terminal });
      }
    }
    if (event?.state === FLOOR_STATES.READY) {
      setFloorFallbackActive(false);
      floorReason = null;
      terminalChatPosted = false;
      outageChatPosted = false;
      mutedLogPosted = false;
    }
  }

  function isFloorAssignmentCurrent(assignment) {
    return typeof floorClient?.isAssignmentCurrent !== "function"
      || floorClient.isAssignmentCurrent(assignment);
  }

  function waitForFloorResult(promise, { signal = null, timeoutMs = null } = {}) {
    if (signal?.aborted) return Promise.resolve({ kind: "aborted" });
    return new Promise((resolve) => {
      let timer = null;
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer !== null) pipelineTimers.clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => finish({ kind: "aborted" });
      signal?.addEventListener?.("abort", onAbort, { once: true });
      if (Number.isFinite(timeoutMs)) {
        timer = pipelineTimers.setTimeout(() => finish({ kind: "timeout" }), Math.max(0, timeoutMs));
        timer.unref?.();
      }
      Promise.resolve(promise).then(
        (value) => finish({ kind: "value", value }),
        (error) => finish({ kind: "error", error }),
      );
    });
  }

  async function waitForSyntheticBallotWindow(signal) {
    const now = typeof floorClient?.now === "function"
      ? () => floorClient.now()
      : Date.now;
    const deadline = now() + 2_000;
    while (
      now() < deadline
      && (floorClient.hasActivePeerSpeech?.() || floorClient.hasUnsettledReports?.())
    ) {
      const waited = await waitForFloorResult(sleep(Math.min(50, deadline - now())), { signal });
      if (waited.kind === "aborted") return false;
    }
    return !signal?.aborted;
  }

  async function acquireFloorPermission(purpose = "speech", signal = null) {
    if (!floorEnabled) return null;
    if (suppressForFloorMute(purpose)) return null;
    if (floorFallbackActive) return null;
    const held = floorClient.fence();
    if (floorClient.isFenceCurrent(held)) return held;
    const readyWait = await waitForFloorResult(floorClient.waitForReady(), {
      signal,
      timeoutMs: floorClient.remainingReadyGraceMs?.() ?? floorClient.readyGraceMs ?? 15_000,
    });
    if (readyWait.kind === "aborted") return null;
    const ready = readyWait.kind === "value" && readyWait.value === true;
    if (suppressForFloorMute(purpose)) return null;
    if (!ready) {
      const fallbackGeneration = setFloorFallbackActive(true);
      const delayMs = floorClient.fallbackDelayMs();
      if (delayMs > 0) {
        const delayed = await waitForFloorResult(sleep(delayMs), { signal });
        if (delayed.kind === "aborted") {
          if (isFloorFallbackGenerationActive(fallbackGeneration)) setFloorFallbackActive(false);
          return null;
        }
      }
      return null;
    }
    if (purpose !== "farewell" && !await waitForSyntheticBallotWindow(signal)) return null;
    let acquisitionAbandoned = false;
    let fallbackGeneration = null;
    const verdictWait = await waitForFloorResult(floorClient.reportWake([floorClient.memberId], {
      suppressGlobalFallbackCancel: true,
      onFallbackCancel: () => {
        if (!acquisitionAbandoned && !signal?.aborted) {
          handleFloorAbort("late_assignment", fallbackGeneration);
        }
      },
    }), {
      signal,
      timeoutMs: (floorClient.verdictTimeoutMs ?? 1_500) + 100,
    });
    if (verdictWait.kind === "aborted") {
      acquisitionAbandoned = true;
      return null;
    }
    const verdict = verdictWait.kind === "value"
      ? verdictWait.value
      : { kind: "degraded", delayMs: floorClient.fallbackDelayMs() };
    if (suppressForFloorMute(purpose)) return null;
    if (verdict.kind === "verdict_timeout" || verdict.kind === "degraded") {
      fallbackGeneration = setFloorFallbackActive(true);
      return null;
    }
    if (verdict.kind !== "assigned") {
      const error = new Error(`floor did not assign ${purpose}`);
      error.code = "not_assigned";
      throw error;
    }
    setFloorFallbackActive(false);
    floorPcmMs = 0;
    floorSpeechStarted = false;
    return floorClient.acquire(verdict.assignment.roundId);
  }

  async function finishFloorSpeech(cause = "completed") {
    if (!floorEnabled) return;
    const speechStarted = floorSpeechStarted;
    const fence = floorClient.fence();
    const hasCurrentFence = floorClient.isFenceCurrent(fence);
    const releaseDelayMs = Math.ceil(Math.max(0, projectedEnd - Date.now()) + config.hub.tailMs);
    floorPcmMs = 0;
    floorSpeechStarted = false;
    if (floorFallbackActive) {
      setFloorFallbackActive(false);
      if (!hasCurrentFence) return;
      floorClient.speech("ended", config.hub.tailMs);
    } else {
      if (!hasCurrentFence) return;
      if (speechStarted) floorClient.speech("ended", config.hub.tailMs);
    }
    if (releaseDelayMs > 0) await sleep(releaseDelayMs);
    if (floorClient.isFenceCurrent(fence)) floorClient.release(cause);
  }

  floorClient?.on?.("hub_error", handleHubError);
  floorClient?.on?.("state", handleFloorState);
  floorClient?.connect();

  // Multi-participant meeting mode: Injection Gate (wake mode only)
  const transcriptBuffer = []; // Accumulates all utterances (with seq numbers)
  const pendingQueue = []; // Utterances that arrive while Gate is CLOSED
  let gateState = "OPEN"; // "OPEN" = accepting input, "CLOSED" = processing
  let utteranceSeq = 0; // Monotonic sequence counter for ordering
  const isWakeMode = session?.config?.wakeMode === "wake" || config?.wakeMode === "wake";
  const meetingContextOptions = {
    includeUnaddressed:
      ENABLE_MEETING_CONTEXT_INJECTION &&
      isWakeMode,
  };
  // Share gateState with transport layer (echo gate bypass for cancel detection)
  turnState.gateState = gateState;

  function pushTranscriptEntry(entry) {
    transcriptBuffer.push(entry);
    while (transcriptBuffer.length > TRANSCRIPT_BUFFER_MAX) transcriptBuffer.shift();
  }

  function enqueuePending(entry) {
    const maxPending = Number.isFinite(PENDING_QUEUE_MAX) ? Math.max(0, PENDING_QUEUE_MAX) : 3;
    // Drop the oldest pending entry when the queue is full; the newest wake always wins.
    pendingQueue.push(entry);
    while (pendingQueue.length > maxPending) {
      const dropped = pendingQueue.shift();
      console.log(
        `⚠️  Pending queue full (${maxPending}), dropping oldest: "${String(dropped?.text || "").slice(0, 50)}..."`
      );
    }
  }

  function markSentToLlm(contextEntries, currentEntry) {
    for (const entry of contextEntries || []) {
      if (entry) entry.sentToLlm = true;
    }
    if (currentEntry) currentEntry.sentToLlm = true;
  }

  async function handleWakeCancelAbort(cleanedText) {
    console.log(`🚫  Wake+cancel abort: "${cleanedText.slice(0, 50)}"`);
    if (currentAbort && !currentAbort.signal?.aborted) {
      abortPlayback(currentAbort, "wake_cancel");
      currentAbort = null;
    }
    isProcessing = false;
    gateState = "OPEN";
    turnState.gateState = gateState;
    clearAgentSpeaking();
    turnState.inputCooldownUntil = 0;

    const cancelMsg = config.cancelAck;
    if (cancelMsg) {
      try {
        turnState.isAgentSpeaking = true;
        await speakSentence(cancelMsg, null, { cacheable: true });
        appendConversationEntry("assistant", cancelMsg.replace(/^\([^)]*\)\s*/, ""), agentId || null);
      } catch { /* ignore */ }
      clearAgentSpeaking();
    }
    if (floorEnabled) await finishFloorSpeech("cancelled");
  }

  function appendConversationEntry(role, content, agentId = null, speaker = null) {
    const entry = {
      timestamp: new Date().toISOString(),
      role,
      content,
    };
    if (agentId) entry.agentId = agentId;
    if (speaker) entry.speaker = cloneSpeakerMeta(speaker);
    session.conversationLog.push(entry);

    if (agentId && session.conversationLogs && Array.isArray(session.conversationLogs[agentId])) {
      session.conversationLogs[agentId].push(entry);
    }
  }

  function nextMetricsTurnId() {
    metricsTurnSeq += 1;
    return `${session?.id || "meeting"}-${metricsTurnSeq}`;
  }

  function recordMetric(type, fields = {}) {
    if (!fields.turn_id) return;
    recordEvent(type, {
      meeting_id: session?.id || null,
      session_id: session?.id || null,
      agent_id: agentId || null,
      ...fields,
    });
  }

  function recordGatewayMetric(type, fields = {}) {
    recordEvent(type, {
      meeting_id: session?.id || null,
      session_id: session?.id || null,
      agent_id: agentId || null,
      ...fields,
    });
  }

  function currentParentSessionKey() {
    return gatewayEventsClient.buildSessionKey(
      agentState.sessionUser,
      gatewayEventsConfig.agentId || "main"
    );
  }

  function currentDelegateSessionKey() {
    return gatewayEventsClient.buildSessionKey(
      `${agentState.sessionUser}-delegate`,
      gatewayEventsConfig.agentId || "main"
    );
  }

  async function compactParentSession(reason = "unspecified") {
    if (!gatewayEventsEnabled || stopped) return false;
    try {
      const maxLines = Number(gatewayEventsConfig.parentCompactMaxLines ?? 0);
      const result = await gatewayEventsClient.compactSession(
        agentState.sessionUser,
        maxLines > 0 ? { maxLines } : {}
      );
      const ok = result?.ok === true;
      recordGatewayMetric("parent_compact", {
        ok,
        compacted: result?.compacted === true,
        reason,
        ...(result?.reason ? { error: String(result.reason).slice(0, 120) } : {}),
      });
      if (!ok) {
        console.warn(`⚠️  parent compact failed (${reason}): ${result?.reason || "unknown"}`);
      }
      return ok;
    } catch (err) {
      console.warn(`⚠️  parent compact failed (${reason}):`, scrubErrorMessage(err, gatewayToken));
      recordGatewayMetric("parent_compact", { ok: false, reason, error: String(err?.message || err).slice(0, 120) });
      return false;
    }
  }

  function scheduleParentCompact(reason = "unspecified", delayMs = null, attempt = 0) {
    if (!gatewayEventsEnabled || stopped) return;
    const delay = delayMs ?? Number(gatewayEventsConfig.parentCompactDelayMs ?? 5_000);
    const timer = setTimeout(() => {
      compactTimers.delete(timer);
      if (stopped) return;
      if (isProcessing && attempt < 3) {
        scheduleParentCompact(reason, delay, attempt + 1);
        return;
      }
      compactParentSession(reason).catch(() => {});
    }, Math.max(0, delay));
    timer.unref?.();
    compactTimers.add(timer);
  }

  function setCircuitBreakerOpen() {
    if (!gatewayEventsEnabled || circuitBreakerOpen) return;
    const threshold = Number(gatewayEventsConfig.circuitBreakerTimeouts ?? 2);
    if (!(threshold > 0) || consecutiveTimerATimeouts < threshold) return;
    circuitBreakerOpen = true;
    circuitBreakerNoticeQueued = false;
    recordGatewayMetric("circuit_breaker", {
      state: "open",
      consecutive_timeouts: consecutiveTimerATimeouts,
    });
    scheduleParentCompact("circuit_breaker", 0);
    if (!circuitBreakerNoticeQueued) {
      circuitBreakerNoticeQueued = true;
      enqueueReportVoiceLine(resolvedSpeech.circuitBreakerRecoveryNotice);
    }
  }

  function recordParentFirstTokenSuccess() {
    if (!gatewayEventsEnabled) return;
    const hadTimeouts = consecutiveTimerATimeouts > 0;
    consecutiveTimerATimeouts = 0;
    if (circuitBreakerOpen) {
      circuitBreakerOpen = false;
      circuitBreakerNoticeQueued = false;
      recordGatewayMetric("circuit_breaker", {
        state: "close",
        consecutive_timeouts: 0,
      });
    } else if (hadTimeouts) {
      circuitBreakerNoticeQueued = false;
    }
  }

  function pruneHandoffInflight(now = Date.now()) {
    for (const [key, item] of handoffInflight) {
      if (now - item.dispatchedAt >= HANDOFF_INFLIGHT_TTL_MS || item.completed === true) {
        handoffInflight.delete(key);
      }
    }
    syncGatewayDelegationState();
  }

  function activeHandoffInflightCount() {
    let count = 0;
    for (const item of handoffInflight.values()) {
      if (item.relayCompleted === true) continue;
      count += 1;
    }
    return count;
  }

  function canDispatchHandoff(now = Date.now()) {
    if (!gatewayEventsEnabled) return true;
    pruneHandoffInflight(now);
    const max = Number(gatewayEventsConfig.handoffInflightMax ?? 2);
    if (max >= 0 && activeHandoffInflightCount() >= max) return false;
    const cooldownMs = Number(gatewayEventsConfig.handoffCooldownMs ?? 20_000);
    return !(cooldownMs > 0 && lastHandoffDispatchAt > 0 && now - lastHandoffDispatchAt < cooldownMs);
  }

  function syncGatewayDelegationState() {
    session.gatewayDelegationState = {
      inFlightCount: activeHandoffInflightCount(),
      pendingQueueCount: pendingHandoffQueue.length,
    };
  }

  function clearReportDrainSleep() {
    if (reportDrainSleepTimer) {
      clearTimeout(reportDrainSleepTimer);
      reportDrainSleepTimer = null;
    }
    if (reportDrainSleepResolve) {
      const resolve = reportDrainSleepResolve;
      reportDrainSleepResolve = null;
      resolve();
    }
  }

  function waitForReportDrainGap(ms) {
    clearReportDrainSleep();
    return new Promise((resolve) => {
      reportDrainSleepResolve = resolve;
      reportDrainSleepTimer = setTimeout(() => {
        reportDrainSleepTimer = null;
        reportDrainSleepResolve = null;
        resolve();
      }, ms);
      reportDrainSleepTimer.unref?.();
    });
  }

  function markHandoffDispatched(label, source = "forced", now = Date.now(), options = {}) {
    if (!gatewayEventsEnabled) return null;
    lastHandoffDispatchAt = now;
    const key = `pending:${source}:${now}:${handoffInflight.size}`;
    handoffInflight.set(key, {
      label: label || resolvedDelegation.defaultLabel,
      source,
      dispatchedAt: now,
      utteranceExcerpt: previewForLog(options.utteranceExcerpt || label || "", 80),
      spawnAtMs: null,
      completed: false,
      spawnSeen: false,
      relayCompleted: false,
    });
    recordGatewayMetric("handoff_received", {
      source,
      pending_key: key,
      inflight_count: handoffInflight.size,
    });
    syncGatewayDelegationState();
    return key;
  }

  function prunePendingHandoffs(now = Date.now()) {
    for (let i = 0; i < pendingHandoffQueue.length;) {
      const item = pendingHandoffQueue[i];
      if (now - item.enqueuedAt >= PENDING_HANDOFF_TTL_MS) {
        pendingHandoffQueue.splice(i, 1);
        console.warn("⚠️  pending handoff dropped after TTL:", item.label);
        recordGatewayMetric("handoff_dropped", { reason: "ttl", label: item.label });
        continue;
      }
      i += 1;
    }
    syncGatewayDelegationState();
  }

  function schedulePendingHandoffDrain(delayMs = null) {
    if (!gatewayEventsEnabled || stopped) return;
    if (pendingHandoffDrainTimer) clearTimeout(pendingHandoffDrainTimer);
    const cooldownMs = Number(gatewayEventsConfig.handoffCooldownMs ?? 20_000);
    const now = Date.now();
    const nextCooldownAt = cooldownMs > 0 && lastHandoffDispatchAt > 0
      ? Math.max(0, lastHandoffDispatchAt + cooldownMs - now)
      : 0;
    const delay = delayMs ?? Math.min(
      PENDING_HANDOFF_TTL_MS,
      Math.max(100, nextCooldownAt || 100)
    );
    pendingHandoffDrainTimer = setTimeout(() => {
      pendingHandoffDrainTimer = null;
      drainPendingHandoffs().catch((err) => {
        console.warn("⚠️  pending handoff drain failed:", scrubErrorMessage(err, gatewayToken));
      });
    }, delay);
    pendingHandoffDrainTimer.unref?.();
  }

  function enqueuePendingHandoff(transcript, label, dispatch) {
    prunePendingHandoffs();
    if (pendingHandoffQueue.length >= PENDING_HANDOFF_MAX) {
      recordGatewayMetric("handoff_dropped", { reason: "queue_full", label });
      return false;
    }
    pendingHandoffSeq += 1;
    pendingHandoffQueue.push({
      id: pendingHandoffSeq,
      transcript,
      label,
      dispatch,
      enqueuedAt: Date.now(),
      attempts: 0,
      dispatching: false,
    });
    syncGatewayDelegationState();
    schedulePendingHandoffDrain();
    return true;
  }

  async function drainPendingHandoffs() {
    if (!gatewayEventsEnabled || stopped) return;
    prunePendingHandoffs();
    while (!stopped && pendingHandoffQueue.length > 0 && canDispatchHandoff()) {
      const item = pendingHandoffQueue[0];
      if (item.dispatching) return;
      item.dispatching = true;
      let success = false;
      try {
        success = await item.dispatch();
      } catch (err) {
        console.warn("⚠️  pending handoff dispatch threw:", scrubErrorMessage(err, gatewayToken));
      }
      item.attempts = (item.attempts || 0) + 1;
      if (success) {
        pendingHandoffQueue.shift();
      } else if (item.attempts >= 3) {
        pendingHandoffQueue.shift();
        console.warn("⚠️  pending handoff dropped after dispatch failures:", item.label);
        recordGatewayMetric("handoff_dropped", { reason: "dispatch_failed", label: item.label });
      } else {
        item.dispatching = false;
      }
      syncGatewayDelegationState();
      if (!success) {
        console.warn("⚠️  pending handoff dispatch failed:", item.label);
        break;
      }
      prunePendingHandoffs();
    }
    if (pendingHandoffQueue.length > 0) schedulePendingHandoffDrain();
  }

  async function dispatchOrEnqueueHandoff(transcript, label, dispatch, options = {}) {
    if (!gatewayEventsEnabled || canDispatchHandoff()) {
      return dispatch();
    }
    if (options.shortUtterance === true) {
      recordGatewayMetric("handoff_dropped", { reason: "short_utterance", label });
      return false;
    }
    console.warn("⏳  Timeout handoff queued (in-flight cap or cooldown)");
    return enqueuePendingHandoff(transcript, label, dispatch);
  }

  function handleGatewaySubagentSpawn(evt) {
    if (!gatewayEventsEnabled) return;
    pruneHandoffInflight();
    const childKey = evt?.childKey || "";
    if (!childKey) return;
    const now = Date.now();
    let source = evt.source || "self";
    let pendingKey = null;
    let relayedPendingKey = null;
    for (const [key, item] of handoffInflight) {
      if (!key.startsWith("pending:")) continue;
      if (item.relayCompleted === true) {
        if (!relayedPendingKey) relayedPendingKey = key;
        continue;
      }
      pendingKey = key;
      source = item.source || source;
      break;
    }
    if (!pendingKey && relayedPendingKey) {
      pendingKey = relayedPendingKey;
      const relayedItem = handoffInflight.get(relayedPendingKey);
      source = relayedItem?.source || source;
    }
    const pendingItem = pendingKey ? handoffInflight.get(pendingKey) : null;
    if (pendingKey) handoffInflight.delete(pendingKey);
    const spawnAtMs = Number.isFinite(evt.spawnAtMs) ? evt.spawnAtMs : now;
    handoffInflight.set(childKey, {
      label: evt.label || resolvedDelegation.defaultLabel,
      source,
      dispatchedAt: spawnAtMs,
      spawnAtMs,
      utteranceExcerpt: pendingItem?.utteranceExcerpt || "",
      spawnSeen: true,
      completed: false,
      // User-visible tie-break: whichever surface reaches the user first wins;
      // the later path stays metrics-only to avoid double-reporting.
      relayCompleted: pendingItem?.relayCompleted === true,
    });
    syncGatewayDelegationState();
  }

  function completeOneHandoff(result) {
    pruneHandoffInflight();
    const childKey = result?.childKey || "";
    const item = childKey ? handoffInflight.get(childKey) : null;
    let elapsedMs = null;
    const spawnAtMs = Number(result?.spawnAtMs || item?.spawnAtMs || 0);
    if (spawnAtMs > 0) {
      elapsedMs = Date.now() - spawnAtMs;
    }
    if (childKey && handoffInflight.has(childKey)) {
      handoffInflight.delete(childKey);
    }
    const suppressedReport = item?.relayCompleted === true;
    recordGatewayMetric("delegation_completed", {
      label: result?.label || resolvedDelegation.defaultLabel,
      ...(elapsedMs !== null ? { elapsed_ms: elapsedMs } : {}),
      ...(suppressedReport ? { suppressed_report: true } : {}),
    });
    syncGatewayDelegationState();
    drainPendingHandoffs().catch((err) => {
      console.warn("⚠️  pending handoff drain failed:", scrubErrorMessage(err, gatewayToken));
    });
    return { suppressedReport };
  }

  function appendDelegationResult(result) {
    const item = {
      timestamp: new Date().toISOString(),
      label: result.label || resolvedDelegation.defaultLabel,
      status: result.status || "ok",
      resultText: String(result.resultText || "").trim(),
    };
    reportResults.push(item);
    session.delegationResults = reportResults;
  }

  function buildCompletionChatMessage(result) {
    const label = result.label || resolvedDelegation.defaultLabel;
    const body = String(result.resultText || "").trim() || resolvedDelegation.missingResult;
    const message = stripRareScriptCharacters(stripEmojis(`${resolvedDelegation.chatPrefix}: ${label}\n${body}`)).trim();
    return message || `${resolvedDelegation.chatPrefix}: ${resolvedDelegation.missingResult}`;
  }

  function buildCompletionVoiceLine(result, chatPosted = false) {
    if (!chatPosted) return resolvedSpeech.reportPostUnknown;
    const label = stripEmojis(String(result.label || resolvedDelegation.defaultLabel)).slice(0, 40) || resolvedDelegation.defaultLabel;
    return renderTemplate(resolvedSpeech.completionVoiceTemplate, { label });
  }

  function enqueueReportVoiceLine(line) {
    if (!gatewayEventsEnabled || gatewayEventsConfig.reportVoiceEnabled === false) return;
    if (stopped) return;
    if (suppressForFloorMute("report")) return;
    if (reportQueue.length >= REPORT_QUEUE_MAX) {
      reportQueue.shift();
      console.warn("⚠️  report voice queue overflow; dropped oldest line");
    }
    reportQueue.push({
      line,
      enqueuedAt: Date.now(),
    });
    drainReportQueue().catch((err) => {
      console.warn("⚠️  report voice queue failed:", scrubErrorMessage(err, gatewayToken));
    });
  }

  async function drainReportQueue() {
    if (stopped || reportQueueDraining) return;
    reportQueueDraining = true;
    try {
      while (!stopped && reportQueue.length > 0) {
        const item = reportQueue[0];
        const gapMs = Number(gatewayEventsConfig.reportVoiceGapMs ?? 4_000);
        while (!stopped) {
          const now = Date.now();
          if (now - item.enqueuedAt > REPORT_VOICE_DROP_MS) {
            reportQueue.shift();
            break;
          }
          // Interim STT is the live user-speaking signal here: any non-noise
          // interim transcript holds this gate briefly even before utterance_end.
          const liveUserSpeaking = now < liveUserSpeechUntil;
          const userGapOk = now - lastUserSpeechAt >= gapMs && !liveUserSpeaking;
          if (!turnState.isAgentSpeaking && userGapOk && !isProcessing) {
            reportQueue.shift();
            if (stopped) break;
            turnState.isAgentSpeaking = true;
            try {
              await speakSentence(item.line, null, { cacheable: false });
              if (stopped) break;
              appendConversationEntry("assistant", item.line, agentId || null);
              recordGatewayMetric("report_posted", { channel: "voice" });
            } catch {
              // Chat already carries the report.
            } finally {
              await finishFloorSpeech("report");
              clearAgentSpeaking();
              turnState.inputCooldownUntil = Date.now() + (config.echoCooldownMs || 300);
            }
            break;
          }
          await waitForReportDrainGap(Math.min(500, Math.max(100, gapMs || 500)));
          if (stopped) break;
        }
      }
    } finally {
      reportQueueDraining = false;
    }
  }

  async function handleGatewaySubagentCompletion(result) {
    if (!gatewayEventsEnabled) return;
    try {
      appendDelegationResult(result);
      const { suppressedReport } = completeOneHandoff(result);
      if (suppressedReport) return true;
      const chatMessage = buildCompletionChatMessage(result);
      let chatPosted = false;
      if (gatewayEventsConfig.reportChatEnabled !== false && typeof onChatMessage === "function" && chatMessage) {
        chatPosted = await Promise.resolve(onChatMessage(chatMessage))
          .then((ok) => ok === true)
          .catch((err) => {
            console.warn("⚠️  delegation chat report failed:", scrubErrorMessage(err, gatewayToken));
            return false;
          });
        if (chatPosted) {
          recordGatewayMetric("report_posted", { channel: "chat" });
        } else {
          console.warn("⚠️  delegation chat report not confirmed");
        }
      }
      enqueueReportVoiceLine(buildCompletionVoiceLine(result, chatPosted));
      return true;
    } catch (err) {
      console.warn("⚠️  gateway completion handling failed:", scrubErrorMessage(err, gatewayToken));
      return false;
    }
  }

  function findPendingDelegateHandoff() {
    let bestKey = null;
    let bestItem = null;
    for (const [key, item] of handoffInflight) {
      if (!key.startsWith("pending:")) continue;
      if (item.completed || item.spawnSeen) continue;
      if (item.relayCompleted) continue;
      if (item.source !== "forced" && item.source !== "delegate") continue;
      if (!bestItem || item.dispatchedAt < bestItem.dispatchedAt) {
        bestKey = key;
        bestItem = item;
      }
    }
    return bestKey ? { key: bestKey, item: bestItem } : null;
  }

  function buildDelegateReplyChatMessage(text, stale = false) {
    const body = stripRareScriptCharacters(stripEmojis(String(text || "").trim())).trim();
    if (!body) return "";
    return stale ? `${resolvedSpeech.staleCompletionVoicePrefix}${body}` : body;
  }

  async function handleGatewaySessionReply(evt) {
    if (!gatewayEventsEnabled || stopped) return false;
    if (!evt || evt.sessionKey !== currentDelegateSessionKey()) return false;
    const runId = evt.runId || "unknown";
    if (relayedDelegateRunIds.has(runId)) return true;
    const pending = findPendingDelegateHandoff();
    if (!pending) return false;

    const now = Date.now();
    const ageMs = Math.max(0, now - Number(pending.item.dispatchedAt || now));
    const freshMs = Number(gatewayEventsConfig.delegateReplyFreshMs ?? 90_000);
    const dropMs = Math.max(0, freshMs * 3);
    const fresh = freshMs <= 0 || ageMs <= freshMs;
    if (dropMs > 0 && ageMs > dropMs) {
      rememberBounded(relayedDelegateRunIds, runId);
      handoffInflight.delete(pending.key);
      recordGatewayMetric("delegate_replied_no_spawn", {
        runId,
        fresh: false,
        relayed_chat: false,
        relayed_voice: false,
        age_ms: ageMs,
      });
      syncGatewayDelegationState();
      return true;
    }

    if (shouldSuppressReply(evt.resultText)) {
      rememberBounded(relayedDelegateRunIds, runId);
      handoffInflight.delete(pending.key);
      recordGatewayMetric("delegate_replied_no_spawn", {
        runId,
        fresh,
        suppressed: true,
        relayed_chat: false,
        relayed_voice: false,
        age_ms: ageMs,
      });
      syncGatewayDelegationState();
      drainPendingHandoffs().catch((err) => {
        console.warn("⚠️  pending handoff drain failed:", scrubErrorMessage(err, gatewayToken));
      });
      return true;
    }

    const chatMessage = buildDelegateReplyChatMessage(evt.resultText, !fresh);
    let chatPosted = false;
    if (chatMessage && gatewayEventsConfig.reportChatEnabled !== false && typeof onChatMessage === "function") {
      chatPosted = await Promise.resolve(onChatMessage(chatMessage))
        .then((ok) => ok === true)
        .catch((err) => {
          console.warn("⚠️  delegate reply chat relay failed:", scrubErrorMessage(err, gatewayToken));
          return false;
        });
      if (chatPosted) recordGatewayMetric("report_posted", { channel: "chat", source: "delegate_reply" });
    }
    const voiceRelayed = fresh && Boolean(chatMessage) && gatewayEventsConfig.reportVoiceEnabled !== false;
    if (voiceRelayed) enqueueReportVoiceLine(chatMessage);

    rememberBounded(relayedDelegateRunIds, runId);
    const relayedToUser = chatPosted || voiceRelayed;
    if (relayedToUser) {
      pending.item.relayCompleted = true;
      pending.item.relayRunId = runId;
      pending.item.relayCompletedAt = now;
      handoffInflight.set(pending.key, pending.item);
    } else {
      handoffInflight.delete(pending.key);
    }
    recordGatewayMetric("delegate_replied_no_spawn", {
      runId,
      fresh,
      relayed_chat: chatPosted,
      relayed_voice: voiceRelayed,
      age_ms: ageMs,
    });
    syncGatewayDelegationState();
    drainPendingHandoffs().catch((err) => {
      console.warn("⚠️  pending handoff drain failed:", scrubErrorMessage(err, gatewayToken));
    });
    return true;
  }

  function handleGatewayAnnounceInjected(evt) {
    if (!gatewayEventsEnabled || stopped) return false;
    if (!evt || evt.sessionKey !== currentParentSessionKey()) return false;
    recordGatewayMetric("auto_announce_injected", {
      runId: evt.runId || "unknown",
      phase: evt.phase || "",
    });
    scheduleParentCompact("auto_announce", Number(gatewayEventsConfig.parentCompactDelayMs ?? 5_000));
    return true;
  }

  // ── STT ──────────────────────────────────────────────────────────
  // Soniox documents roughly 10,000 characters for the entire context object.
  // Reserve headroom for provider terms; own terms are never dropped.
  // Budget covers own + peer terms only; downstream agent_wake_words / soniox.contextTerms use ~2,000 chars of headroom.
  const SONIOX_CONTEXT_TERMS_MAX_CHARS = 8000;
  const sttOwnKeyterms = [...(agentProfile.keyterms || []), ...(agentProfile.wakeWords || [])];

  function resolveSttKeyterms() {
    if (!floorClient) return sttOwnKeyterms.slice();
    const terms = [...new Set(sttOwnKeyterms)];
    let chars = terms.reduce((total, term) => total + term.length, 0);
    for (const term of new Set(floorClient.peerContextTerms?.() || [])) {
      if (terms.includes(term)) continue;
      if (chars + term.length > SONIOX_CONTEXT_TERMS_MAX_CHARS) break;
      terms.push(term);
      chars += term.length;
    }
    return terms;
  }

  const stt = createSTT(dgKey, {
    provider: config.stt.provider,
    sonioxKey: config.sonioxKey,
    model: config.stt.model,
    language: config.stt.language,
    sampleRate: config.stt.sampleRate,
    endpointingMs: config.stt.endpointingMs,
    utteranceEndMs: config.stt.utteranceEndMs,
    keyterms: floorClient ? resolveSttKeyterms : sttOwnKeyterms,
    soniox: config.stt.soniox,
  });
  const mixedSpeakerState = { current: null };
  const speakerSlots = new Map();
  function refreshSttContextTerms() {
    for (const stream of [stt, ...[...speakerSlots.values()].map((slot) => slot.stt)]) {
      try {
        stream?.refreshContext?.();
      } catch (error) {
        console.warn("⚠️  STT context refresh failed:", scrubErrorMessage(error, gatewayToken, hubAuthToken));
      }
    }
  }
  floorClient?.on?.("members", refreshSttContextTerms);
  const mixedWindowFrames = new Map();
  const mixedWindowSamples = Math.max(1, Math.round((config.stt.sampleRate || 16_000) * MIXED_STT_WINDOW_MS / 1000));
  let mixedWindowAnchorMs = null;
  let mixedWindowNextFlushIndex = 0;
  let mixedWindowHighestIndex = -1;
  let mixedWindowFlushTimer = null;
  let slotArrivalSeq = 0;

  function createAttributedStt() {
    return createSTT(dgKey, {
      provider: config.stt.provider,
      sonioxKey: config.sonioxKey,
      model: config.stt.model,
      language: config.stt.language,
      sampleRate: config.stt.sampleRate,
      endpointingMs: config.stt.endpointingMs,
      utteranceEndMs: config.stt.utteranceEndMs,
      keyterms: floorClient ? resolveSttKeyterms : sttOwnKeyterms,
      soniox: config.stt.soniox,
    });
  }

  function setMixedSpeaker(speaker) {
    mixedSpeakerState.current = cloneSpeakerMeta(speaker);
  }

  function currentMixedSpeaker() {
    return cloneSpeakerMeta(mixedSpeakerState.current);
  }

  function clearMixedWindowFlushTimer() {
    if (!mixedWindowFlushTimer) return;
    pipelineTimers.clearTimeout(mixedWindowFlushTimer);
    mixedWindowFlushTimer = null;
  }

  function sendMixedAudio(buffer, speaker = null) {
    setMixedSpeaker(speaker);
    stt.send(buffer);
  }

  function flushMixedWindows({ force = false } = {}) {
    if (mixedWindowAnchorMs === null) return;

    const dueWindowCount = force
      ? mixedWindowHighestIndex + 1
      : Math.min(
        mixedWindowHighestIndex + 1,
        Math.max(0, Math.floor((Date.now() - mixedWindowAnchorMs) / MIXED_STT_WINDOW_MS))
      );

    while (mixedWindowNextFlushIndex < dueWindowCount) {
      const samples = mixedWindowFrames.get(mixedWindowNextFlushIndex) || new Int32Array(mixedWindowSamples);
      mixedWindowFrames.delete(mixedWindowNextFlushIndex);
      const chunk = Buffer.alloc(samples.length * 2);
      for (let index = 0; index < samples.length; index += 1) {
        const sample = samples[index];
        chunk.writeInt16LE(
          sample > 32_767 ? 32_767 : sample < -32_768 ? -32_768 : sample,
          index * 2
        );
      }
      sendMixedAudio(chunk, { platform: transport, id: UNKNOWN_SPEAKER_ID, isBot: false });
      mixedWindowNextFlushIndex += 1;
    }
    if (mixedWindowFrames.size === 0 && mixedWindowNextFlushIndex > mixedWindowHighestIndex) {
      mixedWindowAnchorMs = null;
      mixedWindowNextFlushIndex = 0;
      mixedWindowHighestIndex = -1;
    }
  }

  function scheduleMixedWindowFlush() {
    clearMixedWindowFlushTimer();
    if (stopped || mixedWindowAnchorMs === null || mixedWindowNextFlushIndex > mixedWindowHighestIndex) return;
    const nextDueAt = mixedWindowAnchorMs + ((mixedWindowNextFlushIndex + 1) * MIXED_STT_WINDOW_MS);
    const waitMs = Math.max(0, Math.ceil(nextDueAt - Date.now()));
    mixedWindowFlushTimer = pipelineTimers.setTimeout(() => {
      mixedWindowFlushTimer = null;
      flushMixedWindows();
      scheduleMixedWindowFlush();
    }, waitMs);
    mixedWindowFlushTimer.unref?.();
  }

  function mixIntoUnknownStream(buffer) {
    const now = Date.now();
    if (mixedWindowAnchorMs === null) mixedWindowAnchorMs = now;

    const startSample = Math.max(
      0,
      Math.round(((now - mixedWindowAnchorMs) * (config.stt.sampleRate || 16_000)) / 1000)
    );
    const sampleCount = Math.floor(buffer.length / 2);
    for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex += 1) {
      const absoluteSample = startSample + sampleIndex;
      const windowIndex = Math.floor(absoluteSample / mixedWindowSamples);
      const windowOffset = absoluteSample % mixedWindowSamples;
      let window = mixedWindowFrames.get(windowIndex);
      if (!window) {
        window = new Int32Array(mixedWindowSamples);
        mixedWindowFrames.set(windowIndex, window);
      }
      window[windowOffset] += buffer.readInt16LE(sampleIndex * 2);
      if (windowIndex > mixedWindowHighestIndex) mixedWindowHighestIndex = windowIndex;
    }
    flushMixedWindows();
    scheduleMixedWindowFlush();
  }

  function currentSlotFor(slot) {
    return slot && speakerSlots.get(slot.speaker.id) === slot ? slot : null;
  }

  function closeSpeakerSlot(slot) {
    if (!slot) return;
    const current = currentSlotFor(slot);
    if (!current) return;
    speakerSlots.delete(slot.speaker.id);
    slot.closed = true;
    try {
      const closeResult = slot.stt.close();
      Promise.resolve(closeResult).catch(() => {});
    } catch {
      // no-op
    }
  }

  function findLruSlot() {
    let candidate = null;
    for (const slot of speakerSlots.values()) {
      if (!candidate || slot.lastArrivalSeq < candidate.lastArrivalSeq) {
        candidate = slot;
      }
    }
    return candidate;
  }

  function maybeEvictSpeakerSlot(slot) {
    const current = currentSlotFor(slot);
    if (!current) return;
    if (findLruSlot() !== current) return;
    closeSpeakerSlot(current);
  }

  function faceListenPulse() {
    if (!faceMode || session.localAvatarSession?.listenReactions !== true || turnState.isAgentSpeaking) return;
    emitObserverEvent("face_listen", { active: true });
    clearTimeout(faceListenTimer);
    faceListenTimer = setTimeout(() => emitObserverEvent("face_listen", { active: false }), 1200);
    faceListenTimer.unref?.();
  }
  function faceListenCue(text) {
    if (!faceMode || session.localAvatarSession?.listenReactions !== true || !text) return;
    clearTimeout(faceListenTimer);
    emitObserverEvent("face_listen", { active: false });
    const generation = ++faceCueGeneration;
    if (getEffectiveValue("emotion_judge") !== "jev" || Date.now() - faceCueAt < 4000) return;
    faceCueAt = Date.now();
    import("./emotion/index.js").then(({ judgeEmotion }) => judgeEmotion(text, { mode: "jev", listening: true }))
      .then((cue) => {
        if (cue && !stopped && generation === faceCueGeneration && session.localAvatarSession?.listenReactions === true) emitObserverEvent("face_listen", { cue });
      }).catch(() => {});
  }

  function onSttTranscript(text, isFinal, confidence, speaker = null) {
    if (isFinal) {
      console.log(`🎤  [interim→final]${speakerTag(speaker)} ${text}`);
      return;
    }

    const interim = String(text || "").trim();
    const now = Date.now();
    if (interim && !isNoiseInterim(interim)) {
      lastUserSpeechAt = now;
      liveUserSpeechUntil = now + LIVE_USER_SPEECH_HOLD_MS;
      lastLiveSpeechSpeakerId = speakerKeyOf(speaker);
      liveInterimSeq += 1;
      if (turnHold && lastLiveSpeechSpeakerId && lastLiveSpeechSpeakerId !== turnHold.speakerId) {
        clearTurnHold("other_speaker_interim");
      }
      if (faceMode) faceListenPulse();
    }

    if (gateState === "CLOSED") {
      return;
    }

    if (
      ENABLE_BARGE_IN &&
      echoesOwnOutput &&
      interim &&
      interim.length >= BARGE_IN_MIN_CHARS &&
      turnState.isAgentSpeaking &&
      currentAbort &&
      !currentAbort.signal?.aborted
    ) {
      const hasLowConfidence = Number.isFinite(confidence) && confidence < BARGE_IN_CONFIDENCE_MIN;
      const isNoise = isNoiseInterim(interim);

      if (hasLowConfidence || isNoise) {
        console.log("🧹  Barge-in ignored (noise/conf)");
        return;
      }

      console.log(`🛑  Barge-in detected: "${interim.slice(0, 50)}" — aborting TTS/LLM`);
      abortPlayback(currentAbort, "barge_in");
      currentAbort = null;
      clearAgentSpeaking();
      turnState.inputCooldownUntil = 0;
    }
  }

  // ── #267 jev reply trigger (opt-in; docs/design/267-jev-turn-taking.md) ──
  function speakerKeyOf(speaker) {
    const id = speaker && speaker.id !== undefined && speaker.id !== null ? String(speaker.id) : "";
    return id && id !== UNKNOWN_SPEAKER_ID ? id : null;
  }

  function isJevReplyMode() {
    if (getEffectiveValue("agent_reply_trigger") !== "jev") return false;
    if (!floorEnabled) return true;
    if (!hubReplyTriggerWarned) {
      hubReplyTriggerWarned = true;
      console.warn("⚠️  agent.replyTrigger=jev is not used while the floor hub is enabled; wake words apply");
    }
    return false;
  }

  function loadTurnJudge() {
    if (!turnJudgeModule) turnJudgeModule = require("./turn-judge");
    return turnJudgeModule;
  }

  function readTurnJudgeSettings() {
    const read = (id, fallback) => {
      const value = getEffectiveValue(id);
      return typeof value === "number" && Number.isFinite(value) ? value : fallback;
    };
    return {
      addressedMin: read("agent_reply_judge_addressed_min", 0.75),
      finishedMin: read("agent_reply_judge_finished_min", 0.75),
      continuationWaitMs: read("agent_reply_judge_continuation_wait_ms", 3000),
      timeoutMs: read("agent_reply_judge_timeout_ms", 800),
      contextLines: read("agent_reply_judge_context_lines", 6),
    };
  }

  function isTurnBusy() {
    return isProcessing || gateState === "CLOSED" || turnState.isAgentSpeaking;
  }

  function clearTurnHold(reason) {
    const hold = turnHold;
    if (!hold) return false;
    turnHold = null;
    holdGeneration += 1;
    if (hold.timer) pipelineTimers.clearTimeout(hold.timer);
    hold.timer = null;
    hold.controller?.abort();
    if (reason) console.log(`🧭 [turn-judge] hold cleared reason=${reason}`);
    return true;
  }

  // P2: resolve the hold synchronously when a new utterance_end arrives.
  function noteTurnHoldArrival(text, speaker, arrival) {
    const hold = turnHold;
    if (!hold) return;
    if (detectWakeAgent(text, agentProfile).detected) {
      clearTurnHold("wake");
      return;
    }
    if (config.exitDetection !== false && isExitCommand(text, agentProfile, config.exit)) {
      clearTurnHold("exit");
      return;
    }
    const key = speakerKeyOf(speaker);
    if (!key || key !== hold.speakerId) {
      clearTurnHold("other_speaker");
      return;
    }
    if (arrival.busyAtArrival || agentTurnGeneration !== hold.turnGen) {
      clearTurnHold("busy");
      return;
    }
    hold.continuationArrived = true;
    if (hold.timer) pipelineTimers.clearTimeout(hold.timer);
    hold.timer = null;
    arrival.mergeHold = hold;
  }

  function turnJudgeAssistant() {
    const label = String(agentProfile.displayName || agentProfile.name || agentId || "Caty");
    const alias = (agentProfile.wakeWords || []).map((word) => String(word || "").trim())
      .find((word) => word && word.toLowerCase() !== label.toLowerCase());
    return { label, name: alias ? `${label} (${alias})` : label };
  }

  function turnJudgeContext(excluded, limit) {
    const people = limit > 0
      ? transcriptBuffer.filter((entry) => entry && !entry.turnJudgeSuperseded && !excluded.includes(entry)).slice(-limit)
      : [];
    const replies = session.conversationLog
      .filter((entry) => entry?.role === "assistant" && (!agentId || !entry.agentId || entry.agentId === agentId))
      .slice(-2);
    return [
      ...people.map((entry) => ({ at: String(entry.timestamp || ""), speakerKey: speakerKeyOf(entry.speaker), text: entry.text })),
      ...replies.map((entry) => ({ at: String(entry.timestamp || ""), assistant: true, text: entry.content })),
    ].sort((left, right) => (left.at < right.at ? -1 : left.at > right.at ? 1 : 0));
  }

  // §2.3 / P1 / P5: t=0 pure peek, then start the judge concurrently with the
  // post-utterance sleep. Returns null when the line must not be judged.
  function startTurnJudge(text, speaker, arrival, metricsTurnId) {
    if (stopped) return null;
    const wake = detectWakeAgent(text, agentProfile).detected;
    if (wake || (config.exitDetection !== false && isExitCommand(text, agentProfile, config.exit))) {
      clearTurnHold(wake ? "wake" : "exit");
      return null;
    }
    const hold = turnHold;
    const merging = Boolean(hold && arrival.mergeHold === hold && hold.continuationArrived);
    if (merging) arrival.mergeConsumed = true;
    if (hold && !merging) clearTurnHold("superseded");
    if (arrival.busyAtArrival || isTurnBusy() || arrival.turnGenAtArrival !== agentTurnGeneration
      || (merging && hold.turnGen !== agentTurnGeneration)) {
      if (merging) clearTurnHold("busy");
      return null;
    }
    const settings = readTurnJudgeSettings();
    const { judgeTurn, buildJudgeState, buildQuestions } = loadTurnJudge();
    const assistant = turnJudgeAssistant();
    const latestText = merging ? `${hold.text} ${text}` : text;
    const state = buildJudgeState({
      assistantName: assistant.name,
      assistantLabel: assistant.label,
      lines: turnJudgeContext(merging ? [hold.entry] : [], settings.contextLines),
      latest: { speakerKey: speakerKeyOf(speaker), text: latestText },
    });
    const controller = new AbortController();
    if (merging) hold.controller = controller;
    turnJudgeControllers.add(controller);
    const promise = Promise.resolve()
      .then(() => judgeTurn({
        state,
        questions: buildQuestions(assistant.label),
        addressedMin: settings.addressedMin,
        finishedMin: settings.finishedMin,
        timeoutMs: settings.timeoutMs,
        signal: controller.signal,
      }))
      .catch(() => ({ decision: "ignore", addressed: null, finished: null, latencyMs: 0, reason: "error" }))
      .finally(() => turnJudgeControllers.delete(controller));
    return {
      stage: merging ? "merged" : "first",
      text: latestText,
      hold: merging ? hold : null,
      decisionGen: ++decisionGeneration,
      turnGen: arrival.turnGenAtArrival,
      interimSeq: arrival.interimSeqAtArrival,
      controller,
      promise,
      metricsTurnId,
      settings,
    };
  }

  function logTurnJudgement(stage, decision, result, reason, text, metricsTurnId) {
    const score = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
    const shown = (value) => (score(value) === null ? "-" : score(value).toFixed(2));
    const latencyMs = Number.isFinite(result?.latencyMs) ? Math.max(0, Math.round(result.latencyMs)) : 0;
    console.log(`🧭 [turn-judge] decision=${decision} addressed=${shown(result?.addressed)} finished=${shown(result?.finished)} ms=${latencyMs} reason=${reason} stage=${stage} provider=${result?.provider || "-"} fallback=${result?.fallbackReason || "-"} "${String(text || "").slice(0, 40)}"`);
    recordMetric("turn_judge", {
      turn_id: metricsTurnId,
      decision,
      addressed: score(result?.addressed),
      finished: score(result?.finished),
      latency_ms: latencyMs,
      reason,
      stage,
      provider: result?.provider || null,
      fallback_reason: result?.fallbackReason || null,
    });
  }

  // P5 / P6: a jev speak commits only when it is the newest decision and Caty
  // is idle; it never takes the interrupt branch of handleUtteranceEnd.
  function turnJudgeBlockReason(run, decision) {
    if (stopped) return "stopped";
    if (!isJevReplyMode()) return "mode_switch";
    if (run.decisionGen !== decisionGeneration) return "superseded";
    // Someone (attributed or not) started talking after this line ended: a
    // speak now would talk over them. The line's own interims precede its
    // utterance_end, so they never trip this.
    if (decision === "speak" && liveInterimSeq !== run.interimSeq) return "new_speech";
    if (isTurnBusy()) return "busy";
    if (run.turnGen !== agentTurnGeneration) return "agent_turn";
    if (run.hold && turnHold !== run.hold) return "hold_cleared";
    return null;
  }

  async function resolveTurnJudge(run, entry, speaker) {
    const result = await run.promise;
    let decision = result.decision;
    let reason = result.reason;
    if (run.stage === "merged" && decision === "wait") {
      decision = "ignore";
      reason = "second_wait";
    }
    if (decision !== "ignore") {
      const blocked = turnJudgeBlockReason(run, decision);
      if (blocked) {
        decision = "ignore";
        reason = blocked;
      }
    }
    logTurnJudgement(run.stage, decision, result, reason, run.text, run.metricsTurnId);
    if (run.hold && turnHold === run.hold) clearTurnHold(null);
    if (decision === "speak") {
      await commitJevSpeak(entry, run.text, speaker, run.metricsTurnId, run.hold ? [run.hold.entry] : []);
      return true;
    }
    if (decision === "wait") {
      holdTurn(run, entry, speaker, result);
      return true;
    }
    return false;
  }

  function holdTurn(run, entry, speaker, result) {
    clearTurnHold("replaced");
    const waitMs = run.settings.continuationWaitMs;
    const now = Date.now();
    const hold = {
      generation: ++holdGeneration,
      text: run.text,
      speakerId: speakerKeyOf(speaker),
      speaker,
      entry,
      metricsTurnId: run.metricsTurnId,
      turnGen: run.turnGen,
      addressed: result.addressed,
      finished: result.finished,
      provider: result.provider,
      fallbackReason: result.fallbackReason,
      deadline: now + waitMs,
      cap: now + 2 * waitMs,
      continuationArrived: false,
      extended: false,
      timer: null,
      controller: null,
    };
    turnHold = hold;
    pushTranscriptEntry(entry);
    console.log(`🔇  [会議音声・保留]${speakerTag(speaker)} "${run.text.slice(0, 50)}..."`);
    appendConversationEntry("user", `[会議音声・保留] ${run.text}`, agentId || null, speaker);
    scheduleTurnHoldTimer(hold, waitMs);
  }

  function scheduleTurnHoldTimer(hold, delayMs) {
    hold.timer = pipelineTimers.setTimeout(() => {
      hold.timer = null;
      if (turnHold !== hold) return;
      // The timer never speaks itself: the deadline job runs inside the chain.
      utteranceChain = utteranceChain
        .then(() => runTurnHoldDeadline(hold))
        .catch((err) => console.error("❌  turn-judge deadline error:", scrubErrorMessage(err, gatewayToken)));
    }, Math.max(0, delayMs));
    hold.timer?.unref?.();
  }

  // §2.4 deadline + P3 / P4: every outcome clears the hold in one step.
  async function runTurnHoldDeadline(hold) {
    if (turnHold !== hold || hold.continuationArrived) return;
    const decisionGen = ++decisionGeneration;
    const now = Date.now();
    let reason = null;
    if (stopped) reason = "stopped";
    else if (!isJevReplyMode()) reason = "mode_switch";
    else if (isTurnBusy()) reason = "busy";
    else if (agentTurnGeneration !== hold.turnGen) reason = "agent_turn";
    else if (hold.extended) reason = "cap";
    else if (now < liveUserSpeechUntil) {
      if (hold.speakerId && lastLiveSpeechSpeakerId === hold.speakerId && now < hold.cap) {
        hold.extended = true;
        scheduleTurnHoldTimer(hold, hold.cap - now);
        return;
      }
      reason = "other_speech";
    }
    clearTurnHold(null);
    const decision = reason ? "ignore" : "speak";
    logTurnJudgement("deadline", decision, {
      addressed: hold.addressed, finished: hold.finished, latencyMs: 0, provider: hold.provider, fallbackReason: hold.fallbackReason,
    }, reason || "deadline_idle", hold.text, hold.metricsTurnId);
    if (decision !== "speak" || decisionGen !== decisionGeneration) return;
    utteranceSeq += 1;
    const entry = {
      seq: utteranceSeq,
      text: hold.text,
      timestamp: new Date().toISOString(),
      speaker: hold.speaker,
      addressed: false,
      injectToLlm: false,
      sentToLlm: false,
      metricsTurnId: hold.metricsTurnId,
    };
    await commitJevSpeak(entry, hold.text, hold.speaker, hold.metricsTurnId, [hold.entry]);
  }

  // P7: the spoken text becomes a normal addressed entry; the earlier
  // [会議音声・保留] entry stays as history but never re-enters the prompt.
  async function commitJevSpeak(entry, text, speaker, metricsTurnId, supersededEntries) {
    for (const held of supersededEntries) {
      if (!held) continue;
      held.sentToLlm = true;
      held.turnJudgeSuperseded = true;
    }
    entry.text = text;
    entry.addressed = true;
    entry.injectToLlm = true;
    gateState = "CLOSED";
    turnState.gateState = gateState;
    pushTranscriptEntry(entry);
    console.log("🧭 [turn-judge] reply without wake word — Gate → CLOSED");
    lastUserTranscript = text;
    appendConversationEntry("user", text, agentId || null, speaker);
    const prompt = buildMeetingContextPromptWithEntries(transcriptBuffer, entry, text, meetingContextOptions);
    console.log(`📋  Injected meeting context (${transcriptBuffer.length} buffered entries)`);
    const forceImmediateAck = !hasSentInitialWakeAck;
    if (forceImmediateAck) hasSentInitialWakeAck = true;
    await processUserInput(prompt.text, {
      forceImmediateAck,
      ackSourceText: text,
      contextEntries: prompt.entries,
      currentEntry: entry,
      metricsTurnId,
    });
  }

  let utteranceChain = Promise.resolve();
  function onSttUtteranceEnd(userText, speaker = null, slot = null) {
    const cleanedText = String(userText || "").trim();
    if (faceMode) faceListenCue(cleanedText);
    const turnArrival = {
      busyAtArrival: isTurnBusy(),
      turnGenAtArrival: agentTurnGeneration,
      interimSeqAtArrival: liveInterimSeq,
      mergeHold: null,
      mergeConsumed: false,
    };
    if (cleanedText) {
      decisionGeneration += 1;
      lastLiveSpeechSpeakerId = speakerKeyOf(speaker);
      if (turnHold) noteTurnHoldArrival(cleanedText, speaker, turnArrival);
    }
    const floorTurn = { cancelled: false, fallbackGeneration: null, verdictPromise: null };
    const muted = suppressForFloorMute("wake");
    const waitingAssignment = muted ? null : floorClient?.claimAssignment() || null;
    const reportedVerdictPromise = muted ? null : floorClient?.reportText(cleanedText, {
      onFallbackCancel: () => {
        floorTurn.cancelled = true;
        handleFloorAbort("late_assignment", floorTurn.fallbackGeneration);
      },
    }) || null;
    floorTurn.verdictPromise = waitingAssignment
      ? Promise.resolve({ kind: "assigned", assignment: waitingAssignment })
      : reportedVerdictPromise;
    const metricsTurnId = cleanedText ? nextMetricsTurnId() : null;
    if (metricsTurnId) {
      recordMetric("utterance_end", {
        turn_id: metricsTurnId,
        transcript_char_count: cleanedText.length,
      });
    }
    if (isProcessing && cleanedText && isWakeCancelText(cleanedText, agentProfile, resolvedRegex)) {
      clearTurnHold("wake_cancel");
      const wakeCancelPromise = handleWakeCancelAbort(cleanedText)
        .catch((err) => console.error("❌  wake+cancel handler error:", scrubErrorMessage(err, gatewayToken)));
      if (slot) {
        utteranceChain = utteranceChain
          .then(() => wakeCancelPromise)
          .then(() => maybeEvictSpeakerSlot(slot))
          .catch((err) => console.error("❌  wake+cancel slot cleanup error:", scrubErrorMessage(err, gatewayToken)));
      }
      return wakeCancelPromise;
    }

    utteranceChain = utteranceChain
      .then(() => {
        if (slot && !currentSlotFor(slot)) return;
        return handleUtteranceEnd(userText, metricsTurnId, floorTurn, speaker, turnArrival);
      })
      .then(() => {
        if (slot) maybeEvictSpeakerSlot(slot);
      })
      .catch((err) => console.error("❌  utterance_end handler error:", scrubErrorMessage(err, gatewayToken)));
    if (turnArrival.mergeHold) {
      // P4: a continuation that never reached its merge leaves no orphaned hold.
      utteranceChain = utteranceChain.then(() => {
        if (!turnArrival.mergeConsumed && turnHold === turnArrival.mergeHold) clearTurnHold("continuation_dropped");
      });
    }
  }

  function attachSttListeners(stream, speakerResolver, slot = null) {
    stream.on("transcript", (text, isFinal, confidence) => {
      if (slot && !currentSlotFor(slot)) return;
      onSttTranscript(text, isFinal, confidence, speakerResolver());
    });
    stream.on("utterance_end", (userText) => {
      if (slot && !currentSlotFor(slot)) return;
      onSttUtteranceEnd(userText, speakerResolver(), slot);
    });
    stream.on("error", (err) => {
      if (slot && !currentSlotFor(slot)) return;
      console.error("❌  STT error:", scrubErrorMessage(err, gatewayToken));
    });
  }

  function createSpeakerSlot(speaker) {
    const slot = {
      speaker: cloneSpeakerMeta(speaker),
      stt: createAttributedStt(),
      lastArrivalSeq: ++slotArrivalSeq,
      closed: false,
    };
    speakerSlots.set(String(slot.speaker.id), slot);
    attachSttListeners(slot.stt, () => cloneSpeakerMeta(slot.speaker), slot);
    return slot;
  }

  function routeAttributedAudio(buffer, speaker) {
    const normalizedSpeaker = cloneSpeakerMeta(speaker);
    if (!normalizedSpeaker) return;
    if (normalizedSpeaker.id === UNKNOWN_SPEAKER_ID) {
      mixIntoUnknownStream(buffer);
      return;
    }

    let slot = speakerSlots.get(normalizedSpeaker.id);
    if (!slot && speakerSlots.size < MAX_ATTRIBUTED_STT) {
      slot = createSpeakerSlot(normalizedSpeaker);
    }
    if (slot) {
      slot.speaker = normalizedSpeaker;
      slot.lastArrivalSeq = ++slotArrivalSeq;
      slot.stt.send(buffer);
      return;
    }
    mixIntoUnknownStream(buffer);
  }

  attachSttListeners(stt, () => currentMixedSpeaker());

  async function handleUtteranceEnd(userText, metricsTurnId = null, floorTurn = null, speaker = null, turnArrival = null) {
    const cleanedText = String(userText || "").trim();
    if (!cleanedText) return;
    if (suppressForFloorMute("wake")) return;
    lastUserSpeechAt = Date.now();
    liveUserSpeechUntil = Date.now() + LIVE_USER_SPEECH_HOLD_MS;
    const attributedSpeaker = cloneSpeakerMeta(speaker);
    lastLiveSpeechSpeakerId = speakerKeyOf(attributedSpeaker);
    // #267: jev mode only. With agent.replyTrigger "wake" or the hub on, the
    // judge is never loaded and the order below is unchanged (§2.2).
    let turnJudgeRun = null;
    if (isJevReplyMode()) {
      turnJudgeRun = startTurnJudge(cleanedText, attributedSpeaker, turnArrival || {
        busyAtArrival: isTurnBusy(),
        turnGenAtArrival: agentTurnGeneration,
        interimSeqAtArrival: liveInterimSeq,
        mergeHold: null,
        mergeConsumed: false,
      }, metricsTurnId);
    } else if (turnHold) {
      clearTurnHold("mode_switch");
    }

    // #8 Barge-in companion: small post-utterance buffer to reduce premature turn-taking.
    if (POST_UTTERANCE_BUFFER_MS > 0) {
      await sleep(POST_UTTERANCE_BUFFER_MS);
    }

    console.log(`💬  [user]${speakerTag(attributedSpeaker)} ${cleanedText}`);

    let currentWakeEntry = null;
    let hubAuthorized = false;
    const exitRequested = config.exitDetection !== false
      && isExitCommand(cleanedText, agentProfile, config.exit);
    if (floorEnabled) {
      utteranceSeq += 1;
      const entry = {
        seq: utteranceSeq,
        text: cleanedText,
        timestamp: new Date().toISOString(),
        speaker: attributedSpeaker,
        addressed: false,
        injectToLlm: false,
        sentToLlm: false,
        metricsTurnId,
      };
      pushTranscriptEntry(entry);
      gateState = "CLOSED";
      turnState.gateState = gateState;
      if (exitRequested) {
        currentWakeEntry = entry;
        let verdict;
        try {
          verdict = await floorTurn?.verdictPromise;
        } catch (error) {
          console.warn("⚠️  farewell floor verdict failed:", scrubErrorMessage(error, gatewayToken, hubAuthToken));
          verdict = { kind: "degraded", delayMs: floorClient.fallbackDelayMs() };
        }
        if (
          verdict?.kind === "assigned"
          && !floorTurn?.cancelled
          && isFloorAssignmentCurrent(verdict.assignment)
        ) {
          try {
            await floorClient.acquire(verdict.assignment.roundId);
            hubAuthorized = true;
            entry.addressed = true;
          } catch (error) {
            console.warn("⚠️  farewell floor acquire failed:", error.code || scrubErrorMessage(error, gatewayToken, hubAuthToken));
          }
        } else if (
          verdict?.kind === "assigned"
          && !floorTurn?.cancelled
          && !isFloorAssignmentCurrent(verdict.assignment)
        ) {
          console.warn(
            `⚠️  stale farewell floor assignment ignored round=${verdict.assignment?.roundId}`
            + ` latestRoundSequence=${floorClient.latestRoundSequence} memberId=${floorClient.memberId}`,
          );
        } else if (["verdict_timeout", "degraded"].includes(verdict?.kind) && !floorTurn?.cancelled) {
          const delayMs = verdict.kind === "verdict_timeout"
            ? floorClient.fallbackDelayMs()
            : Number(verdict.delayMs || 0);
          if (delayMs > 0) await sleep(delayMs);
          if (!floorTurn?.cancelled) {
            floorTurn.fallbackGeneration = setFloorFallbackActive(true);
            hubAuthorized = true;
            entry.addressed = true;
          }
        }
      } else {
        let verdict;
        try {
          verdict = await floorTurn?.verdictPromise;
        } catch (error) {
          console.warn("⚠️  floor verdict failed:", scrubErrorMessage(error, gatewayToken, hubAuthToken));
          verdict = { kind: "degraded", delayMs: floorClient.fallbackDelayMs() };
        }

        if (verdict?.kind === "assigned" && isFloorAssignmentCurrent(verdict.assignment)) {
          try {
            await floorClient.acquire(verdict.assignment.roundId);
            hubAuthorized = true;
            entry.addressed = true;
            entry.injectToLlm = true;
            currentWakeEntry = entry;
          } catch (error) {
            console.warn("⚠️  floor acquire failed:", error.code || scrubErrorMessage(error, gatewayToken, hubAuthToken));
            entry.injectToLlm = false;
            appendConversationEntry("user", `[会議音声・未指名] ${cleanedText}`, agentId || null, attributedSpeaker);
            await reopenGateAndRescan("floor_acquire_failed");
            return;
          }
        } else if (verdict?.kind === "assigned" && !isFloorAssignmentCurrent(verdict.assignment)) {
          console.warn(
            `⚠️  stale floor assignment ignored round=${verdict.assignment?.roundId}`
            + ` latestRoundSequence=${floorClient.latestRoundSequence} memberId=${floorClient.memberId}`,
          );
        } else if (["verdict_timeout", "degraded"].includes(verdict?.kind)) {
          const delayMs = verdict.kind === "verdict_timeout"
            ? floorClient.fallbackDelayMs()
            : Number(verdict.delayMs || 0);
          if (delayMs > 0) await sleep(delayMs);
          if (!floorTurn?.cancelled) {
            const wakeResult = detectWakeAgent(cleanedText, agentProfile);
            if (wakeResult.detected) {
              floorTurn.fallbackGeneration = setFloorFallbackActive(true);
              entry.addressed = true;
              entry.injectToLlm = true;
              currentWakeEntry = entry;
              hubAuthorized = true;
            }
          }
        }

        if (!hubAuthorized || floorTurn?.cancelled) {
          setFloorFallbackActive(false);
          entry.addressed = false;
          entry.injectToLlm = false;
          console.log(`🔇  [会議音声・非指名]${speakerTag(attributedSpeaker)} "${cleanedText.slice(0, 50)}..."`);
          appendConversationEntry("user", `[会議音声・未指名] ${cleanedText}`, agentId || null, attributedSpeaker);
          await reopenGateAndRescan("not_assigned");
          return;
        }
      }
    }

    // Exit command detection
    if (exitRequested) {
      turnJudgeRun?.controller.abort();
      console.log("🚪  Exit command detected!");
      appendConversationEntry("user", cleanedText, agentId || null, attributedSpeaker);

      // Speak farewell and emit exit event
      const farewellVoice = config.exitFarewell || resolvedSpeech.exitFarewell;
      // Strip leading emotion tag (S1 paren or S2 bracket) for clean console log
      const farewellLog = farewellVoice.replace(/^[\[(][^\])]*[\])]\s*/, "");
      turnState.isAgentSpeaking = true;
      agentTurnGeneration += 1;
      let farewellStarted = false;
      if (!floorEnabled || hubAuthorized) {
        try {
          await speakSentence(farewellVoice, null, {
            cacheable: true,
            role: "farewell",
            onPlaybackStart: () => { farewellStarted = true; },
          });
        } catch {
          // Floor/TTS failure makes farewell silent; shutdown still proceeds.
        }
      }
      await finishFloorSpeech("farewell");
      clearAgentSpeaking();

      if (!floorEnabled || farewellStarted) {
        appendConversationEntry("assistant", farewellLog, agentId || null);
      }

      // LCM ingest is now handled in handleMeetSessionEnd() (meet-routes.js)
      // after the bot has already left — no blocking delay before exit.

      // Wait for farewell audio to finish playing on the remote end
      // (speakSentence resolves when chunks are sent, not when playback ends)
      const EXIT_GRACE_MS = 3000;
      console.log(`⏳  Waiting ${EXIT_GRACE_MS}ms for farewell playback before exit...`);
      await sleep(EXIT_GRACE_MS);

      emitter.emit("exit_requested", { sessionId: session.id, trigger: "voice_command", text: cleanedText });
      return;
    }

    // Standalone cancel disabled — cancel requires wake word prefix
    // (e.g. "{agentName}、ストップ"). Handled in wake+cancel block below.

    // Wake word detection
    if (!floorEnabled) {
      // Multi-participant mode: create entry with sequence number
      utteranceSeq += 1;
      const wakeResult = detectWakeAgent(cleanedText, agentProfile);
      const entry = {
        seq: utteranceSeq,
        text: cleanedText,
        timestamp: new Date().toISOString(),
        speaker: attributedSpeaker,
        addressed: wakeResult.detected,
        injectToLlm: wakeResult.detected,
        sentToLlm: false,
        metricsTurnId,
      };
      if (isWakeMode && metricsTurnId) {
        recordMetric("wake_decision", {
          turn_id: metricsTurnId,
          addressed: entry.addressed,
        });
      }

      if (!wakeResult.detected) {
        if (turnJudgeRun && await resolveTurnJudge(turnJudgeRun, entry, attributedSpeaker)) return;
        // No wake word: keep for wake re-scan/ops logs, but don't inject into LLM context.
        pushTranscriptEntry(entry);
        console.log(`🔇  [会議音声・未指名]${speakerTag(attributedSpeaker)} "${cleanedText.slice(0, 50)}..."`);
        appendConversationEntry("user", `[会議音声・未指名] ${cleanedText}`, agentId || null, attributedSpeaker);
        return;
      }

      // Wake word detected
      turnJudgeRun?.controller.abort();
      currentWakeEntry = entry;

      // Injection Gate logic
      if (gateState === "OPEN") {
        gateState = "CLOSED";
        turnState.gateState = gateState;
        // Keep the current turn in the ordered buffer; context selection excludes it.
        pushTranscriptEntry(entry);
        console.log("🔔  Wake word detected! Gate → CLOSED");
      } else {
        // Gate is CLOSED: check for wake+cancel combo (immediate abort)
        if (isWakeCancelText(cleanedText, agentProfile, resolvedRegex)) {
          await handleWakeCancelAbort(cleanedText);
          return;
        }
        // Regular wake during CLOSED: queue (don't add to buffer — merge happens in finally)
        console.log(`⏳  Wake word detected but gate CLOSED, queuing: "${cleanedText.slice(0, 50)}..."`);
        enqueuePending(entry);
        return;
      }
    }

    // Keep the latest user transcript for timeout handoff fallback.
    lastUserTranscript = cleanedText;

    // Log to session
    appendConversationEntry("user", cleanedText, agentId || null, attributedSpeaker);

    // If agent is currently speaking/processing, interrupt
    if (isProcessing && currentAbort) {
      console.log("⚡  User interrupted — aborting current response");
      abortPlayback(currentAbort, "turn_interrupted");
      currentAbort = null;
      isProcessing = false;
      clearAgentSpeaking();
    }

    // Build user text with meeting context injection
    const prompt = buildMeetingContextPromptWithEntries(
      transcriptBuffer,
      currentWakeEntry,
      cleanedText,
      meetingContextOptions
    );
    console.log(`📋  Injected meeting context (${transcriptBuffer.length} buffered entries)`);

    // Process user input
    const forceImmediateAck = !hasSentInitialWakeAck;
    if (forceImmediateAck) {
      hasSentInitialWakeAck = true;
    }
    await processUserInput(prompt.text, {
      forceImmediateAck,
      ackSourceText: cleanedText,
      contextEntries: prompt.entries,
      currentEntry: currentWakeEntry,
      metricsTurnId,
    });
  }

  async function reopenGateAndRescan(reason = "turn_exit", { replay = true } = {}) {
    try {
      // Hub-mode utterances already reported directly from utterance_end and
      // remain serialized by utteranceChain. Replaying them here would bypass
      // their authoritative verdict and floor request.
      if (!floorEnabled && replay && pendingQueue.length > 0) {
        for (const entry of pendingQueue) pushTranscriptEntry(entry);
        const pendingCopy = [...pendingQueue];
        pendingQueue.length = 0;

        for (let i = 0; i < pendingCopy.length; i++) {
          const entry = pendingCopy[i];
          const wakeResult = detectWakeAgent(entry.text, agentProfile);
          if (!wakeResult.detected) continue;

          console.log(`🔔  Pending wake word found: "${entry.text.slice(0, 50)}"`);
          for (const remaining of pendingCopy.slice(i + 1)) enqueuePending(remaining);
          const pendingPrompt = buildMeetingContextPromptWithEntries(
            transcriptBuffer,
            entry,
            entry.text,
            meetingContextOptions
          );
          appendConversationEntry("user", entry.text, agentId || null, entry.speaker || null);
          lastUserTranscript = entry.text;
          const forceImmediateAck = !hasSentInitialWakeAck;
          if (forceImmediateAck) hasSentInitialWakeAck = true;
          await processUserInput(pendingPrompt.text, {
            forceImmediateAck,
            ackSourceText: entry.text,
            contextEntries: pendingPrompt.entries,
            currentEntry: entry,
            metricsTurnId: entry.metricsTurnId || null,
          });
          return;
        }
      }
    } catch (error) {
      console.error("❌  Pending replay error:", scrubErrorMessage(error, gatewayToken));
    }
    gateState = "OPEN";
    turnState.gateState = gateState;
    emitter.emit("gate_reopened", { reason });
  }

  // ── Process user input: LLM → TTS ──────────────────────────────
  async function processUserInput(userText, options = {}) {
    if (suppressForFloorMute("turn")) return;
    gateState = "CLOSED";
    turnState.gateState = gateState;
    const {
      forceImmediateAck = false,
      ackSourceText = userText,
      contextEntries = [],
      currentEntry = null,
      metricsTurnId = null,
    } = options;
    isProcessing = true;
    agentTurnGeneration += 1;
    const abort = new AbortController();
    currentAbort = abort;
    const requestAgentId = agentId;

    let progressTimer = null;
    let llmTimeoutTimer = null;
    let firstTokenDelegateTimer = null;
    let firstTokenDelegateStartedAt = 0;
    let progressPingIndex = 0;
    let mainResponseStarted = false;
    let spokenSentenceCount = 0;
    let firstChunkSeen = false;
    let llmFirstResponseTimedOut = false;
    let forcedDelegationFired = false;
    let llmTimeoutFallbackPlayed = false;
    let llmRequestStartedAt = 0;
    let llmResponseStatus = null;
    let llmResponseAt = 0;
    let llmFirstEventAt = 0;
    let handoffAttempted = false;
    let ttsPlaybackStartRecorded = false;
    const shortSkipReason = gatewayEventsEnabled && !circuitBreakerOpen
      ? getShortUtteranceSkipReason(ackSourceText, gatewayEventsConfig.shortUtteranceSkipChars ?? 24, resolvedRegex)
      : null;
    const normalizeLlmResponseStatus = (statusCode) => {
      const parsed = Number(statusCode);
      return Number.isInteger(parsed) && parsed >= 100 && parsed <= 999 ? parsed : null;
    };
    const relativeMsLabel = (timestamp) => {
      if (!(llmRequestStartedAt > 0) || !(timestamp > 0)) return "none";
      return `+${Math.max(0, timestamp - llmRequestStartedAt)}ms`;
    };
    const buildLlmTimeoutStageSummary = () => {
      const stage = llmResponseAt > 0
        ? (llmFirstEventAt > 0 ? "stream_no_content" : "agent_no_output")
        : "gateway_no_response";
      const gatewayResponse = llmResponseAt > 0
        ? `HTTP ${llmResponseStatus ?? "unknown"} ${relativeMsLabel(llmResponseAt)}`
        : "none";
      return `[stage=${stage}; request_sent=${llmRequestStartedAt > 0 ? "+0ms" : "none"}; gateway_response=${gatewayResponse}; stream_event=${relativeMsLabel(llmFirstEventAt)}; tts=${ttsPlaybackStartRecorded ? "started" : "not_started"}; diagnostic=${diagnosticIdFor("llm", stage)}]`;
    };

    const stopProgressTimer = () => {
      if (progressTimer) {
        clearInterval(progressTimer);
        progressTimer = null;
      }
    };

    const stopLlmTimeoutTimer = () => {
      if (llmTimeoutTimer) {
        clearTimeout(llmTimeoutTimer);
        llmTimeoutTimer = null;
      }
    };

    const stopFirstTokenDelegateTimer = () => {
      if (firstTokenDelegateTimer) {
        clearTimeout(firstTokenDelegateTimer);
        firstTokenDelegateTimer = null;
      }
    };

    const stopFirstResponseTimers = () => {
      stopFirstTokenDelegateTimer();
      stopLlmTimeoutTimer();
    };

    abort.signal.addEventListener("abort", stopFirstResponseTimers, { once: true });

    const appendAssistantLog = (text) => {
      appendConversationEntry("assistant", text, agentId || null);
    };

    const recordTtsPlaybackStartOnce = (text, source) => {
      if (ttsPlaybackStartRecorded) return;
      if (metricsTurnId && ttsPlaybackStartRecordedTurnIds.has(metricsTurnId)) return;
      ttsPlaybackStartRecorded = true;
      if (metricsTurnId) ttsPlaybackStartRecordedTurnIds.add(metricsTurnId);
      recordMetric("tts_playback_start", {
        turn_id: metricsTurnId,
        source,
        text_char_count: String(text || "").length,
      });
    };

    // Returns Promise<boolean>: true if Gateway accepted the handoff (HTTP 2xx/3xx),
    // false on HTTP error / network error / timeout. Caller uses this to decide
    // whether to speak the "shared to Slack" line — we no longer claim Slack
    // before the handoff actually succeeds.
    const requestTimeoutHandoff = (transcript) => {
      const trimmed = String(transcript || "").trim();
      if (!trimmed) {
        console.log("⏭️  Timeout handoff skipped (empty transcript)");
        return Promise.resolve(false);
      }

      if (isOpenclawProvider && (!config.llm.gateway?.url || !config.llm.gateway?.token)) {
        console.log("⏭️  Timeout handoff skipped (OpenClaw Gateway unavailable)");
        return Promise.resolve(false);
      }

      return new Promise((resolve) => {
        let settled = false;
        let gatewayModeHandoff = false;
        let handoffLabel = previewForLog(trimmed, 60);
        let handoffMarked = false;
        const finish = (success) => {
          if (settled) return;
          settled = true;
          if (success && gatewayModeHandoff && !handoffMarked) {
            handoffMarked = true;
            markHandoffDispatched(handoffLabel, "forced", Date.now(), { utteranceExcerpt: trimmed });
          }
          resolve(success);
        };

        try {
          gatewayModeHandoff = gatewayEventsEnabled === true;
          const handoffPrompt = renderTemplate(
            gatewayModeHandoff ? resolvedPrompts.timeoutHandoffGateway : resolvedPrompts.timeoutHandoffSlack,
            { request: trimmed }
          );
          const handoffSessionUser = gatewayModeHandoff && gatewayEventsConfig.handoffDelegateSession !== false
            ? `${agentState.sessionUser}-delegate`
            : agentState.sessionUser;
          if (typeof llmProvider.timeoutHandoff !== "function") {
            // null (vs false) = handoff not supported by this provider; the
            // success === null guard below skips followup speech entirely.
            // openclaw's timeoutHandoff only ever resolves booleans.
            finish(null);
            return;
          }

          llmProvider.timeoutHandoff({
            openclawUrl: config.llm.gateway?.url,
            openclawToken: config.llm.gateway?.token,
            model: agentState.model || config.llm.model || "openclaw",
            systemPrompt: gatewayModeHandoff
              ? resolvedPrompts.timeoutHandoffGatewaySystem
              : resolvedPrompts.timeoutHandoffSlackSystem,
            userPrompt: handoffPrompt,
            sessionUser: handoffSessionUser,
            gatewayModeHandoff,
            onDispatched: () => {
              recordMetric("handoff_requested", {
                turn_id: metricsTurnId,
                transcript_char_count: trimmed.length,
                ...(gatewayModeHandoff ? { session_user: handoffSessionUser } : {}),
              });
            },
          }).then(finish, () => finish(false));

          console.log(`🔄  Timeout handoff spawned for: "${trimmed.slice(0, 80)}${trimmed.length > 80 ? "…" : ""}"`);
        } catch (err) {
          console.error("❌  Timeout handoff setup error:", scrubErrorMessage(err, gatewayToken));
          finish(false);
        }
      });
    };

    const maybeSpeakLlmTimeoutFallback = async () => {
      if ((!llmFirstResponseTimedOut && !forcedDelegationFired) || llmTimeoutFallbackPlayed) return;
      llmTimeoutFallbackPlayed = true;

      stopProgressTimer();
      turnState.isAgentSpeaking = true;
      const timeoutMsg = forcedDelegationFired
        ? (gatewayEventsEnabled ? resolvedSpeech.forcedDelegationFallbackMeet : resolvedSpeech.forcedDelegationFallback)
        : (config.timeoutFallback || resolvedSpeech.timeoutFallback);
      try {
        await speakSentence(timeoutMsg, null, {
          cacheable: true,
          role: "timeout",
          onPlaybackStart: () => {
            if (forcedDelegationFired) {
              recordTtsPlaybackStartOnce(timeoutMsg, "forced_delegation");
              return;
            }
            recordMetric("timeout_fallback_fired", {
              turn_id: metricsTurnId,
              text_char_count: timeoutMsg.length,
            });
          },
        });
      } catch { /* ignore TTS error during fallback */ }
      appendAssistantLog(timeoutMsg);

      // Release barge-in window so the user can cancel/redirect during the
      // up-to-5s handoff await. Without this, the agent appears deaf for ~8-9s
      // between "ちょっと時間がかかってるね" and the Slack confirmation.
      clearAgentSpeaking();
      turnState.inputCooldownUntil = Date.now() + (config.echoCooldownMs || 300);

      if (!handoffAttempted) {
        const transcriptForHandoff = String(lastUserTranscript || "").trim();
        if (transcriptForHandoff) {
          handoffAttempted = true;
          const handoffLabel = previewForLog(transcriptForHandoff, 60);
          const queuedShortUtterance = gatewayEventsEnabled
            && !circuitBreakerOpen
            && Boolean(getShortUtteranceSkipReason(transcriptForHandoff, gatewayEventsConfig.shortUtteranceSkipChars ?? 24, resolvedRegex));
          const success = await dispatchOrEnqueueHandoff(
            transcriptForHandoff,
            handoffLabel,
            () => requestTimeoutHandoff(transcriptForHandoff),
            { shortUtterance: queuedShortUtterance }
          );
          if (success === null) return;
          // If user already barged-in or aborted during the handoff await,
          // skip the followup line — they have moved on.
          if (abort.signal.aborted && !forcedDelegationFired) return;
          turnState.isAgentSpeaking = true;
          const followup = success
            ? (gatewayEventsEnabled ? resolvedSpeech.handoffUnconfirmedMeet : resolvedSpeech.handoffSuccess)
            : (gatewayEventsEnabled && pendingHandoffQueue.length >= PENDING_HANDOFF_MAX ? resolvedSpeech.handoffBusyMeet : resolvedSpeech.handoffFailure);
          try {
            await speakSentence(followup, null, { cacheable: true });
          } catch { /* ignore TTS error during fallback */ }
          appendAssistantLog(followup.replace(/^\([^)]*\)\s*/, ""));
          clearAgentSpeaking();
        } else {
          console.log("⏭️  Timeout handoff skipped (no transcript)");
        }
      }
    };

    const startLlmTimeoutTimer = () => {
      const timeoutMs = Number(config?.llm?.responseTimeoutMs || 0);
      if (!(timeoutMs > 0)) return;

      llmTimeoutTimer = setTimeout(() => {
        if (firstChunkSeen || abort.signal.aborted || !isProcessing) return;
        llmFirstResponseTimedOut = true;
        console.warn(`⏱️  LLM first-response timeout (${timeoutMs}ms) — aborting ${buildLlmTimeoutStageSummary()}`);
        stopFirstResponseTimers();
        abortPlayback(abort, "llm_response_timeout");
      }, timeoutMs);
      llmTimeoutTimer.unref?.();
    };

    const startFirstTokenDelegateTimer = () => {
      if (!isOpenclawProvider) return;
      if (gatewayEventsEnabled && shortSkipReason) {
        recordGatewayMetric("forced_delegation_skipped", {
          turn_id: metricsTurnId,
          reason: shortSkipReason,
          chars: String(ackSourceText || "").trim().length,
        });
        return;
      }
      const thresholdMs = Number(config?.llm?.firstTokenDelegateMs || 0);
      if (!(thresholdMs > 0)) return;

      firstTokenDelegateStartedAt = Date.now();
      firstTokenDelegateTimer = setTimeout(() => {
        if (!shouldForceDelegate({
          thresholdMs,
          firstChunkSeen,
          abortSignal: abort.signal,
          isProcessing,
        })) {
          return;
        }

        forcedDelegationFired = true;
        if (gatewayEventsEnabled) {
          consecutiveTimerATimeouts += 1;
          setCircuitBreakerOpen();
        }
        const elapsedMs = Date.now() - firstTokenDelegateStartedAt;
        recordMetric("forced_delegation_fired", {
          turn_id: metricsTurnId,
          threshold_ms: thresholdMs,
          elapsed_ms: elapsedMs,
        });
        console.warn(`⏱️  LLM first-token delegate threshold (${thresholdMs}ms) — aborting for handoff`);
        if (gatewayEventsEnabled && gatewayEventsConfig.forcedDelegationAbort !== false) {
          // Best-effort only: the gateway API can abort the current parent run,
          // but it cannot rotate parent session keys if that run survives.
          Promise.resolve(gatewayEventsClient.abortSession(agentState.sessionUser)).then((result) => {
            const ok = result === true || result?.ok === true;
            const attempts = Number(result?.attempts || 1);
            recordGatewayMetric("abort_requested", { ok, attempts });
          }).catch((err) => {
            console.warn("⚠️  gateway abort fire-and-forget failed:", scrubErrorMessage(err, gatewayToken));
            recordGatewayMetric("abort_requested", { ok: false, attempts: 1 });
          });
        }
        stopFirstResponseTimers();
        abortPlayback(abort, "first_token_delegation");
      }, thresholdMs);
      firstTokenDelegateTimer.unref?.();
    };

    const maybeProgressPing = async () => {
      if (!ENABLE_PROGRESS_GUARD) return;
      if (abort.signal.aborted || !isProcessing || mainResponseStarted) return;
      if (turnState.isAgentSpeaking) return;
      if (progressPingIndex >= PROGRESS_PING_MAX) {
        stopProgressTimer();
        return;
      }

      const ping = pickProgressPing(progressPingIndex, config.progressPings);
      progressPingIndex += 1;
      turnState.isAgentSpeaking = true;
      console.log(`⏳  Progress ping: "${ping}"`);
      await speakSentence(ping, abort.signal, { cacheable: true, role: "progress" });
      if (!abort.signal.aborted) {
        appendAssistantLog(ping.replace(/^\([^)]*\)\s*/, ""));
        clearAgentSpeaking();
      }

      if (progressPingIndex >= PROGRESS_PING_MAX) {
        stopProgressTimer();
      }
    };

    try {
      // #9 Immediate ack for request-like utterances
      const ackDecisionText = String(ackSourceText ?? userText ?? "");
      if (shouldSendImmediateAck(ackDecisionText, forceImmediateAck) && !abort.signal.aborted) {
        const ack = pickImmediateAck(ackDecisionText, agentProfile.ackVariants || config.ackVariants, resolvedRegex);
        turnState.isAgentSpeaking = true;
        console.log(`⚡  Immediate ack: "${ack}"`);
        await speakSentence(ack, abort.signal, {
          cacheable: true,
          role: "ack",
          onPlaybackStart: () => recordMetric("ack_playback_start", {
            turn_id: metricsTurnId,
            ack_text: ack,
            ack_source_char_count: ackDecisionText.length,
          }),
        });
        if (!abort.signal.aborted) {
          appendAssistantLog(ack.replace(/^\([^)]*\)\s*/, ""));
          // Insert silence after ack (same as greeting→purpose transition)
          // so the first LLM sentence doesn't collide with the ack playback.
          const ackSilence = generateSilence(SENTENCE_PAUSE_MS, config.tts.sampleRate);
          deliverAudio(ackSilence, null, { floorExempt: true });
          // Count ack as a spoken segment so the first LLM split-point sentence
          // also gets a pause via the spokenSentenceCount > 0 check.
          spokenSentenceCount = 1;
          // Release isAgentSpeaking so progress pings can fire while the LLM
          // is still thinking. inputCooldownUntil absorbs any echo from the
          // ack playback so STT noise doesn't trigger barge-in/re-entry.
          clearAgentSpeaking();
          turnState.inputCooldownUntil = Date.now() + (config.echoCooldownMs || 300);
        }
      }

      if (ENABLE_PROGRESS_GUARD && PROGRESS_PING_INTERVAL_MS > 0 && PROGRESS_PING_MAX > 0) {
        progressTimer = setInterval(() => {
          maybeProgressPing().catch(() => {});
        }, PROGRESS_PING_INTERVAL_MS);
        progressTimer.unref?.();
      }

      // ── LLM streaming ──
      let fullResponse = "";
      let sentenceBuffer = "";
      let chatHoldback = "";

      console.log(`🤔  ${requestAgentId || "agent"} thinking…`);

      // OpenClaw Gateway manages conversation history. Standalone providers
      // receive only complete user/assistant pairs from this session; aborted
      // and failed turns are deliberately discarded.
      const historyMaxTurns = Math.max(0, Math.floor(Number(config?.llm?.historyMaxTurns ?? 12) || 0));
      const previousTurns = isOpenclawProvider
        ? []
        : historyMaxTurns > 0
          ? (clientHistory.get(agentState.sessionUser) || []).slice(-historyMaxTurns)
          : [];
      const llmMessages = [
        ...(!isOpenclawProvider && config.llm.systemPrompt
          ? [{ role: "system", content: config.llm.systemPrompt }]
          : []),
        ...previousTurns.flatMap((turn) => [
          { role: "user", content: turn.user },
          { role: "assistant", content: turn.assistant },
        ]),
        { role: "user", content: userText },
      ];

      // ★ Diagnostic: dump what we're actually sending to Gateway
      console.log(`📤  [diag] Gateway payload — agent=${requestAgentId} user=${agentState.sessionUser}`);
      console.log(`📤  [diag] user.content (${userText.length} chars): "${userText.slice(0, 200)}${userText.length > 200 ? "…" : ""}"`);
      console.log(`📤  [diag] messages count=${llmMessages.length}, model=${agentState.model}`);

      startFirstTokenDelegateTimer();
      startLlmTimeoutTimer();

      const emitChatMessage = (text, source = "chat tag") => {
        const message = String(text || "").trim();
        if (!message) return;
        if (typeof onChatMessage !== "function") {
          console.log(`💬  chatタグを送信できないため破棄 (${source}): "${previewForLog(message)}"`);
          return;
        }
        try {
          Promise.resolve(onChatMessage(message)).catch((err) => {
            console.error(`❌  chatタグ送信コールバック失敗 (${source}):`, scrubErrorMessage(err, gatewayToken));
          });
        } catch (err) {
          console.error(`❌  chatタグ送信コールバック失敗 (${source}):`, scrubErrorMessage(err, gatewayToken));
        }
      };

      const emitChatMessages = (chats, source = "chat tag") => {
        for (const text of chats) emitChatMessage(text, source);
      };

      llmStreamOpen = true;
      try {
        llmRequestStartedAt = Date.now();
        for await (const chunk of llmProvider.streamChat(
          llmMessages,
          {
            openclawUrl: config.llm.gateway?.url,
            openclawToken: config.llm.gateway?.token,
            openclawSystemAddendum: agentState.openclawSystemAddendum,
            sessionUser: agentState.sessionUser,
            model: agentState.model,
            temperature: config.llm.temperature,
            maxTokens: config.llm.maxTokens,
            ...(!isOpenclawProvider ? {
              baseUrl: config.llm.openaiCompatible?.baseUrl,
              apiKey: config.llm.openaiCompatible?.apiKey,
              emptyResponseRetry: config.llm.openaiCompatible?.emptyResponseRetry,
              trustedAgentTools: config.llm.openaiCompatible?.trustedAgentTools,
              sessionHeader: config.llm.openaiCompatible?.sessionHeader,
              streamingEquivalentEnabled: config.llm.openaiCompatible?.streamingEquivalentEnabled,
            } : {}),
            onResponseStart: (payload) => {
              const statusCode = payload && typeof payload === "object" ? payload.statusCode : undefined;
              if (!(llmResponseAt > 0)) llmResponseAt = Date.now();
              if (llmResponseStatus === null) llmResponseStatus = normalizeLlmResponseStatus(statusCode);
            },
            onFirstEvent: () => {
              if (!(llmFirstEventAt > 0)) llmFirstEventAt = Date.now();
            },
            signal: abort.signal,
          }
        )) {
          if (abort.signal.aborted) break;

          if (!firstChunkSeen) {
            firstChunkSeen = true;
            readiness.reportRuntimeSuccess("llm");
            stopFirstResponseTimers();
            console.log(`📥  [diag] firstChunk transition: false→true, chunk="${chunk.slice(0, 40)}"`);
            recordParentFirstTokenSuccess();
            recordMetric("first_token", {
              turn_id: metricsTurnId,
              chunk_char_count: String(chunk || "").length,
            });
          }

          fullResponse += chunk;
          sentenceBuffer += chatHoldback + chunk;
          chatHoldback = "";
          const extractedChat = extractChatTags(sentenceBuffer);
          sentenceBuffer = extractedChat.speech;
          chatHoldback = extractedChat.holdback;
          emitChatMessages(extractedChat.chats);

          // #9 First chunk fast path: speak early even before punctuation.
          // Skip when ack was already spoken (spokenSentenceCount > 0) — ack provides
          // sufficient responsiveness, so we wait for proper punctuation chunking instead.
          if (!mainResponseStarted && spokenSentenceCount === 0 && sentenceBuffer.trim().length >= FIRST_CHUNK_MIN_CHARS && !SENTENCE_END_RE.test(sentenceBuffer) && !findSplitPoint(sentenceBuffer)) {
            mainResponseStarted = true;
            stopProgressTimer();
            turnState.isAgentSpeaking = true;
            const firstChunk = sentenceBuffer.trim();
            sentenceBuffer = "";
            console.log(`🗣️  ${requestAgentId || "agent"} speaking (first chunk): "${firstChunk}"`);
            await speakSentence(firstChunk, abort.signal, {
              faceReply: true,
              onPlaybackStart: () => recordTtsPlaybackStartOnce(firstChunk, "first_chunk"),
            });
            if (abort.signal.aborted) break;
            spokenSentenceCount += 1;
            continue;
          }

          // Check for split point (two-tier: sentence boundary or clause boundary)
          const split = findSplitPoint(sentenceBuffer);
          if (split) {
            const sentence = sentenceBuffer.slice(0, split.splitAt).trim();
            sentenceBuffer = sentenceBuffer.slice(split.splitAt);

            if (sentence.length >= MIN_SENTENCE_LEN) {
              if (!mainResponseStarted) {
                mainResponseStarted = true;
                stopProgressTimer();
                turnState.isAgentSpeaking = true;
              }

              // Insert pause between segments (sentence=long, clause=short)
              if (spokenSentenceCount > 0 && split.pauseMs > 0) {
                const silence = generateSilence(split.pauseMs, config.tts.sampleRate);
                deliverAudio(silence, null, { floorExempt: true });
              }

              const splitLabel = split.type === "clause" ? "clause" : "sentence";
              if (spokenSentenceCount === 0) {
                console.log(`🗣️  ${requestAgentId || "agent"} speaking [${splitLabel}]: "${sentence}"`);
              } else {
                console.log(`🗣️  ${requestAgentId || "agent"} continue [${splitLabel}]: "${sentence}"`);
              }

              await speakSentence(sentence, abort.signal, {
                faceReply: true,
                onPlaybackStart: () => recordTtsPlaybackStartOnce(sentence, splitLabel),
              });
              if (abort.signal.aborted) break;
              spokenSentenceCount += 1;
            }
          }
        }
      } finally {
        llmStreamOpen = false;
      }

      stopFirstResponseTimers();

      if (abort.signal.aborted) {
        await maybeSpeakLlmTimeoutFallback();
        console.log("⚡  Response aborted");
        return;
      }

      // ★ Diagnostic: dump final LLM response
      console.log(`📥  [diag] LLM response (${fullResponse.length} chars, ${firstChunkSeen ? "chunks received" : "NO chunks"}): "${fullResponse.slice(0, 200)}${fullResponse.length > 200 ? "…" : ""}"`);

      // ★ NO_REPLY guard: if entire LLM response is a silent reply, skip TTS
      if (shouldSuppressReply(fullResponse)) {
        if (fullResponse.trim()) {
          markSentToLlm(contextEntries, currentEntry);
        }
        console.log(`🔇  silent_reply_detected (pipeline): "${fullResponse.trim()}" — skipping TTS`);
        console.log(`🔇  [diag] NO_REPLY context dump:`);
        console.log(`🔇  [diag]   STT input: "${lastUserTranscript.slice(0, 200)}"`);
        console.log(`🔇  [diag]   Sent to LLM: "${userText.slice(0, 200)}"`);
        console.log(`🔇  [diag]   Agent: ${requestAgentId}, Session: ${agentState.sessionUser}`);
        console.log(`🔇  [diag]   firstChunk: ${firstChunkSeen}`);
        // Don't log as assistant response, don't add to history
        return;
      }

      // Flush remaining text
      if (chatHoldback) {
        const unterminatedPrefix = "[[[chat:";
        const markerIndex = chatHoldback.toLowerCase().indexOf(unterminatedPrefix);
        if (markerIndex === -1) {
          console.warn(`💬  chatタグ未満の保留断片を破棄しました: "${previewForLog(chatHoldback)}"`);
        } else {
          const content = chatHoldback.slice(markerIndex + unterminatedPrefix.length).trim();
          console.warn(`⚠️  未終了のchatタグを音声から除外しました: "${previewForLog(chatHoldback)}"`);
          if (content) emitChatMessage(content, "unterminated chat tag");
        }
        chatHoldback = "";
      }

      if (sentenceBuffer.trim() && sentenceBuffer.trim().length >= 3) {
        if (!mainResponseStarted) {
          mainResponseStarted = true;
          stopProgressTimer();
        }
        if (!turnState.isAgentSpeaking) {
          turnState.isAgentSpeaking = true;
        }
        console.log(`🗣️  ${requestAgentId || "agent"} speaking (flush): "${sentenceBuffer.trim()}"`);
        await speakSentence(sentenceBuffer.trim(), abort.signal, {
          faceReply: true,
          onPlaybackStart: () => recordTtsPlaybackStartOnce(sentenceBuffer.trim(), "flush"),
        });
      }

      // Log assistant response
      if (fullResponse.trim()) {
        console.log(`💬  [assistant] ${fullResponse.trim()}`);
        appendConversationEntry("assistant", fullResponse.trim(), requestAgentId || null);
        if (!abort.signal.aborted && !isOpenclawProvider && historyMaxTurns > 0) {
          const turns = clientHistory.get(agentState.sessionUser) || [];
          turns.push({ user: userText, assistant: fullResponse.trim() });
          clientHistory.set(agentState.sessionUser, turns.slice(-historyMaxTurns));
        }
        markSentToLlm(contextEntries, currentEntry);
      }
    } catch (err) {
      if (abort.signal.aborted) {
        await maybeSpeakLlmTimeoutFallback();
        return;
      }
      const runtimeError = withLlmResponseStatus(err, isOpenclawProvider);
      const llmStatus = readiness.runtimeStatus(runtimeError);
      if ([401, 402, 404].includes(llmStatus)) {
        readiness.reportRuntimeFailure("llm", readiness.classifyRuntimeFailure(runtimeError, {
          notEnabled404: isOpenclawProvider,
        }));
      }
      console.error(
        "❌  Pipeline error:",
        err && err["message"]
          ? scrubErrorMessage(err, gatewayToken)
          : err?.code || scrubLogMessage(JSON.stringify(err), gatewayToken),
      );

      // Speak error message
      try {
        turnState.isAgentSpeaking = true;
        await speakSentence(resolvedSpeech.errorVoice, abort.signal);
      } catch {
        // give up
      }
    } finally {
      stopProgressTimer();
      stopFirstResponseTimers();
      clearAgentSpeaking();
      turnState.inputCooldownUntil = Date.now() + (config.echoCooldownMs || 300);
      isProcessing = false;
      currentAbort = null;
      recordMetric("turn_end", {
        turn_id: metricsTurnId,
        first_token_seen: firstChunkSeen,
        llm_timeout_fallback_played: llmTimeoutFallbackPlayed,
        handoff_attempted: handoffAttempted,
      });
      if (metricsTurnId) ttsPlaybackStartRecordedTurnIds.delete(metricsTurnId);
      await finishFloorSpeech(abort.signal.aborted ? "aborted" : "completed");
      await reopenGateAndRescan("process_finally");
    }
  }

  // ── TTS: synthesize one sentence ────────────────────────────────
  // Public entry: queues every speakSentence call so independent utterances
  // (ack, progress ping, LLM chunks, timeout fallback, greeting…) never
  // overlap into onAudio. A short silence (TTS_GAP_MS) is inserted between
  // utterances for natural breath; the first speak gets a TTS_LEAD_MS pad.
  async function withTtsLock(fn, floorFence = null, controller = null) {
    const snapshotNow = Date.now();
    const speakChain = {
      rearmEnvelopeEpoch: shouldRearmEnvelopeEpoch(snapshotNow),
      snapshotEpoch: outputEpoch,
      delivered: false,
      floorFence,
      controller,
    };
    const prev = ttsLock;
    let release;
    ttsLock = new Promise((r) => { release = r; });
    try {
      await prev.catch(() => {});
      return await fn(speakChain);
    } finally {
      release();
    }
  }

  async function speakSentence(text, signal, opts = {}) {
    // `manual` is the operator/gateway-injected speech escape hatch required
    // to remain audible while automatic floor-controlled speech is muted.
    if (suppressForFloorMute(opts.role || "speech", opts)) return;
    agentTurnGeneration += 1;
    const face = faceMode && session.localAvatarSession ? { id: ++faceSequence, emotion: null, intensity: 0, revision: 0 } : null;
    if (face && getEffectiveValue("emotion_judge") !== "off") {
      const mode = getEffectiveValue("emotion_judge");
      const emotionModule = session.localAvatarSession?.emotionModule;
      const initial = emotionModule?.fromTags(text);
      if (initial) { face.emotion = initial.emotion; face.intensity = initial.intensity; face.revision = 1; }
      const judgeOptions = { mode, role: opts.faceReply ? "reply" : opts.role, signal };
      const judgement = emotionModule ? emotionModule.judgeEmotion(text, judgeOptions)
        : import("./emotion/index.js").then((loaded) => {
          if (session.localAvatarSession) session.localAvatarSession.emotionModule = loaded;
          return loaded.judgeEmotion(text, judgeOptions);
        });
      judgement.then((value) => {
          if (activeFace > face.id || (face.outputEpoch !== undefined && face.outputEpoch !== outputEpoch) || signal?.aborted || stopped) return;
          if (face.emotion === (value?.emotion || null) && face.intensity === (value?.intensity || 0)) return;
          face.emotion = value?.emotion || null;
          face.intensity = value?.intensity || 0;
          face.revision += 1;
          emitObserverEvent("face_emotion", { utteranceId: face.id, outputEpoch: face.outputEpoch,
            emotion: face.emotion, intensity: face.intensity, emotionRevision: face.revision });
        }).catch(() => {});
    }
    const deliveryOptions = opts.manual === true
      ? { floorExempt: true, manual: true }
      : {};
    if (face) deliveryOptions.face = face;
    if (!floorEnabled) {
      return withTtsLock(async (speakChain) => {
        if (signal?.aborted) return;
        if (!ttsHasSpoken) {
          if (TTS_LEAD_MS > 0) {
            const lead = generateSilence(TTS_LEAD_MS, config.tts.sampleRate);
            deliverAudio(lead, speakChain, { floorExempt: true, manual: opts.manual === true });
          }
        } else if (TTS_GAP_MS > 0) {
          const gap = generateSilence(TTS_GAP_MS, config.tts.sampleRate);
          deliverAudio(gap, speakChain, { floorExempt: true, manual: opts.manual === true });
        }
        ttsHasSpoken = true;
        await _speakSentenceRaw(text, signal, opts, speakChain, deliveryOptions);
      }).finally(() => finishFaceUtterance(face));
    }
    const ownedController = signal ? null : new AbortController();
    const controller = ownedController || currentAbort;
    const effectiveSignal = signal || ownedController.signal;
    const floorFence = opts.manual === true
      ? null
      : await acquireFloorPermission(opts.role || "speech", effectiveSignal);
    if (controller) floorSpeechControllers.add(controller);
    try {
      return await withTtsLock(async (speakChain) => {
      if (effectiveSignal?.aborted) return;
      if (!ttsHasSpoken) {
        if (TTS_LEAD_MS > 0) {
          const lead = generateSilence(TTS_LEAD_MS, config.tts.sampleRate);
          deliverAudio(lead, speakChain, { floorExempt: true, manual: opts.manual === true });
        }
      } else if (TTS_GAP_MS > 0) {
        const gap = generateSilence(TTS_GAP_MS, config.tts.sampleRate);
        deliverAudio(gap, speakChain, { floorExempt: true, manual: opts.manual === true });
      }
      ttsHasSpoken = true;
      await _speakSentenceRaw(text, effectiveSignal, opts, speakChain, deliveryOptions);
      }, floorFence, controller);
    } finally {
      if (controller) floorSpeechControllers.delete(controller);
      finishFaceUtterance(face);
    }
  }

  function finishFaceUtterance(face) {
    if (!face) return;
    emitObserverEvent("face_end", { utteranceId: face.id, outputEpoch: face.outputEpoch });
  }

  async function _speakSentenceRaw(text, signal, opts = {}, speakChain = null, deliveryOptions = {}) {
    const cleaned = stripEmojis(text);
    if (!cleaned.trim() && String(text || "").trim()) {
      console.log("🧹 emoji-only utterance skipped");
      return;
    }
    if (cleaned !== text) {
      console.log(`🧹 stripped emojis from utterance (${text.length - cleaned.length} chars removed)`);
    }

    try {
      const synthesizeFn = opts.cacheable === true && usePipelineTtsCache ? ttsCache.synthesize : synthesize;
      let playbackStarted = false;
      await synthesizeFn(cleaned, {
        apiKey: fishKey,
        role: opts.role,
        referenceId: agentState.voiceId || config.tts.referenceId || null,
        sampleRate: config.tts.sampleRate,
        latency: config.tts.latency,
        speed: config.tts.speed,
        signal,
        onAudio: (chunk) => {
          if (signal?.aborted) return;
          const delivered = deliverAudio(chunk, speakChain, deliveryOptions);
          if (delivered !== false && !playbackStarted) {
            playbackStarted = true;
            try {
              opts.onPlaybackStart?.();
            } catch { /* metrics callbacks must not affect audio */ }
          }
        },
      });
    } catch (err) {
      if (signal?.aborted) return;
      console.error("❌  TTS error:", scrubErrorMessage(err, gatewayToken));
    }
  }

  function resolveGreetingText() {
    return agentProfile.greeting || config.greeting;
  }

  function startTtsCachePrewarm() {
    if (!usePipelineTtsCache) return;
    if (!isTtsCacheEnabled() || !getEffectiveValue("tts_cache_prewarm")) return;
    const phrases = [
      ...new Set(
        collectFixedTtsPhrases(config, resolveGreetingText())
          .map((text) => stripEmojis(text))
          .filter((text) => text.trim())
      ),
    ];
    if (phrases.length === 0) return;

    const baseOptions = {
      apiKey: fishKey,
      referenceId: agentState.voiceId || config.tts.referenceId || null,
      sampleRate: config.tts.sampleRate,
      latency: config.tts.latency,
      speed: config.tts.speed,
      signal: prewarmAbort.signal,
    };

    ttsCache.prewarm(phrases.map((text) => ({ text })), baseOptions).catch((err) => {
      console.warn("⚠️  TTS cache prewarm failed:", scrubErrorMessage(err, gatewayToken));
    });
  }

  // ── Greeting ────────────────────────────────────────────────────
  async function sendGreeting() {
    if (stopped) return;
    if (suppressGreeting) return;
    if (suppressForFloorMute("greeting")) return;

    let greeting = resolveGreetingText();
    if (!greeting) return;

    // If purposeStatement exists, append it to greeting for seamless delivery
    const purposeStatement = config.purposeStatement;
    let fullGreeting = greeting;
    if (purposeStatement) {
      // Remove trailing punctuation from greeting, then append purpose
      const trimmedGreeting = greeting.replace(/[。.!！\s]+$/u, "");
      fullGreeting = `${trimmedGreeting}。${purposeStatement}`;
      console.log(`📋  Greeting + purpose combined: "${fullGreeting}"`);
    }

    if (!floorEnabled) {
      console.log(`💬  [assistant] ${fullGreeting}`);
      appendConversationEntry("assistant", fullGreeting, agentId || null);
    }

    // Use AbortController so barge-in can interrupt greeting/purpose
    if (currentAbort && !currentAbort.signal?.aborted) {
      abortPlayback(currentAbort, "greeting_preempt");
    }
    const greetAbort = new AbortController();
    currentAbort = greetAbort;
    isProcessing = true;
    turnState.isAgentSpeaking = true;
    agentTurnGeneration += 1;
    clearTurnHold("greeting");
    let greetingStarted = false;
    try {
      await speakSentence(greeting, greetAbort.signal, {
        cacheable: true,
        role: "greeting",
        onPlaybackStart: () => { greetingStarted = true; },
      });
      if (purposeStatement && !greetAbort.signal.aborted) {
        // Small pause between greeting and purpose
        const silence = generateSilence(SENTENCE_PAUSE_MS || 500, config.tts.sampleRate);
        deliverAudio(silence, null, { floorExempt: true });
        // purposeStatement is free text per meeting — caching it would grow
        // assets/tts-cache/ unboundedly for a phrase spoken once (#67 scope).
        await speakSentence(purposeStatement, greetAbort.signal, {
          onPlaybackStart: () => { greetingStarted = true; },
        });
      }
    } catch (err) {
      if (!greetAbort.signal.aborted && err.code !== "not_assigned") {
        console.error("❌  Greeting TTS error:", scrubErrorMessage(err, gatewayToken));
      } else if (err.code === "not_assigned") {
        console.debug("🔇  Greeting swallowed: not_assigned");
      }
    }
    if (floorEnabled && greetingStarted) {
      console.log(`💬  [assistant] ${fullGreeting}`);
      appendConversationEntry("assistant", fullGreeting, agentId || null);
    }
    await finishFloorSpeech(greetAbort.signal.aborted ? "greeting_aborted" : "greeting_completed");
    clearAgentSpeaking();
    isProcessing = false;
    if (currentAbort === greetAbort) currentAbort = null;
    turnState.inputCooldownUntil = Date.now() + (config.echoCooldownMs || 300);
  }

  // Send greeting (+ purpose statement if available) after a short delay
  greetingTimer = setTimeout(() => {
    greetingTimer = null;
    if (stopped) return;
    sendGreeting().finally(() => {
      if (stopped) return;
      startTtsCachePrewarm();
    });
  }, 2000);
  greetingTimer.unref?.();

  // ── Public API ──────────────────────────────────────────────────
  const api = {
    sendAudio(buffer, meta) {
      if (meta === undefined) {
        setMixedSpeaker(null);
        stt.send(buffer);
        return;
      }
      if (!isAcceptedAudioMeta(meta)) return;
      if (!perSpeakerAudioEnabled) {
        setMixedSpeaker(null);
        stt.send(buffer);
        return;
      }
      routeAttributedAudio(buffer, meta.speaker);
    },
    releaseSpeaker(speakerId) {
      if (!perSpeakerAudioEnabled) return false;
      try {
        const slot = speakerSlots.get(String(speakerId));
        const current = currentSlotFor(slot);
        if (!current) return false;
        closeSpeakerSlot(current);
        return true;
      } catch {
        return false;
      }
    },
    close() {
      stopped = true;
      clearTurnHold(null);
      for (const controller of turnJudgeControllers) controller.abort();
      if (faceMode) { clearTimeout(faceListenTimer); faceCueGeneration += 1; }
      floorClient?.close("pipeline_close");
      if (currentAbort) {
        abortPlayback(currentAbort, "pipeline_close");
        currentAbort = null;
      }
      reportQueue.length = 0;
      pendingHandoffQueue.length = 0;
      clearReportDrainSleep();
      if (pendingHandoffDrainTimer) {
        clearTimeout(pendingHandoffDrainTimer);
        pendingHandoffDrainTimer = null;
      }
      if (greetingTimer) {
        clearTimeout(greetingTimer);
        greetingTimer = null;
      }
      for (const timer of compactTimers) clearTimeout(timer);
      compactTimers.clear();
      relayedDelegateRunIds.clear();
      reportQueueDraining = false;
      syncGatewayDelegationState();
      prewarmAbort.abort();
      clearMixedWindowFlushTimer();
      mixedWindowFrames.clear();
      for (const slot of [...speakerSlots.values()]) closeSpeakerSlot(slot);
      floorClient?.off?.("members", refreshSttContextTerms);
      stt.close();
    },
    handleGatewaySubagentSpawn,
    handleGatewaySubagentCompletion,
    handleGatewaySessionReply,
    handleGatewayAnnounceInjected,
    getDelegationResults() {
      return [...reportResults];
    },
    floorStatus() {
      if (!floorClient) return null;
      return {
        mode: config?.hub?.mode || "shared",
        state: floorClient.state,
        muted: floorClient.isMuted?.() === true,
        reason: floorClient.terminalReason?.() || floorReason,
        roomOccupied: floorClient.terminal?.roomOccupied ?? null,
        continueWithoutArbitration: { available: floorClient.isMuted?.() === true },
      };
    },
    continueWithoutArbitration() {
      if (!floorClient) return null;
      floorClient.continueWithoutArbitration?.();
      setFloorFallbackActive(true);
      mutedLogPosted = false;
      return api.floorStatus();
    },
    /**
     * Explicit operator/gateway-initiated speech. Passes the muted-degraded gate
     * (contract 04 §4 carve-out) without changing mute state; every other
     * (automatic) speech path stays suppressed while muted. No production entry
     * calls this yet — see #216 (option C) — transports/MCP may wire it later.
     * Returns true when accepted and dispatched to the speech path; false when
     * rejected (empty/whitespace text, pipeline closed, or signal already aborted).
     * Callers that need audibility should observe the audio sink / `signal`.
     */
    async speakManual(text, signal = null) {
      if (signal?.aborted) return false;
      const body = String(text ?? "").trim();
      if (!body || stopped) return false;
      await speakSentence(body, signal, { manual: true, cacheable: false });
      return true;
    },
    getSessionUsers() {
      return {
        parent: agentState.sessionUser,
        delegate: `${agentState.sessionUser}-delegate`,
      };
    },
    /** EventEmitter for exit_requested, playback_cancelled, and other pipeline events. */
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
  };
  if (options._testExposeInternals) {
    api._test = {
      resolveSttKeyterms,
      handleUtteranceEnd,
      processUserInput,
      sendGreeting,
      speakSentence,
      deliverAudio,
      clearAgentSpeaking,
      getEnvelopeRearmState: () => ({
        outputEpoch,
        firstSampleIndex,
        lastAudioSendAt,
        projectedEnd,
        lastTurnEndAt: turnState.lastTurnEndAt,
        llmStreamOpen,
      }),
      abortCurrent: () => abortPlayback(currentAbort, "external_abort"),
      abortPlayback,
      getCurrentAbortController: () => currentAbort,
      handleGatewaySubagentSpawn,
      handleGatewaySubagentCompletion,
      handleGatewaySessionReply,
      handleGatewayAnnounceInjected,
      getGateState: () => gateState,
      getTurnJudgeState: () => ({
        hold: turnHold ? {
          text: turnHold.text,
          speakerId: turnHold.speakerId,
          continuationArrived: turnHold.continuationArrived,
          extended: turnHold.extended,
          deadline: turnHold.deadline,
          cap: turnHold.cap,
        } : null,
        agentTurnGeneration,
        decisionGeneration,
        turnJudgeLoaded: turnJudgeModule !== null,
      }),
      getPendingQueueLength: () => pendingQueue.length,
      getFloorState: () => floorClient ? {
        state: floorClient.state,
        memberId: floorClient.memberId,
        connectionEpoch: floorClient.connectionEpoch,
        members: floorClient.members.slice(),
        fence: floorClient.fence(),
      } : { state: FLOOR_STATES.DISABLED },
      getFloorSpeechLifecycle: () => ({
        fallbackActive: floorFallbackActive,
        pcmMs: floorPcmMs,
        speechStarted: floorSpeechStarted,
      }),
      acquireFloorPermission,
      finishFloorSpeech,
      handleWakeCancelAbort,
      reopenGateAndRescan,
      getReportQueueLength: () => reportQueue.length,
      getReportQueueLines: () => reportQueue.map((item) => item.line),
      getPendingHandoffQueueLength: () => pendingHandoffQueue.length,
      getHandoffInflightCount: () => {
        pruneHandoffInflight();
        return activeHandoffInflightCount();
      },
      getSttMuxState: () => ({
        enabled: perSpeakerAudioEnabled,
        slots: [...speakerSlots.keys()],
        mixedWindowHighestIndex,
        mixedWindowNextFlushIndex,
        mixedWindowPendingCount: mixedWindowFrames.size,
      }),
      getGatewayDelegationState: () => ({ ...(session.gatewayDelegationState || {}) }),
      getDelegationResults: () => [...reportResults],
      canDispatchHandoff,
      markHandoffDispatched,
      drainPendingHandoffs,
      enqueuePendingHandoff,
      enqueueReportVoiceLine,
      buildCompletionChatMessage,
      buildCompletionVoiceLine,
      compactParentSession,
      scheduleParentCompact,
      getCircuitBreakerState: () => ({
        open: circuitBreakerOpen,
        consecutiveTimeouts: consecutiveTimerATimeouts,
      }),
    };
  }
  return api;
}

module.exports = {
  createPipeline,
  _test: {
    scrubErrorMessage,
    shouldSendImmediateAck,
    selectMeetingContextEntries,
    isWakeCancelText,
    buildMeetingContextBlock,
    buildMeetingContextPrompt,
    buildMeetingContextPromptWithEntries,
    generateSilence,
    collectFixedTtsPhrases,
    getShortUtteranceSkipReason,
  },
};
