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
import { spawn } from "node:child_process";
import {
  transcribe,
  ragSearch,
  completion,
  textToSpeech,
} from "@qvac/sdk";
import { SAMPLES_DIR, INPUT_AUDIO } from "../src/paths.js";
import { samplesToWav } from "../src/wav.js";
import { recordUtterance } from "../src/vad.js";
import { containsWakeWord, extractAfterWakeWord } from "../src/wakeword.js";
import { loadAllModels, unloadAllModels, TTS_SAMPLE_RATE, RAG_WORKSPACE } from "../src/models.js";

const RESPONSE_PATH = path.join(SAMPLES_DIR, "response.wav");
const MAX_TURNS = Number(process.env.MAX_TURNS ?? 0);
const INPUT_FILE = process.env.INPUT_FILE ?? "";
const NO_PLAY = process.env.NO_PLAY === "1";
const WAKE_WORD = (process.env.WAKE_WORD ?? "hey qvac").trim(); // "" disables the wake gate
const WAKE_ACK = (process.env.WAKE_ACK ?? "Yes? How can I help?").trim(); // "" = silent ack
const STOP_WORDS = new Set(["exit", "quit", "goodbye", "good bye", "stop", "bye"]);
const MAX_HISTORY = 8; // keep the conversation window bounded (must be even for role pairs)

const colors = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
};

let models = null;

async function cleanupModels() {
  if (models) {
    console.log(`\n${colors.dim}🧹 Unloading models...${colors.reset}`);
    await unloadAllModels(models);
    models = null;
  }
}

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
async function prepareInput(prompt = `${colors.dim}🎙️  Listening — speak now (VAD stops when you pause)...${colors.reset}`) {
  if (INPUT_FILE) {
    fs.copyFileSync(INPUT_FILE, INPUT_AUDIO);
    console.log(`${colors.dim}📂 Using input file ${INPUT_FILE} (no mic).${colors.reset}`);
    return true;
  }
  process.stdout.write(prompt + "\n");
  const { reason } = await recordUtterance({ outputPath: INPUT_AUDIO });
  if (reason !== "capture") {
    console.log(`${colors.dim}(I didn't catch any speech — let me listen again.)${colors.reset}`);
    return false;
  }
  return true;
}

function playAnswer() {
  if (NO_PLAY) return Promise.resolve();
  console.log(`${colors.dim}🔊 Playing answer...${colors.reset}`);
  return new Promise((resolve) => {
    const child = spawn("aplay", ["-q", RESPONSE_PATH]);

    child.on("error", (err) => {
      let errMsg = err.message;
      if (err.code === "ENOENT") {
        errMsg = "aplay binary not found (please install 'alsa-utils')";
      }
      console.warn(`${colors.yellow}⚠️  aplay could not be started: ${errMsg}. Answer saved at ${RESPONSE_PATH}${colors.reset}`);
      resolve();
    });

    child.on("close", (code) => {
      if (code !== 0) {
        console.warn(`${colors.yellow}⚠️  aplay exited with code ${code}. Answer saved at ${RESPONSE_PATH}${colors.reset}`);
      }
      resolve();
    });
  });
}

async function say(modelId, text) {
  const samples = await textToSpeech({ modelId, text, inputType: "text", stream: false }).buffer;
  fs.mkdirSync(SAMPLES_DIR, { recursive: true });
  fs.writeFileSync(RESPONSE_PATH, samplesToWav(samples, TTS_SAMPLE_RATE));
  await playAnswer();
}

