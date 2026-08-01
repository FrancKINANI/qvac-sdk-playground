# QVAC Edge Voice Assistant — API & Deployment Design

**Status:** design proposal (not implemented)
**Target reader:** someone packaging the `qvac-lab` voice assistant as a reusable
service for an **edge / offline** project (cubesat ops, maritime monitoring,
field sensors, etc.).

This document is the blueprint. It references the working examples in this repo
(`examples/assistant.js`, `examples/transcription.js`, `examples/embeddings.js`,
`examples/generation.js`, `examples/synthesis.js`) — every endpoint below maps
1:1 onto SDK calls already proven in those files.

---

## 1. TL;DR

- **Yes, package it as a Docker container exposing an HTTP + WebSocket API.**
  QVAC is local-first (no cloud), so the container *is* your private AI server:
  edge nodes talk to it over LAN, never the internet.
- One service per model (STT / RAG / LLM / TTS) mirrors the architecture already
  used in `maritime-intelligence-platform` and lets you scale/swap each model
  independently.
- **5.8 GB resident memory is the number to plan around.** It fits an edge
  *gateway* (Jetson Orin NX 8–16 GB, NUC, mini-PC) but not a Pi Zero/ESP32/STM32.
  Three levers can cut it by 60–70% if needed (see §4).

---

## 2. Capability inventory (what the API exposes)

The assistant is 4 models + a pipeline orchestrator. All calls are local.

| Capability | SDK call (verified in examples) | Playground example |
| --- | --- | --- |
| Speech-to-text | `transcribe({ modelId, audioChunk })` → text string | `transcription.js` |
| Embeddings / RAG | `ragIngest({...})`, `ragSearch({...})` → `[{ content, score, id }]` | `embeddings.js` |
| Text generation | `completion({ modelId, history, stream })` → `run.final.contentText` | `generation.js` |
| Text-to-speech | `textToSpeech({...}).buffer` → `Int16Array` → WAV | `synthesis.js` |
| Full voice loop | STT → RAG → LLM → TTS, conversation memory, wake word, VAD | `assistant.js` |

Models (as used in this repo):
- `WHISPER_TINY` — STT, 16 kHz mono 16-bit WAV in
- `GTE_LARGE_FP16` — embeddings (RAG)
- `LLAMA_3_2_1B_INST_Q4_0` — generation (small, fast)
- `TTS_MULTILINGUAL_SUPERTONIC3_Q8_0` — TTS, 44.1 kHz mono 16-bit WAV out

Measured latency (single run, models already loaded — model **load** dominates,
not inference):
- STT ≈ 2–3.5 s · RAG ≈ 0.3–0.5 s · LLM ≈ 7–10 s · TTS ≈ 20–45 s
- Full pipeline ≈ 40–60 s per turn. Budget accordingly (see §7).

---

## 3. API design

### 3.1 Conventions

- **Base path:** `/v1`
- **Format:** JSON bodies; audio as raw binary (WAV bytes) in the request body
  or as `multipart/form-data` field `audio`.
