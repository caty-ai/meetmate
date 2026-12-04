// tts-fish.js — provider-dispatching TTS facade (legacy import path)
// The Fish Audio implementation remains inline so existing callers keep the
// same synthesize(text, options) streaming PCM contract and request shape.
//
// Safety guards:
//   - MAX_AUDIO_DURATION_MS: hard cap on total audio output per synthesize() call
//     Prevents Fish Audio hallucination loops (e.g. repeating "ケイケイ" indefinitely)
//   - STALL_TIMEOUT_MS: kills request if no data received for this long
//   - Both are in addition to the HTTP-level 30s connect timeout

const https = require("https");
const { stripCanonicalEmotionTags } = require("./messages");
const { getEffectiveValue } = require("./settings/resolver");

const PIPELINE_TTS_PROVIDERS = new Set(["fish-audio", "elevenlabs", "openai-compatible"]);

// Max audio duration per sentence: 15 seconds at any sample rate
// (a single sentence should never produce more than this)
const MAX_AUDIO_DURATION_MS = 15_000;

// If no new data arrives for 5 seconds, consider the stream stalled
const STALL_TIMEOUT_MS = 5_000;

// Retry: 429 / 5xx pre-audio failures only. Once a 200 stream starts emitting
// audio, _synthesizeOnce never throws with a statusCode tag, so partial audio
// is never duplicated by retries. Honors Retry-After (numeric seconds), but
// caps it so a bogus value doesn't stall live audio.
function _resolveRetryMax(raw) {
  // Guards against NaN / negative / non-integer env input. A NaN here would
  // make `attempt >= RETRY_MAX` always false → unbounded retry loop.
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 2;
  return Math.floor(n);
}
const RETRY_MAX = process.env.FISH_AUDIO_RETRY_MAX != null
  ? _resolveRetryMax(process.env.FISH_AUDIO_RETRY_MAX)
  : 2;
const readiness = require("./settings/readiness");
const RETRY_BASE_MS = 100;
const RETRY_AFTER_MAX_MS = 1500;

