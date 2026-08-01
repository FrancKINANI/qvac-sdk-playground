# QVAC Lab

A hands-on playground for the [QVAC SDK](https://qvac.tether.io) — Tether's open-source,
local-first AI SDK that runs models fully on-device (via the `qvac-fabric` engine, a
[llama.cpp](https://github.com/ggerganov/llama.cpp) fork). No cloud, no API keys:
models are downloaded once from the QVAC P2P model registry and cached locally.

## Project structure

```
qvac-lab/
├── README.md                  # this file
├── package.json               # npm scripts (one per example)
├── qvac.config.json           # SDK config (registry download tuning)
├── .gitignore                 # excludes node_modules + generated audio
├── src/
│   ├── paths.js               # shared path helpers (samples dir, input file)
│   └── wav.js                 # wrap TTS PCM samples into playable .wav files
├── scripts/
│   └── prepare-sample.js      # trim + convert any WAV to a short 16 kHz mono sample
├── examples/
│   ├── registry.js            # inspect the model registry (run first)
│   ├── transcription.js       # Whisper speech-to-text
│   ├── embeddings.js          # embeddings + minimal RAG
│   ├── generation.js          # LLM text generation (streaming)
│   ├── synthesis.js           # Supertonic text-to-speech
│   ├── pipeline.js            # STT → RAG → LLM → TTS end-to-end
│   └── assistant.js           # interactive voice conversation loop
└── samples/
    └── input.wav              # short mono audio used by STT and the pipeline
```

## Prerequisites

- Node.js 20+ (developed on Node 24)
- Internet access to the QVAC P2P registry (Hyperswarm) for the initial model downloads
- ~5–10 GB free disk space (`node_modules` alone is ~5 GB)

## Setup

```bash
npm install
```

Audio input: a short mono 16 kHz WAV lives at `samples/input.wav`. To regenerate it
from your own recording (any 16-bit PCM WAV — mono or stereo, any sample rate):

```bash
npm run prepare-sample -- path/to/your.wav         # default: 15 seconds
npm run prepare-sample -- path/to/your.wav 10      # shorter clip
```

The full pipeline writes its answer to `samples/response.wav`.

## Usage

Model names are not hardcoded — start with the registry example to verify what is
actually available before anything else:

```bash
npm run prepare-sample -- path/to/your.wav   # optional: regenerate samples/input.wav
npm run list-models        # registry reality check (run first)
npm run speech-to-text     # transcribe samples/input.wav
npm run embeddings-rag     # local vector index + similarity search
npm run text-generation    # streaming LLM answer (no audio required)
npm run text-to-speech     # synthesize samples/output.wav
npm run full-pipeline      # the whole chain in one run
npm run voice-assistant    # interactive: listen → answer → listen → ...
```

Or run the files directly: `node examples/generation.js`.

Examples that understand your voice accept a language hint:

```bash
ASR_LANGUAGE=fr npm run speech-to-text   # transcribe French instead of English
TTS_LANGUAGE=fr npm run text-to-speech   # speak French instead of English
```

Whisper defaults to English (`ASR_LANGUAGE=en`) — the fastest and most reliable
path. Set `ASR_LANGUAGE` to transcribe another language.

For the full pipeline, set both to the same value so the spoken answer matches
the speech, e.g. `ASR_LANGUAGE=en TTS_LANGUAGE=en npm run full-pipeline`.

### Notes on each example

- **registry.js**: queries the P2P registry. The first call can take a while while the
  DHT bootstraps; subsequent calls are faster.
- **generation.js**: best first demo — no audio file needed, fastest feedback. It streams
  tokens so you can watch the per-token latency.
- **synthesis.js**: uses Supertonic 3 (multilingual GGUF, no espeak-ng-data needed). Set
  `TTS_LANGUAGE` (default `en`) and `TTS_TEXT` to override the sentence.
- **assistant.js**: interactive voice chat. Stays "asleep" until you say the **wake word**
  (`WAKE_WORD`, default `hey qvac` — common whisper mishearings like "hey kuvak" count
  too), then records from the mic with **voice-activity detection** (VAD — captures only
  while you speak, no fixed window), answers out loud (`aplay`), keeps the 4 models loaded
  and the conversation history, and loops until you say a stop word (`exit`, `quit`,
  `goodbye`, `stop`, `bye`) or press Ctrl+C.
  Tuning: `WAKE_WORD` (set to `""` to always listen), `VAD_THRESHOLD`, `VAD_SILENCE_MS`,
  `VAD_MAX_MS`, `VAD_LISTEN_MS`, `MAX_TURNS`, `INPUT_FILE` (skip the mic),
  `NO_PLAY` (skip speaker playback).

## Configuration

`qvac.config.json` tunes the registry downloads for slow/high-latency networks:

```json
{
  "loggerLevel": "info",
  "loggerConsoleOutput": true,
  "registryStreamTimeoutMs": 600000,
  "registryDownloadMaxRetries": 5,
  "httpConnectionTimeoutMs": 30000
}
```

- `registryStreamTimeoutMs` — how long the SDK waits on a stalled P2P block before
  declaring a `REQUEST_TIMEOUT` (default is 60 000 ms; raised here to 10 min).
- `registryDownloadMaxRetries` — number of automatic retries after a P2P timeout (default 3).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `npm install` times out | Slow network: retry, it resumes from the npm cache. |
| `MODEL_LOAD_FAILED: REQUEST_TIMEOUT` | Slow P2P download: raise `registryStreamTimeoutMs` in `qvac.config.json` and re-run — downloads resume, models are cached in `~/.qvac/models`. |
| `registry.js` hangs on first run | DHT bootstrap: wait, then re-run. |
| TTS wrong language or voice | Set `TTS_LANGUAGE` (e.g. `en`, `fr`) — Supertonic 3 is multilingual. |

## Edge deployment design

See [`docs/edge-api.md`](docs/edge-api.md) for a design proposal that exposes this
assistant as an HTTP + WebSocket API packaged in Docker — endpoint specs,
request/response shapes, memory/sizing guidance for edge hardware, and the
single-container vs microservices trade-off.

## Links

- SDK docs: <https://qvac.tether.io>
- Source: <https://github.com/tetherto/qvac>