- **Audio in:** 16 kHz mono 16-bit PCM WAV (Whisper's native format).
- **Audio out:** 44.1 kHz mono 16-bit PCM WAV (Supertonic native). TTS services
  return `Content-Type: audio/wav` binary, not JSON.
- **Errors:** uniform envelope `{ "error": { "code": string, "message": string } }`
  with appropriate HTTP status (400 bad audio, 404 unknown model, 500 inference
  failure, 503 model still loading).
- **Streaming:** long LLM/TTS work uses **WebSocket** for token/audio streaming;
  the REST endpoints are the request/response convenience forms. (Exception:
  `POST /v1/chat` also accepts `stream: true` and returns an SSE stream, for
  clients that only need plain-text streaming without a WebSocket.)
- **Ids:** `modelId` strings as returned by `loadModel`; clients normally don't
  pick models, the server maps a friendly name (`"stt"`, `"llm"`, ...) to one.

### 3.2 Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/v1/health` | liveness + model load state |
| `GET` | `/v1/models` | what's loaded, sizes, languages |
| `POST` | `/v1/transcribe` | audio → text |
| `POST` | `/v1/rag/ingest` | add documents to a workspace |
| `POST` | `/v1/rag/search` | query a workspace, top-k hits |
| `POST` | `/v1/chat` | text in → text out (optional RAG context) |
| `POST` | `/v1/tts` | text in → WAV out |
| `POST` | `/v1/voice` | full pipeline: audio in → WAV out (one-shot) |
| `WS` | `/v1/stream` | bidirectional: audio in, tokens + audio chunks out |

### 3.3 Detailed specs

#### `GET /v1/health`
```json
200 { "status": "ok", "models": { "stt": "ready", "llm": "ready", "tts": "ready", "rag": "ready" } }
```

#### `GET /v1/models`
```json
200 [
  { "name": "whisper-tiny",       "type": "stt",         "sizeMB": 75,  "language": "en" },
  { "name": "gte-large-fp16",     "type": "embeddings",  "sizeMB": 1300 },
  { "name": "llama-3.2-1b-q4",    "type": "llm",         "sizeMB": 800 },
  { "name": "supertonic3-q8",     "type": "tts",         "sizeMB": 2600, "language": "en" }
]
```

#### `POST /v1/transcribe`
Request: raw WAV bytes (`Content-Type: audio/wav`), or:
```json
{ "audioBase64": "UklGR...", "language": "en" }   // language optional; "auto" allowed
```
Response:
```json
200 { "text": "What is QVAC?" }
```

#### `POST /v1/rag/ingest`
```json
{ "workspace": "assistant", "documents": ["QVAC is Tether's local-first AI SDK."], "chunk": false }
```
Response: `200 { "ingested": 1 }`

#### `POST /v1/rag/search`
```json
{ "workspace": "assistant", "query": "what is QVAC", "topK": 2 }
```
Response:
```json
200 { "results": [ { "content": "QVAC is Tether's...", "score": 0.63, "id": "..." } ] }
```

#### `POST /v1/chat`
```json
{
  "messages": [
    { "role": "system", "content": "Answer concisely in English." },
    { "role": "user", "content": "What is QVAC?" }
  ],
  "rag": { "workspace": "assistant", "topK": 2 },   // optional
  "stream": false
}
```
Response:
```json
200 { "answer": "QVAC is Tether's open-source local-first AI SDK." }
```
With `stream: true`, the server returns `text/event-stream` of `data: { "delta": "..." }`.

#### `POST /v1/tts`
```json
{ "text": "Hello from the edge.", "language": "en", "voice": "F1", "ttsSpeed": 1.05 }
```
Note: config keys follow the SDK names as used in `synthesis.js` — `ttsSpeed`,
`ttsNumInferenceSteps`, `voice`, `ttsEngine`.
Response: `200` `Content-Type: audio/wav` — raw WAV bytes.

#### `POST /v1/voice` (one-shot full pipeline)
Request: raw WAV bytes.
Response: `200` `Content-Type: audio/wav` — spoken answer, WAV bytes.

#### `WS /v1/stream` (the real-time interface)
Client sends binary WAV chunks; server replies with JSON control frames and
**raw binary audio frames** (separate WebSocket binary messages, not base64):
```json
client→ { "type": "config", "language": "en", "wakeWord": "hey qvac" }
client→ <binary wav 16k>
server→ { "type": "transcript", "text": "What is QVAC?" }
server→ { "type": "answerStart" }
server→ <binary wav 44.1k>          // one or more raw audio frames
server→ { "type": "turnEnd", "turnId": "..." }
```
Framing rule: **text/JSON messages are control frames; binary messages are
audio** (`audio/wav`, 44.1 kHz). The server keeps conversation history per
WebSocket connection (like `assistant.js` does), and can implement VAD and the
wake word on the server side (see `src/vad.js`, `src/wakeword.js`) so thin
clients just stream continuously.

---

## 4. Memory & sizing (the 5.8 GB question)

Resident memory with all 4 models loaded ≈ **5.8 GB**. That's model weights in
RAM, not your code.

### 4.1 What fits where

| Hardware | RAM | Fits 5.8 GB? |
| --- | --- | --- |
| Jetson Orin NX / NUC / mini-PC (edge gateway) | 8–16 GB | ✅ |
| Raspberry Pi 5 | 4–8 GB | ⚠️ borderline — only with levers below |
| Pi Zero / ESP32 / STM32 (sensor node) | <1 GB | ❌ never this stack; stream to a gateway |

**Rule of thumb:** put the container on a *gateway*; tiny nodes are clients that
stream audio over LAN.

### 4.2 The three levers to shrink it (in order of impact)

1. **Load models on demand / unload between calls** — keep 1–2 models resident
   instead of all 4. Cuts resident memory 60–70%. Cost: cold-start latency per
   request (model load dominates; the playground README documents this).
2. **Quantize the embeddings model** — `GTE_LARGE_FP16` (≈1.3 GB) → INT8/ONNX
   (≈350 MB). The RAG step doesn't need fp16 precision.
3. **Use a smaller embeddings model** (GTE-small / MiniLM, ≈100 MB) when top-k
   recall precision isn't critical.

With all three: roughly **1.5–2.5 GB** total — fits a Pi 5 / small gateway.

### 4.3 Per-model budget (approx., to plan sizing)

| Model | RAM (approx.) |
| --- | --- |
| Whisper tiny | 75 MB |
| GTE-large FP16 | 1.3 GB |
| Llama 3.2 1B Q4 | 800 MB |
| Supertonic3 Q8 | 2.6 GB |
| Runtime + buffers | ~1 GB |
| **Total** | **~5.8 GB** |

---

## 5. Deployment patterns

### 5.1 Single container (simplest)
One service, all 4 models, full `/v1` API. Good for one gateway.
```yaml
# docker-compose.yml (sketch)
services:
  qvac-edge:
    image: qvac-edge:latest
    ports: ["8080:8080"]
    volumes: ["~/.qvac/models:/root/.qvac/models"]   # persist cached models
    environment:
      ASR_LANGUAGE: en
      TTS_LANGUAGE: en
```

### 5.2 Microservices (matches maritime-intelligence-platform)
One container per model + one router:
- `stt-svc` — `/v1/transcribe` (Whisper tiny)
- `rag-svc` — `/v1/rag/*` (GTE)
- `llm-svc` — `/v1/chat` (Llama)
- `tts-svc` — `/v1/tts` (Supertonic)
- `voice-router` — `/v1/voice`, `WS /v1/stream` orchestrator + conversation state

Each can be scaled/restarted independently, and a model can be swapped
(quantized version) without touching the others.

### 5.3 Networking & security (edge reality)
- Bind to the LAN/VPN interface only; no public exposure.
- Optional shared secret: `X-QVAC-Key` header checked by the router.
- TLS is optional on a trusted LAN; use mTLS or a WireGuard overlay if not.

---

## 6. Client integration notes

- **Audio in:** send 16 kHz mono 16-bit WAV. Most phones/boards can resample to
  this cheaply (or send raw and let the server resample).
- **Latency budget:** a full `/v1/voice` turn is ~40–60 s today. For snappier UX,
  use `WS /v1/stream` and start streaming the TTS audio as soon as the first
  chunk is ready (TTS chunking reduces perceived latency).
- **Wake word / VAD:** the server can do it (see `assistant.js` + `src/vad.js` +
  `src/wakeword.js`) — thin clients just stream continuously and the server only
  responds after the wake phrase.
- **Offline:** no internet required after the initial model download (models are
  cached under `~/.qvac/models` and can be baked into the image for air-gapped
  deployments).

---

## 7. Open decisions / future work

- [ ] Resample on the server (accept any rate, convert to 16 kHz) — removes the
      client burden.
- [ ] TTS chunk streaming for sub-5s first-audio latency.
- [ ] Per-connection conversation memory with expiry (instead of a fixed 8-message
      window) in the WS router.
- [ ] Auth story (API key vs mTLS vs WireGuard overlay).
- [ ] Quantized `GTE-Large-INT8` image variant + measured RAM figures.
- [ ] Healthcheck that reports per-model readiness (warm vs cold).

---

## 8. Where this fits in the existing repos

- `qvac-lab/` — the playground this design is based on (`examples/`, `src/vad.js`,
  `src/wakeword.js`, `src/wav.js`, `scripts/test-*.js`).
- `maritime-intelligence-platform/` — already uses docker-compose microservices;
  the `voice-router` + model services drop in as additional services there.
- `cubesat-maritime-project/maritime-edge-ai/` — the edge deployment target;
  thin clients on the nodes stream to the gateway hosting this API.
