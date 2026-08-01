// Interactive voice conversation: STT → RAG → LLM → TTS, looping forever.
//
// It stays "asleep" until you say the wake word (default "hey qvac" — common
// whisper-tiny mishearings like "hey kuvak" also count). Then each turn:
// capture your voice from the mic (arecord + voice-activity detection)
// → transcribe it (Whisper) → retrieve context (embeddings/RAG) → answer (LLM)
// → synthesize speech (Supertonic 3) → play it back on the speakers (aplay) → listen again.
//
// Unlike the one-shot pipeline, the 4 models stay loaded across turns and the
// conversation history is kept, so this behaves like a real back-and-forth chat.
//
// End the session by saying one of the stop words ("exit", "quit", "goodbye",
// "stop", "bye") or by pressing Ctrl+C at any time.
//
// Environment variables:
//   ASR_LANGUAGE    Whisper language             (default "en")
//   TTS_LANGUAGE    spoken answer language       (default "en")
//   VAD_THRESHOLD   min RMS for speech           (default 800; adapts to room noise)
//   VAD_SILENCE_MS  silence tail ending capture  (default 900)
//   VAD_MAX_MS      hard cap per utterance       (default 15000)
//   VAD_LISTEN_MS   wait for speech before giving up (default 10000)
//   WAKE_WORD       phrase that wakes the assistant (default "hey qvac"; "" = always listen)
//   WAKE_ACK        spoken acknowledgment on wake (default "Yes? How can I help?"; "" = silent)
//   MAX_TURNS       stop after N turns           (default 0 = unlimited; handy for tests)
//   INPUT_FILE      skip the mic and read this WAV instead (headless testing)
//   NO_PLAY         set to 1 to skip speaker playback (still writes response.wav)
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  loadModel,
  unloadModel,
  transcribe,
  ragIngest,
  ragSearch,
  completion,
  textToSpeech,
  WHISPER_TINY,
  GTE_LARGE_FP16,
  LLAMA_3_2_1B_INST_Q4_0,
  TTS_MULTILINGUAL_SUPERTONIC3_Q8_0,
} from "@qvac/sdk";
import { SAMPLES_DIR, INPUT_AUDIO } from "../src/paths.js";
import { samplesToWav } from "../src/wav.js";
import { recordUtterance } from "../src/vad.js";
import { containsWakeWord, extractAfterWakeWord } from "../src/wakeword.js";

const TTS_SAMPLE_RATE = 44100;
const RESPONSE_PATH = path.join(SAMPLES_DIR, "response.wav");
const MAX_TURNS = Number(process.env.MAX_TURNS ?? 0);
const INPUT_FILE = process.env.INPUT_FILE ?? "";
const NO_PLAY = process.env.NO_PLAY === "1";
const WAKE_WORD = (process.env.WAKE_WORD ?? "hey qvac").trim(); // "" disables the wake gate
const WAKE_ACK = (process.env.WAKE_ACK ?? "Yes? How can I help?").trim(); // "" = silent ack
const STOP_WORDS = new Set(["exit", "quit", "goodbye", "good bye", "stop", "bye"]);

// Whisper hallucinates punctuation on near-silent audio — treat that as "no
// speech" and listen again instead of feeding garbage to the LLM.
function isMeaningful(text) {
  return Boolean(text) && !/^[\s.…]+$/.test(text);
}

function isStopWord(text) {
  const t = text.trim().toLowerCase().replace(/[^a-z\s]/g, "");
  return STOP_WORDS.has(t);
}

// Capture one utterance with VAD (stops automatically when the speaker pauses).
// Returns false if nothing was heard, so the loop simply listens again.
async function prepareInput(prompt = "🎙️  Listening — speak now (VAD stops when you pause)...") {
  if (INPUT_FILE) {
    fs.copyFileSync(INPUT_FILE, INPUT_AUDIO);
    console.log(`📂 Using input file ${INPUT_FILE} (no mic).`);
    return true;
  }
  console.log(prompt);
  const { reason } = await recordUtterance({ outputPath: INPUT_AUDIO });
  if (reason !== "capture") {
    console.log("I didn't catch any speech — let me listen again.");
    return false;
  }
  return true;
}

function playAnswer() {
  if (NO_PLAY) return;
  console.log("🔊 Playing answer...");
  const res = spawnSync("aplay", ["-q", RESPONSE_PATH], { encoding: "utf8" });
  if (res.status !== 0) {
    console.warn(`⚠️  aplay failed (${res.stderr?.trim() || "no audio output"}). Answer saved at ${RESPONSE_PATH}`);
  }
}

async function say(modelId, text) {
  const samples = await textToSpeech({ modelId, text, inputType: "text", stream: false }).buffer;
  fs.mkdirSync(SAMPLES_DIR, { recursive: true });
  fs.writeFileSync(RESPONSE_PATH, samplesToWav(samples, TTS_SAMPLE_RATE));
  playAnswer();
}