function parseRetryAfter(raw) {
  if (typeof raw !== "string") return null;
  const seconds = Number(raw.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  return null;
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Fish Audio retry sleep aborted"));
      return;
    }
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    function onAbort() {
      cleanup();
      reject(new Error("Fish Audio retry sleep aborted"));
    }
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function durationCapError(options, details) {
  if (typeof options.onDurationCapExceeded !== "function") return null;
  try {
    return options.onDurationCapExceeded(details) || new Error("Fish Audio TTS duration limit exceeded");
  } catch (error) {
    return error;
  }
}

/**
 * Synthesize text to PCM audio via Fish Audio REST API.
 * Returns audio chunks via callback (streaming). Retries on 429 / 5xx
 * with exponential backoff (RETRY_MAX attempts, 100ms then 400ms). Retries
 * only fire before any audio bytes have been emitted to onAudio.
 *
 * @param {string} text - Text to synthesize
 * @param {object} options
 * @param {string} options.apiKey - Fish Audio API key
 * @param {string} [options.referenceId] - Voice model ID (null = default voice)
 * @param {number} [options.sampleRate=24000] - Output sample rate
 * @param {string} [options.latency="balanced"] - "normal" | "balanced"
 * @param {AbortSignal} [options.signal] - AbortSignal for cancellation
 * @param {function} options.onAudio - Callback for audio chunks: (buffer: Buffer) => void
 * @returns {Promise<void>} Resolves when synthesis complete
 */
async function synthesizeFish(text, options = {}) {
  let attempt = 0;
  while (true) {
    try {
      await _synthesizeOnce(text, options);
      readiness.reportRuntimeSuccess("fish-audio");
      return;
    } catch (err) {
      if (err.statusCode === 401 || err.statusCode === 402) {
        readiness.reportRuntimeFailure("fish-audio", readiness.classifyRuntimeFailure(err));
      }
      if (options.signal?.aborted) throw err;
      const sc = err.statusCode;
      const retryable = sc === 429 || (sc >= 500 && sc <= 599);
      if (!retryable || attempt >= RETRY_MAX) throw err;
      attempt += 1;
      const exponential = RETRY_BASE_MS * Math.pow(4, attempt - 1); // 100, 400
      const delay = err.retryAfterMs != null
        ? Math.min(err.retryAfterMs, RETRY_AFTER_MAX_MS)
        : exponential;
      console.warn(`⚠️  Fish Audio retry ${attempt}/${RETRY_MAX} in ${delay}ms (status=${sc})`);
      await abortableSleep(delay, options.signal);
    }
  }
}

async function _synthesizeOnce(text, options = {}) {
  const apiKey = options.apiKey;
  if (!apiKey) throw new Error("FISH_AUDIO_API_KEY is required for TTS");
  const requestText = getEffectiveValue("agent_emotion_tags") === false
    ? stripCanonicalEmotionTags(text)
    : String(text || "").trim();
  if (!requestText) return;

  const sampleRate = options.sampleRate || 24_000;
  const latency = options.latency || "balanced";
  const onAudio = options.onAudio;
  if (!onAudio) throw new Error("onAudio callback is required");

  // Calculate max bytes based on duration limit
  // PCM int16: 2 bytes per sample, mono
  const maxBytes = Math.floor((sampleRate * MAX_AUDIO_DURATION_MS) / 1000) * 2;

  const requestBody = {
    text: requestText,
    format: "pcm",
    sample_rate: sampleRate,
    latency,
    temperature: 0.7,
    top_p: 0.7,
    chunk_length: 300,
    normalize: true,
  };

  if (options.referenceId) {
    requestBody.reference_id = options.referenceId;
  }

  // Speech-rate control: only forwarded when the caller explicitly sets a
  // valid finite number in [0.5, 2.0]. Older Fish models that don't recognize
  // the field will ignore unknown keys, so this stays safe to send.
  if (Number.isFinite(options.speed) && options.speed > 0) {
    const speed = Math.min(2.0, Math.max(0.5, options.speed));
    requestBody.speed = speed;
    requestBody.prosody = { speed };
  }

  const body = JSON.stringify(requestBody);

  return new Promise((resolve, reject) => {
    let totalBytesReceived = 0;
    let stallTimer = null;
    let resolved = false;

    function cleanup() {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    }

    function finish(err) {
      if (resolved) return;
      resolved = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    }

    function resetStallTimer(req) {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        console.warn(`⚠️  TTS stall detected: no data for ${STALL_TIMEOUT_MS}ms, aborting (received ${totalBytesReceived} bytes)`);
        req.destroy(new Error("TTS stream stalled"));
      }, STALL_TIMEOUT_MS);
    }

    const req = https.request(
      {
        hostname: "api.fish.audio",
        port: 443,
        path: "/v1/tts",
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          // FISH_AUDIO_MODEL env / tts.model (default "s3-pro") controls which
          // Fish Audio engine handles synthesis. "s3-pro" became the default
          // on 2026-12-03 after a listening comparison (measured first byte
          // ~245 ms vs ~320 ms for s2-pro). "s2.1-pro", "s2-pro" (the default
          // from 2026-05-04) and "s1" remain valid rollback values. env is kept
          // as an escape hatch only — change the registry default for permanent
          // moves so there is one source of truth.
          model: getEffectiveValue("fish_audio_model"),
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          let errBody = "";
          res.on("data", (c) => (errBody += c));
          res.on("end", () => {
            const error = new Error(`Fish Audio API error (${res.statusCode}): ${errBody.slice(0, 300)}`);
            error.statusCode = res.statusCode;
            const retryAfterMs = parseRetryAfter(res.headers["retry-after"]);
            if (retryAfterMs != null) error.retryAfterMs = retryAfterMs;
            finish(error);
          });
          return;
        }

        // PCM int16 alignment buffer: ensure we only emit even-byte chunks
        // Fish Audio can return odd-byte chunks which misalign 16-bit samples
        let leftover = null;

        // Start stall timer on first response
        resetStallTimer(req);

        res.on("data", (chunk) => {
          if (options.signal?.aborted || resolved) return;

          // Reset stall timer on each chunk
          resetStallTimer(req);

          let data = chunk;
          // Prepend leftover byte from previous chunk
          if (leftover) {
            data = Buffer.concat([leftover, chunk]);
            leftover = null;
          }

          // If odd length, hold the last byte for next chunk
          if (data.length % 2 !== 0) {
            leftover = data.subarray(data.length - 1);
            data = data.subarray(0, data.length - 1);
          }

          if (data.length > 0) {
            // Check duration cap BEFORE sending audio
            if (totalBytesReceived + data.length > maxBytes) {
              const capError = durationCapError(options, {
                maxBytes,
                maxDurationMs: MAX_AUDIO_DURATION_MS,
                totalBytesReceived,
                chunkBytes: data.length,
              });
              if (capError) {
                console.warn(
                  `⚠️  TTS duration cap hit: ${MAX_AUDIO_DURATION_MS}ms (${maxBytes} bytes) for text: "${requestText.slice(0, 60)}…" — rejecting`
                );
                res.destroy();
                finish(capError);
                return;
              }
              // Trim to max and stop
              const remaining = maxBytes - totalBytesReceived;
              if (remaining > 0) {
                // Ensure even alignment
                const trimmed = remaining - (remaining % 2);
                if (trimmed > 0) {
                  onAudio(data.subarray(0, trimmed));
                }
              }
              totalBytesReceived = maxBytes;
              console.warn(
                `⚠️  TTS duration cap hit: ${MAX_AUDIO_DURATION_MS}ms (${maxBytes} bytes) for text: "${requestText.slice(0, 60)}…" — truncating`
              );
              // Destroy request to stop receiving more data
              res.destroy();
              finish();
              return;
            }

            totalBytesReceived += data.length;
            onAudio(data);
          }
        });

        res.on("end", () => {
          // Flush any leftover byte (pad with zero)
          if (leftover && leftover.length > 0 && totalBytesReceived < maxBytes) {
            const padded = Buffer.alloc(2);
            leftover.copy(padded);
            onAudio(padded);
          }
          finish();
        });

        res.on("error", (err) => finish(err));
      }
    );

    req.on("error", (err) => finish(err));

    if (options.signal) {
      options.signal.addEventListener("abort", () => {
        cleanup();
        req.destroy(new Error("TTS request aborted"));
      });
    }

    req.setTimeout(30_000, () => {
      req.destroy(new Error("TTS request timeout"));
    });

    req.write(body);
    req.end();
  });
}