async function main() {
  // Fail fast if INPUT_FILE is set but doesn't exist — before the multi-minute
  // model loading, so the developer doesn't waste time waiting for nothing.
  if (INPUT_FILE && !fs.existsSync(INPUT_FILE)) {
    throw new Error(`INPUT_FILE not found: ${INPUT_FILE}`);
  }

  console.log(`\n${colors.cyan}🤖 QVAC Assistant${colors.reset}`);
  console.log(`${colors.dim}${"=".repeat(52)}${colors.reset}`);
  console.log(`${colors.dim}Loading 4 models (they stay in memory for the session)...${colors.reset}`);
  
  models = await loadAllModels();
  const { whisperId, embedId, llmId, ttsId } = models;

  // Record + transcribe one utterance with VAD. Returns the trimmed text, or
  // null if nothing intelligible was heard.
  const listenOnce = async (prompt) => {
    if (!(await prepareInput(prompt))) return null;
    const text = (await transcribe({ modelId: whisperId, audioChunk: INPUT_AUDIO })).trim();
    if (!isMeaningful(text)) {
      console.log(`${colors.dim}(I couldn't hear any meaningful speech — let me listen again.)${colors.reset}`);
      return null;
    }
    console.log(`\n${colors.green}👤 You:${colors.reset} ${text}`);
    return text;
  };

  const sayGoodbye = async () => {
    console.log(`\n${colors.cyan}🤖 QVAC:${colors.reset} Goodbye! 👋`);
    await say(ttsId, "Goodbye!");
  };

  const history = [];
  let turn = 0;

  while (true) {
    turn++;
    if (MAX_TURNS > 0 && turn > MAX_TURNS) {
      console.log(`\n${colors.dim}Reached MAX_TURNS=${MAX_TURNS} — ending the session.${colors.reset}`);
      break;
    }
    console.log(`\n${colors.dim}${"-".repeat(52)}`);
    console.log(`[Turn ${turn}] Say "exit", "quit", "goodbye" or "stop" to end.${colors.reset}\n`);

    // 0. Wake-word gate (optional): stay asleep until the user says the wake
    // phrase. Skipped in headless mode (INPUT_FILE) — no wake word needed there.
    let userText = null;
    let stopping = false;
    if (WAKE_WORD && !INPUT_FILE) {
      while (true) {
        const heard = await listenOnce(`${colors.dim}💤 Listening for the wake word "${WAKE_WORD}"...${colors.reset}`);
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
            console.log(`${colors.yellow}✅ Wake word heard — continuing with: ${userText}${colors.reset}`);
          } else {
            console.log(`${colors.yellow}✅ Wake word heard — go ahead.${colors.reset}`);
            if (WAKE_ACK) await say(ttsId, WAKE_ACK); // spoken acknowledgment
          }
          break;
        }
        console.log(`${colors.dim}(didn't hear "${WAKE_WORD}" — listening again...)${colors.reset}`);
      }
      if (stopping) break;
    }

    // 1. STT — the actual question (unless the wake utterance already had one)
    if (userText === null) {
      userText = await listenOnce(`${colors.dim}🎙️  Listening for your question...${colors.reset}`);
      if (userText === null) continue;
    }
    if (isStopWord(userText)) {
      await sayGoodbye();
      break;
    }

    // 2. Contextual retrieval
    console.log(`${colors.dim}🔍 Searching memory...${colors.reset}`);
    const context = await ragSearch({ modelId: embedId, workspace: RAG_WORKSPACE, query: userText, topK: 2 });
    const contextText = context.map((r) => r.content ?? r.text ?? "").filter(Boolean).join("\n");

    // 3. Retrieval-augmented generation, with the conversation so far
    console.log(`${colors.dim}🧠 Thinking...${colors.reset}`);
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
    
    console.log(`\n${colors.cyan}🤖 QVAC:${colors.reset} ${answer}`);

    // 4. TTS + playback
    await say(ttsId, answer);

    history.push({ role: "user", content: userText }, { role: "assistant", content: answer });
    // Truncate to MAX_HISTORY entries, rounding down to an even number so we
    // never split a user/assistant pair (which would confuse the LLM).
    const keep = MAX_HISTORY - (MAX_HISTORY % 2);
    if (history.length > keep) history.splice(0, history.length - keep);
  }

  // Best-effort teardown: unloads race with the worker shutting down and may
  // throw WORKER_SHUTDOWN — the session is already over, so don't fail.
  await cleanupModels();
}

// Let Ctrl+C end the session cleanly instead of dumping a stack trace.
process.on("SIGINT", async () => {
  console.log(`\n\n${colors.dim}Interrupted — cleaning up...${colors.reset}`);
  try {
    await cleanupModels();
  } catch (e) {}
  console.log(`\n${colors.cyan}🤖 QVAC:${colors.reset} Goodbye! 👋`);
  process.exit(0);
});

main().catch((err) => {
  console.error(`\n${colors.yellow}❌ Assistant error:${colors.reset}`, err);
  process.exit(1);
});

