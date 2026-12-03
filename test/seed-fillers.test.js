const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { cacheKey } = require("../src/tts-cache");
const { computeCacheKey, dedupByKey, loadManifest, resolveTtsParams } = require("../scripts/seed-tts-cache-from-fillers");

const manifestPath = path.join(__dirname, "..", "assets", "fillers", "manifest.json");

function readManifest() {
  return loadManifest(fs.readFileSync(manifestPath, "utf8"));
}

// Runs fn against an empty temporary home with the launch-env aliases the Fish
// cache identity reads (TTS_PROVIDER, FISH_AUDIO_MODEL) unset, so a developer's
// own environment, config.json or .env cannot change provider or model.
function withUnsetFishModel(fn) {
  const bootstrap = require("../src/settings/bootstrap");
  const resolver = require("../src/settings/resolver");
  const saved = {
    AI_MEET_HOME: process.env.AI_MEET_HOME,
    TTS_PROVIDER: process.env.TTS_PROVIDER,
    FISH_AUDIO_MODEL: process.env.FISH_AUDIO_MODEL,
  };
  const home = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "meetmate-seed-home-"));
  const reset = () => { bootstrap.resetStartupForTest(); resolver.resetRuntimeForTest(); };
  process.env.AI_MEET_HOME = home;
  delete process.env.TTS_PROVIDER;
  delete process.env.FISH_AUDIO_MODEL;
  reset();
  try {
    return fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    reset();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("seed script resolves the model with the runtime precedence plus --model on top", () => {
  const { resolveSetting } = require("../src/settings/resolver");
  const cli = { voiceId: "test-voice" };
  const startup = (preDotenvEnv = {}, dotenvSeeds = {}) => ({ preDotenvEnv, dotenvSeeds });
  const model = (options) => resolveTtsParams({ cli, env: {}, configExists: true, ...options }).model;
  const configS2 = { tts: { model: "s2-pro" } };

  // Registry default.
  assert.equal(model({ startup: startup() }), "s3-pro");
  // config.json tts.model alone is honoured (config-only rollback).
  assert.equal(model({ config: configS2, startup: startup() }), "s2-pro");
  // config beats a .env seed; a .env seed beats the default.
  assert.equal(model({ config: configS2, startup: startup({}, { FISH_AUDIO_MODEL: "s1" }) }), "s2-pro");
  assert.equal(model({ startup: startup({}, { FISH_AUDIO_MODEL: "s1" }) }), "s1");
  // Launch env beats config.
  assert.equal(model({ config: configS2, startup: startup({ FISH_AUDIO_MODEL: "s1" }) }), "s1");
  // --model beats launch env and config.
  assert.equal(model({ cli: { ...cli, model: "s3-pro" }, config: configS2, startup: startup({ FISH_AUDIO_MODEL: "s1" }) }), "s3-pro");
  // Callers passing only `env` treat it as launch env.
  assert.equal(resolveTtsParams({ cli, env: { FISH_AUDIO_MODEL: "s2-pro" } }).model, "s2-pro");

  // Same answer as the runtime resolver for every non-CLI combination above.
  for (const [config, launch, seed] of [
    [null, {}, {}], [configS2, {}, {}], [configS2, {}, { FISH_AUDIO_MODEL: "s1" }],
    [null, {}, { FISH_AUDIO_MODEL: "s1" }], [configS2, { FISH_AUDIO_MODEL: "s1" }, {}],
  ]) {
    assert.equal(
      model({ config, startup: startup(launch, seed) }),
      resolveSetting("fish_audio_model", config, startup(launch, seed)).value,
    );
  }
});

test("seed CLI honours config tts.model over a .env seed and warns about the recording model", (t) => {
  const os = require("node:os");
  const { spawnSync } = require("node:child_process");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "meetmate-seed-model-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, "config.json"), `${JSON.stringify({ tts: { model: "s2-pro" } })}\n`);
  fs.writeFileSync(path.join(home, ".env"), "FISH_AUDIO_MODEL=s1\n");
  const env = { ...process.env, AI_MEET_HOME: home, TTS_CACHE_DIR: path.join(home, "cache") };
  delete env.FISH_AUDIO_MODEL;
  delete env.TTS_PROVIDER;
  const run =(extraEnv = {}, args = []) => spawnSync(process.execPath, [
    path.join(__dirname, "..", "scripts", "seed-tts-cache-from-fillers.js"), "--dry-run", "--voice-id", "test-voice", ...args,
  ], { cwd: home, env: { ...env, ...extraEnv }, encoding: "utf8" });

  const fromConfig = run();
  assert.equal(fromConfig.status, 0, fromConfig.stderr);
  assert.match(fromConfig.stdout, /model=s2-pro\n/);
  assert.match(fromConfig.stdout, /must have been synthesised with s2-pro/);
  const fromLaunchEnv = run({ FISH_AUDIO_MODEL: "s1" });
  assert.equal(fromLaunchEnv.status, 0, fromLaunchEnv.stderr);
  assert.match(fromLaunchEnv.stdout, /model=s1\n/);
  const fromCli = run({ FISH_AUDIO_MODEL: "s1" }, ["--model", "s3-pro"]);
  assert.equal(fromCli.status, 0, fromCli.stderr);
  assert.match(fromCli.stdout, /model=s3-pro\n/);
});

test("filler manifest parses and contains preset entries", () => {
  const manifest = readManifest();

  assert.ok(manifest.entries.length > 0);
  for (const entry of manifest.entries) {
    assert.equal(typeof entry.file, "string");
    assert.equal(typeof entry.text, "string");
    assert.ok(entry.file.length > 0);
    assert.ok(entry.text.length > 0);
    assert.match(entry.file, /^[\w.-]+\.mp3$/);
  }
});

test("every manifest entry maps to one dedup decision and cache entries match unique keys", () => {
  const manifest = readManifest();
  const params = { referenceId: "test-voice", sampleRate: 24_000, speed: 1.0, model: "s3-pro" };

  withUnsetFishModel(() => {
    const result = dedupByKey(manifest.entries, params);
    const keys = result.items.map((item) => item.key);

    assert.equal(result.items.length, manifest.entries.length);
    assert.equal(result.unique.length + result.duplicates.length, manifest.entries.length);
    assert.equal(result.unique.length, new Set(keys).size);
    assert.equal(result.unique.length, new Set(manifest.entries.map((entry) => computeCacheKey(entry.text, params))).size);
  });
});

test("dedupByKey keeps first manifest entry for duplicate cache keys", () => {
  const manifest = readManifest();
  const params = { referenceId: "test-voice", sampleRate: 24_000, speed: 1.0, model: "s3-pro" };

  withUnsetFishModel(() => {
    const result = dedupByKey(manifest.entries, params);

    for (const duplicate of result.duplicates) {
      const winnerIndex = manifest.entries.indexOf(duplicate.winner);
      const skippedIndex = manifest.entries.indexOf(duplicate.entry);
      assert.ok(winnerIndex >= 0);
      assert.ok(skippedIndex > winnerIndex);
      assert.equal(computeCacheKey(duplicate.winner.text, params), duplicate.key);
      assert.equal(computeCacheKey(duplicate.entry.text, params), duplicate.key);
    }
  });
});

test("script key computation uses the exported TTS cache key logic", () => {
  const text = "うんうん！ちょっと考えてみるね！";
  const params = { referenceId: "test-voice", sampleRate: 24_000, speed: 1.0, model: "s3-pro" };

  withUnsetFishModel(() => {
    assert.equal(
      computeCacheKey(text, params),
      cacheKey(text, {
        referenceId: params.referenceId,
        model: params.model,
        sampleRate: params.sampleRate,
        speed: params.speed,
      }),
    );
    // The resolved model is part of the key, independent of process env.
    assert.notEqual(computeCacheKey(text, { ...params, model: "s2-pro" }), computeCacheKey(text, params));
  });

  // A non-default model is passed straight through to cacheKey, not via env:
  // even with a conflicting FISH_AUDIO_MODEL the seeder key equals the s2-pro key.
  withUnsetFishModel(() => {
    const s2 = { ...params, model: "s2-pro" };
    const expected = cacheKey(text, { referenceId: s2.referenceId, model: "s2-pro", sampleRate: s2.sampleRate, speed: s2.speed });
    process.env.FISH_AUDIO_MODEL = "s1";
    require("../src/settings/bootstrap").resetStartupForTest();
    require("../src/settings/resolver").resetRuntimeForTest();
    assert.equal(computeCacheKey(text, s2), expected);
  });
});

const EXPECTED_SLOTS = [
  "filler0.mp3", "filler1.mp3", "filler2.mp3", "filler3.mp3", "filler4.mp3",
  "filler5.mp3", "filler6.mp3", "filler7.mp3", "filler8.mp3",
  "ping0.mp3", "ping1.mp3", "ping2.mp3",
  "farewell0.mp3", "greeting0.mp3", "timeout0.mp3",
];

test("filler manifest declares exactly the slots the seeder expects", () => {
  const files = readManifest().entries.map((e) => e.file);
  assert.deepEqual([...files].sort(), [...EXPECTED_SLOTS].sort());
  assert.equal(new Set(files).size, files.length, "manifest filenames must be unique");
});

test("audio takes are unbundled; any supplied recording must match the manifest", () => {
  // The repository ships manifest.json only (see NOTICE): the takes were
  // synthesised for one voice and are not redistributable. A publisher adds
  // their own, and then every declared slot has to be present.
  const dir = path.dirname(manifestPath);
  const present = fs.readdirSync(dir).filter((f) => f.endsWith(".mp3"));
  if (present.length === 0) {
    assert.deepEqual(present, [], "no audio bundled, as documented in NOTICE");
    return;
  }
  for (const entry of readManifest().entries) {
    assert.ok(fs.existsSync(path.join(dir, entry.file)),
      `manifest lists ${entry.file} but it is missing`);
  }
});