async function synthesize(text, options = {}) {
  const provider = getEffectiveValue("tts_provider") || "fish-audio";
  if (provider === "fish-audio") {
    return synthesizeFish(text, {
      ...options,
      apiKey: options.apiKey || getEffectiveValue("fish_audio_api_key"),
    });
  }
  if (provider === "elevenlabs") {
    return require("./tts-elevenlabs").synthesize(text, {
      ...options,
      apiKey: getEffectiveValue("elevenlabs_api_key"),
      voiceId: options.referenceId || options.voiceId || getEffectiveValue("elevenlabs_voice_id"),
      modelId: getEffectiveValue("elevenlabs_model"),
    });
  }
  if (provider === "openai-compatible") {
    return require("./tts-openai-compat").synthesize(text, {
      ...options,
      apiKey: getEffectiveValue("openai_compatible_tts_api_key"),
      baseUrl: getEffectiveValue("openai_compatible_tts_base_url"),
      model: getEffectiveValue("openai_compatible_tts_model"),
      voice: options.referenceId || options.voice || options.voiceId || getEffectiveValue("openai_compatible_tts_voice"),
      sourceSampleRate: options.sourceSampleRate ?? getEffectiveValue("openai_compatible_tts_source_sample_rate"),
    });
  }
  throw new Error(`Unsupported TTS provider: ${provider}`);
}

module.exports = { PIPELINE_TTS_PROVIDERS, synthesize, _test: { synthesizeFish } };