async function main() {
  console.log("Loading the 4 models (once — they stay in memory for the whole session)...");
  const [whisperId, embedId, llmId, ttsId] = await Promise.all([
    loadModel({
      modelSrc: WHISPER_TINY,
      modelType: "whisper",
      // Whisper defaults to English. Override with ASR_LANGUAGE=<code>
      // (e.g. ASR_LANGUAGE=fr) to transcribe another language.
      modelConfig: {
        language: process.env.ASR_LANGUAGE || "en",
      },
    }),
    loadModel({ modelSrc: GTE_LARGE_FP16, modelType: "embeddings" }),
    loadModel({ modelSrc: LLAMA_3_2_1B_INST_Q4_0, modelType: "llm" }),
    loadModel({
      modelSrc: TTS_MULTILINGUAL_SUPERTONIC3_Q8_0,
      modelType: "tts",
      modelConfig: {
        ttsEngine: "supertonic",
        language: process.env.TTS_LANGUAGE || "en",
        voice: "F1",
        ttsSpeed: 1.05,
        ttsNumInferenceSteps: 5,
      },
    }),
  ]);

  // Minimal knowledge base for RAG
  await ragIngest({
    modelId: embedId,
    workspace: "assistant",
    documents: [
      "QVAC is Tether's open-source local-first AI SDK.",
      "QVAC Fabric is the underlying inference engine, a llama.cpp fork.",
      "QVAC runs models locally on-device without any cloud dependency.",
    ],
    chunk: false,
  });

  // Record + transcribe one utterance with VAD. Returns the trimmed text, or
  // null if nothing intelligible was heard.
  const listenOnce = async (prompt) => {
    if (!(await prepareInput(prompt))) return null;
    console.time("1_stt");
    const text = (await transcribe({ modelId: whisperId, audioChunk: INPUT_AUDIO })).trim();
    console.timeEnd("1_stt");
    console.log("You said:", text);
    if (!isMeaningful(text)) {
      console.log("I couldn't hear any speech — let me listen again.");
      return null;
    }
    return text;
  };

  const sayGoodbye = async () => {
    console.log("Goodbye! 👋");
    await say(ttsId, "Goodbye!");
  };

  const history = [];
  let turn = 0;

  while (true) {
    turn++;
    if (MAX_TURNS > 0 && turn > MAX_TURNS) {
      console.log(`\nReached MAX_TURNS=${MAX_TURNS} — ending the session.`);
      break;
    }
    console.log(`\n${"=".repeat(52)}\n[Turn ${turn}] Say "exit", "quit", "goodbye" or "stop" to end.`);

    // 0. Wake-word gate (optional): stay asleep until the user says the wake
    // phrase. Skipped in headless mode (INPUT_FILE) — no wake word needed there.
    let userText = null;
    let stopping = false;
    if (WAKE_WORD && !INPUT_FILE) {
      console.log(`💤 Listening for the wake word "${WAKE_WORD}"...`);
      while (true) {
        const heard = await listenOnce(`💤 Listening for the wake word "${WAKE_WORD}"...`);
        if (heard === null) continue;
        if (isStopWord(heard)) {
          await sayGoodbye();
          stopping = true;
          break;
        }
        if (containsWakeWord(heard, WAKE_WORD)) {
          // "hey QVAC, what time is it?" — reuse the tail as the question when
          // the same utterance already contains one; otherwise listen for it.
          // (extractAfterWakeWord returns null or trimmed non-empty text.)
          const followUp = extractAfterWakeWord(heard, WAKE_WORD);
          if (followUp) {
            userText = followUp;
            console.log(`✅ Wake word heard — continuing with: ${userText}`);
          } else {
            console.log("✅ Wake word heard — go ahead.");
            if (WAKE_ACK) await say(ttsId, WAKE_ACK); // spoken acknowledgment
          }
          break;
        }
        console.log(`(didn't hear "${WAKE_WORD}" — listening again...)`);
      }
      if (stopping) break;
    }

    // 1. STT — the actual question (unless the wake utterance already had one)
    if (userText === null) {
      userText = await listenOnce("🎙️  Listening for your question...");
      if (userText === null) continue;
    }
    if (isStopWord(userText)) {
      await sayGoodbye();
      break;
    }

    // 2. Contextual retrieval
    console.time("2_retrieval");
    const context = await ragSearch({ modelId: embedId, workspace: "assistant", query: userText, topK: 2 });
    console.timeEnd("2_retrieval");
    const contextText = context.map((r) => r.content ?? r.text ?? "").filter(Boolean).join("\n");

    // 3. Retrieval-augmented generation, with the conversation so far
    console.time("3_generation");
    const run = completion({
      modelId: llmId,
      history: [
        { role: "system", content: `Context:\n${contextText}\n\nAnswer concisely in English.` },
        ...history,
        { role: "user", content: userText },
      ],
      stream: false,
    });
    const final = await run.final;
    const answer = final.contentText ?? final.rawFullText ?? "";
    if (!answer.trim()) throw new Error("No answer generated by the model");
    console.timeEnd("3_generation");
    console.log("Assistant:", answer);

    // 4. TTS + playback
    console.time("4_tts");
    await say(ttsId, answer);
    console.timeEnd("4_tts");

    history.push({ role: "user", content: userText }, { role: "assistant", content: answer });
    if (history.length > 8) history.splice(0, history.length - 8); // keep the window bounded
  }

  // Best-effort teardown: unloads race with the worker shutting down and may
  // throw WORKER_SHUTDOWN — the session is already over, so don't fail.
  await Promise.allSettled([
    unloadModel({ modelId: whisperId }),
    unloadModel({ modelId: embedId }),
    unloadModel({ modelId: llmId }),
    unloadModel({ modelId: ttsId }),
  ]);
}

// Let Ctrl+C end the session cleanly instead of dumping a stack trace.
process.on("SIGINT", () => {
  console.log("\n\nInterrupted — goodbye! 👋");
  process.exit(0);
});

main().catch((err) => {
  console.error("❌ Assistant error:", err);
  process.exit(1);
});
