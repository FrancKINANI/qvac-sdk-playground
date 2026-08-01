// Interactive voice conversation: STT → RAG → LLM → TTS, looping forever.
//
// Each turn: record your voice from the mic (arecord) → transcribe it (Whisper)
// → retrieve context (embeddings/RAG) → answer (LLM) → synthesize speech
// (Supertonic 3) → play it back on the speakers (aplay) → listen again.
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
//   RECORD_SECONDS  recording window in seconds  (default 8)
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
import { SAMPLES_DIR } from "../src/paths.js";
import { samplesToWav } from "../src/wav.js";

const TTS_SAMPLE_RATE = 44100;
const INPUT_PATH = path.join(SAMPLES_DIR, "input.wav");
const RESPONSE_PATH = path.join(SAMPLES_DIR, "response.wav");
const RECORD_SECONDS = Number(process.env.RECORD_SECONDS ?? 8);
const MAX_TURNS = Number(process.env.MAX_TURNS ?? 0);
const INPUT_FILE = process.env.INPUT_FILE ?? "";
const NO_PLAY = process.env.NO_PLAY === "1";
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

function recordFromMic() {
  console.log(`🎙️  Recording ${RECORD_SECONDS}s — speak now...`);
  const res = spawnSync(
    "arecord",
    ["-f", "S16_LE", "-r", "16000", "-c", "1", "-d", String(RECORD_SECONDS), "-q", INPUT_PATH],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`arecord failed: ${res.stderr?.trim() || res.error?.message || "unknown error"}`);
  }
}

function prepareInput() {
  if (INPUT_FILE) {
    fs.copyFileSync(INPUT_FILE, INPUT_PATH);
    console.log(`📂 Using input file ${INPUT_FILE} (no mic).`);
  } else {
    recordFromMic();
  }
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

  const history = [];
  let turn = 0;

  while (true) {
    turn++;
    if (MAX_TURNS > 0 && turn > MAX_TURNS) {
      console.log(`\nReached MAX_TURNS=${MAX_TURNS} — ending the session.`);
      break;
    }
    console.log(`\n${"=".repeat(52)}\n[Turn ${turn}] Speak now — say "exit", "quit", "goodbye" or "stop" to end.`);
    prepareInput();

    // 1. STT
    console.time("1_stt");
    const userText = (await transcribe({ modelId: whisperId, audioChunk: INPUT_PATH })).trim();
    console.timeEnd("1_stt");
    console.log("You said:", userText);

    if (!isMeaningful(userText)) {
      console.log("I couldn't hear any speech — let me listen again.");
      continue;
    }
    if (isStopWord(userText)) {
      console.log("Goodbye! 👋");
      await say(ttsId, "Goodbye!");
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
