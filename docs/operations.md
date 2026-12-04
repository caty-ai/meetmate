# 運用ガイド（Operations Guide)

README から移設した、運用・チューニング系の詳細リファレンスです。初回セットアップは [README のクイックスタート](../README.md#クイックスタート) を参照してください。

## 目次

- [LLM プロバイダ](#llm-プロバイダ)
- [STT プロバイダ切替・Soniox チューニング](#stt-プロバイダ切替soniox-チューニング)
- [音声プロファイル（TTS）](#音声プロファイルtts)
- [緊急 rollback 用 env](#緊急-rollback-用-env)
- [委譲強制ハーネス（#79）](#委譲強制ハーネス79)
- [収録テイクのシード（#72 / #75）](#収録テイクのシード72--75)
- [LCM（Lossless Context Management）](#lcmlossless-context-management)

## LLM プロバイダ

| 変数 | 既定 | 用途 |
|---|---|---|
| `LLM_PROVIDER` | `openclaw` | LLM プロバイダを選択 |
| `OPENAI_COMPATIBLE_BASE_URL` | | OpenAI 互換 API のベース URL |
| `OPENAI_COMPATIBLE_API_KEY` | | OpenAI 互換 API キー |
| `AGENT_TEMPERATURE` | `0.5` | LLM の temperature |
| `AGENT_MAX_TOKENS` | `300` | LLM 応答の最大トークン数 |

## STT プロバイダ切替・Soniox チューニング

| 変数 | 既定 | 用途 |
|---|---|---|
| `STT_PROVIDER` | `soniox` | `soniox` または `deepgram`。**Deepgram へ即戻す**には `deepgram` にして再起動 |
| `SONIOX_API_KEY` | | Soniox APIキー |
| `SONIOX_MODEL` | `stt-rt-v5` | Soniox リアルタイムモデル |
| `SONIOX_ENDPOINT_SENSITIVITY` | `0.2`※ | 発話終端の出やすさ（-1.0〜1.0／高いほど早く「話し終わり」判定） |
| `SONIOX_MAX_ENDPOINT_DELAY_MS` | `1500`※ | 無音後に必ず確定するまでの最大ms（500〜3000） |
| `SONIOX_ENDPOINT_LATENCY_LEVEL` | （未設定=0） | 0〜3。上げるほど終端を早める |
| `SONIOX_CONTEXT_TERMS` | | カンマ区切りの重要語（人名・専門用語）。認識補正に使用 |
| `SONIOX_KEEPALIVE_INTERVAL_MS` | `8000` | 無音時に接続維持のため送る keepalive フレームの間隔(ms) |
| `SONIOX_PENDING_MAX` | `200` | 再接続待ち中にバッファする音声チャンク数の上限（超過分は古い順に破棄） |

※ `0.2` / `1500` は 2026-06-23 のライブ調整で決めた会話向けベースライン（`.env` に設定済み）。

**⚡ 応答の戻りを"もっと速く"したいとき**：`SONIOX_MAX_ENDPOINT_DELAY_MS` を `1500` → `1000`（必要なら `800`）に下げると、こちらが話し終えてから応答が始まるまでの待ちが短くなり、体感が速くなる。下げすぎると、ゆっくり話す/言い淀むときに途中で区切られやすくなるので、その場合は `SONIOX_ENDPOINT_SENSITIVITY` を `0.0〜-0.2` に下げて調整する。変更後は meet-server 再起動で反映。

## 音声プロファイル（TTS）

Fish Audio の既定モデルは **S3-Pro**（`s3-pro`・2026-12-03 に聴き比べで決定。初回バイトの実測は約 245 ms、S2-Pro は約 320 ms）です。v7.5.0 から 2026-12-03 までは **S2-Pro** が既定でした。料金・感情タグ・ボイスクローンは S2.1 Pro と同じで、`[bracket]` + 自然言語タグ syntax をそのまま使います。タグなしの発話だと声質が暴走しやすいので、**全発話に必ず 1 個タグを入れる「アンカー方式」** で安定化しています。

> **アップグレード時の注意（既定 `s2-pro` → `s3-pro`）**
>
> - **既存の設置は自動では `s3-pro` に切り替わらないことがあります。** `meetmate init` は `config.json.example` をそのまま `config.json` に書くため、以前のバージョンで init した設置には `"tts": { "model": "s2-pro" }` が入っています。設定画面で最初に保存したとき（bootstrap 保存）も、その時点の既定値（`s2-pro`）が `tts.model` として `config.json` に書かれます。`config.json` の値は既定より優先されるので、この場合はアップグレード後も `s2-pro` のままです。model は **起動時の環境変数 `FISH_AUDIO_MODEL` > `config.json` の `tts.model`（設定画面で保存する値）> `.env` の `FISH_AUDIO_MODEL` > 既定** の順に決まります。`s3-pro` に移る手順:
>   1. 3 か所すべてを確認します: サーバーを起動する環境（シェル・launchd / systemd の unit など）の `FISH_AUDIO_MODEL`、`config.json` の `tts.model`（設定画面の TTS 詳細設定）、`.env` の `FISH_AUDIO_MODEL`。
>   2. `s2-pro` になっているものはすべて `s3-pro` に変えるか外します。`tts.model` だけを削除すると `.env` の値が効くので、`.env` も確認してください。
>   3. サーバーを再起動します（restart-required）。
>   4. 実際に使われている model を確認します: サーバーのマシン上で `curl -s http://localhost:5005/api/settings`（port は設定に合わせる）の `effective.fish_audio_model` が実行中の値、`sources.fish_audio_model` がその出どころ（`os-env` / `config` / `.env-seed` / `default`）です。設定画面でも Fish の model 欄に出どころのバッジが表示され、起動時の環境変数が上書きしているときはその旨が表示されます。
> - **固定フレーズの cache**: TTS cache の key には model が含まれます。model が変わると、それまでシードした固定フレーズ（filler）の PCM はヒットせず Fish Audio の live synthesis に戻ります（安全側で、音は出ます）。さらに `tts.cache.prewarm`（既定で有効）が、会議ごとに挨拶が終わった後に動き、現在の key に無い PCM を削除して、固定フレーズを新しい model で live 合成して cache し直します（サーバーの起動時ではなく、新しい model で最初の会議を行ったときに削除されます）。filler の事前シードに戻したい場合は、Fish Audio で合成した filler MP3 を**先に新しい model で作り直してから** `node scripts/seed-tts-cache-from-fillers.js` を実行してください（[収録テイクのシード](#収録テイクのシード72--75)）。このリポジトリには filler MP3 を生成するツールはありません。seeder は MP3 の中身を確かめずに現在の model の key へ保存するので、古い model で合成した MP3 をそのまま再シードすると、古い声が新しい model の音として再生されます（自分の声で収録したテイクは model に依存しないので、そのまま再シードして構いません）。
> - **設定画面でアップロードした音声クリップ**: クリップはアップロード時の model を記録しているので、model が変わると `stale` 扱いになり使われず、live synthesis に戻ります（ファイルは消えません）。新しい model 用に作ったクリップをアップロードし直すか、model を元に戻すと再び使われます。
> - **以前の声に戻す**: 上の優先順位に従って実行値が `s2-pro` になるように設定し（例: `config.json` の `tts.model` を `s2-pro` にし、起動時の環境変数に別の値が無いことを確認）、再起動して `effective.fish_audio_model` を確認します。アップロードしたクリップはそのまま再び使われます。シード済みの固定フレーズの PCM が確実にそのまま残るのは、`s3-pro` で会議を一度も行う前に戻した場合です。`s3-pro` で会議を行った後は、prewarm（既定で有効）が古い PCM を削除していることがあります（削除は best effort で、cache や prewarm が無効なら残ります）。残っていなければ、`s2-pro` で live 合成されて cache し直されるか、`s2-pro` 時代の MP3 から再シードしてください。

### 既定タグ運用

- 通常の固定文言: `[soft voice]`（優しい声、デフォルトアンカー）
- 謝罪場面: `[empathetic, unhurried]`
- お別れ場面: `[warm]`
- LLM addendum でも「必ず 1 個」「迷ったら `[soft voice]`」を指示

## 緊急 rollback 用 env

真実は code の default 1 箇所、env はあくまで escape hatch。既定運用では不要です。

| env | 効果 |
|---|---|
| `FISH_AUDIO_MODEL=s2-pro` | 以前の既定 S2-Pro model に戻す（`s2.1-pro` も指定可） |
| `FISH_AUDIO_MODEL=s1` | S1 model に戻す |
| `TTS_SAMPLE_RATE=16000` | 出力を旧 16kHz に戻す |
| `FISH_AUDIO_SPEED=0.9` | speech rate を 0.9 に（既定 1.0） |
| `ENABLE_IMMEDIATE_ACK=false` | always-ack を OFF |
| `LLM_RESPONSE_TIMEOUT_MS=0` | first-audio timeout を OFF |
| `FISH_AUDIO_RETRY_MAX=0` | Fish Audio 429/5xx retry を OFF |
| `TTS_GAP_MS=0` | TTS 息継ぎ gap を OFF |
| `COMFORT_NOISE_AMPLITUDE=0` | 無音を完全ゼロに戻す |
| `TTS_LEAD_MS=0` | 先頭パッド無効化 |
| `STT_ACCUMULATED_MAX_CHARS=120` | STT 蓄積テキストの強制区切り文字数 |
| `PENDING_QUEUE_MAX=3` | gate CLOSED 中の pending wake 最大数 |
| `ECHO_GATE_CLOSED_BYPASS=true` | 旧 cancel-word 用 echo gate bypass を ON。⚠️ v7.7 で既定 OFF に変更（発話中の音声キャンセルが必要なら true に） |

## 委譲強制ハーネス（#79）

**フロントは対話専念、重作業は強制バックグラウンド委譲**。`GATEWAY_EVENTS_ENABLED=true` で有効化（既定 `false`＝旧挙動を bit-for-bit 維持）。実機スモーク2回（2026-07-05 / 07-07）で全機能実証済み。詳細スペックは [deep-interview-79-delegation-harness.md](deep-interview-79-delegation-harness.md)。

仕組み（すべて OpenClaw Gateway control-plane WS `sessions.changed` 購読ベース）:

1. **強制委譲**: first-token が閾値（Timer A）を超えたら server-side `chat.abort` → 専用 delegate セッション `<sessionUser>-delegate` へ handoff（in-flight 上限2＋cooldown＋pending FIFO）
2. **完了報告**: subagent 完了を検知 → Meet チャット即時投稿＋沈黙ギャップ待ち音声＋会議後ログ「委譲タスク結果」
3. **delegate 応答 relay**: delegate が spawn せず会話で答えた場合もチャット＋音声で中継（runId dedupe・spawn との相互排他・鮮度窓・NO_REPLY 抑制）
4. **announce 浄化**: Gateway auto-announce（`announce:v1:*`）の親コンテキスト注入を検知 → best-effort `sessions.compact`（※実圧縮は #98 調整中）
5. **circuit breaker**: Timer A 連続発火で open（親 compact＋復旧告知1回）→ 親 first-token 成功で close
6. **短発話 skip**: 短文・会話 ping は委譲せず即答（breaker open 中は例外的に委譲）

| env | 既定 | 用途 |
|---|---|---|
| `GATEWAY_EVENTS_ENABLED` | `false` | ハーネス全体の有効化 |
| `FIRST_TOKEN_DELEGATE_MS` | `15000` | Timer A しきい値。`0` で無効。実運用では `25000` へ緩める例あり（実機スモークの帰結） |
| `DELEGATE_REPLY_FRESH_MS` | `90000` | delegate no-spawn reply を音声でも返す鮮度窓 |
| `PARENT_COMPACT_DELAY_MS` | `5000` | auto-announce / breaker 後の parent `sessions.compact` 遅延 |
| `PARENT_COMPACT_MAX_LINES` | `40` | parent `sessions.compact` の `maxLines`（#98 で調整予定） |
| `SHORT_UTTERANCE_SKIP_CHARS` | `24` | 短文・ping の Timer A skip しきい値。`0` で skip 無効 |
| `CIRCUIT_BREAKER_TIMEOUTS` | `2` | 連続 Timer A 発火で breaker open する回数。`0` で無効 |

metrics は `logs/metrics.jsonl` に JSONL 追記、集計は `node scripts/aggregate-metrics.js logs/metrics.jsonl`（`handoff_received` / `subagent_spawned` / `delegate_replied_no_spawn` / `auto_announce_injected` / `circuit_breaker` / `forced_delegation_skipped` 等）。

接続要件: `sessions.compact` は **operator.admin** スコープ必須（abort は operator.write。#97 で CONNECT_SCOPES に追加済み）。

## 収録テイクのシード（#72 / #75）

> **注**: 収録済み mp3 はリポジトリに同梱していません（NOTICE 参照）。`assets/fillers/manifest.json` が各スロットの文言を宣言しているので、その文言で自分の音声を用意して `assets/fillers/` に置いてから以下を実行してください。

運用マシン上で `node scripts/seed-tts-cache-from-fillers.js` を実行すると、`assets/fillers/manifest.json` の実収録 mp3（相槌 ack 7種＋progress ping 3種＋退出 farewell＋greeting＋timeout の計13ユニーク文言）から `assets/tts-cache/*.pcm` を事前生成します。`.env` は `src/server.js` と同じ方法で自動ロードされます。`config.json` がない環境では、誤った cache key を作らないため `--voice-id <id>` を明示してください。

cache key は `voiceId` / `FISH_AUDIO_SPEED` / `FISH_AUDIO_MODEL` / `TTS_SAMPLE_RATE` の影響を受けます。いずれかを変えた後は再実行しないと古い seeded PCM はヒットせず、Fish Audio の live synthesis へ静かに戻ります。ただし model を変えた場合（既定が `s2-pro` から `s3-pro` に変わったバージョンへのアップグレードを含む）は、Fish Audio で合成した MP3 を新しい model で作り直してから再実行してください。seeder は MP3 をそのまま現在の model の key に保存するため、古い model で合成した MP3 を再シードすると古い声が新しい model の音として再生されます。model は実行時と同じ優先順位（起動時の環境変数 > `config.json` の `tts.model` > `.env` > 既定）で決まり、`--model` で上書きできます。`config.json` の `agent.ackVariants` / `progressPings` / `exitFarewell` / `greeting` / `timeoutFallback` には、manifest 内のテキストを文字・句読点まで完全一致（感情タグなしのプレーン文言）で入れてください。

会議ごとに挨拶が終わった後（`tts.cache.prewarm=true` のとき）には、現在の設定で使う固定フレーズの cache key 集合に無い `<64hex>.pcm` を自動削除します（#238）。対象は cache dir 直下の通常ファイルのみで、symlink・サブディレクトリ・`.pcm.tmp-*` は触りません。削除候補があるときだけ `🧹 TTS cache prune plan: …` と `🧹 TTS cache pruned …` の2行がログに出ます。voice / model / sample rate / `sourceSampleRate`（#234）を変えた後の古い PCM はこれで片付きます。固定フレーズのリストが空の場合は削除しません。注意: 複数の meetmate インスタンスが同じ `TTS_CACHE_DIR` を別の voice / provider で共有すると、会議のたびに互いのエントリを消し合います（音が出なくなることはなく、次回利用時に再生成されます）。避けたい場合は instance ごとに `TTS_CACHE_DIR` を分けるか `tts.cache.prewarm=false` にしてください。seed script の `--voice-id` を実行時 voice と違う値にした場合も同様に削除されます。

## LCM（Lossless Context Management）

Meet セッションは OpenClaw の LCM で自動記録。セッション終了時に ingest され、長期記憶に保存されます。

推奨設定: `ingestMode: "auto"`

## Meet チャット投稿の注意点（#68）

- LLM 応答内の `[[[chat: ...]]]` タグを抽出し、読み上げずに Meet チャットへ投稿（URL・長い詳細の共有用）
- Attendee `send_chat_message` 使用、Meet は everyone 宛のみ
- 絵文字は Attendee サーバー側で 400 拒否（"Message cannot contain emojis or rare script characters."、フォールバック=#81）
- リアクション/挙手は Attendee に API なし
- 送信失敗の warn は `logs/meet-server.stderr.log` 側に出る
