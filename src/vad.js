// Voice-activity detection (VAD) helper for the interactive assistant.
//
// Streams raw PCM (16 kHz, S16_LE, mono) from `arecord` and captures only the
// speech utterance — starting when the speaker starts and ending shortly after
// they stop — instead of a fixed recording window.
//
// Design:
//   - Audio is processed in 20 ms frames. A frame is "speech" when its RMS
//     energy exceeds an adaptive threshold: max(VAD_THRESHOLD, 3 × noise floor).
//   - Pre-roll: a short history is kept before the first speech frame so the
//     onset of a word is not clipped.
//   - The capture ends after VAD_SILENCE_MS of continuous silence, or after
//     VAD_MAX_MS (hard cap), or — if no speech ever starts — VAD_LISTEN_MS.
//
// Exports:
//   recordUtterance({ outputPath }) -> Promise<{ samples, reason }>
//     Runs arecord and writes the captured utterance to outputPath (a .wav).
//   createVadDetector(options) -> pure state machine (unit-testable, no mic).
//
// Environment tuning (all optional):
//   VAD_THRESHOLD   min RMS for speech          (default 800; floor adapts to noise)
//   VAD_SILENCE_MS  silence tail ending capture (default 900)
//   VAD_MAX_MS      hard cap per utterance      (default 15000)
//   VAD_LISTEN_MS   wait for speech before giving up (default 10000)
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { samplesToWav } from "./wav.js";

export const VAD_DEFAULTS = {
  sampleRate: 16_000,
  threshold: 800,
  silenceMs: 900,
  maxMs: 15_000,
  listenMs: 10_000,
};

const FRAME_MS = 20;

// Guard against bad env values (e.g. VAD_THRESHOLD=abc -> NaN would silently
// disable detection, since NaN comparisons are always false).
function toPositiveNumber(value, fallback) {
  const n = Number(value ?? fallback);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function createVadDetector(options = {}) {
  const sampleRate = options.sampleRate ?? VAD_DEFAULTS.sampleRate;
  const threshold = toPositiveNumber(options.threshold ?? process.env.VAD_THRESHOLD, VAD_DEFAULTS.threshold);
  const silenceMs = toPositiveNumber(options.silenceMs ?? process.env.VAD_SILENCE_MS, VAD_DEFAULTS.silenceMs);
  const maxMs = toPositiveNumber(options.maxMs ?? process.env.VAD_MAX_MS, VAD_DEFAULTS.maxMs);
  const listenMs = toPositiveNumber(options.listenMs ?? process.env.VAD_LISTEN_MS, VAD_DEFAULTS.listenMs);

  const frameSize = Math.round((sampleRate * FRAME_MS) / 1000); // samples per frame
  const silenceFrames = Math.max(1, Math.round(silenceMs / FRAME_MS));
  const maxFrames = Math.max(1, Math.round(maxMs / FRAME_MS));
  const listenFrames = Math.max(1, Math.round(listenMs / FRAME_MS));
  const preRollFrames = 3;

  let held = Buffer.alloc(0); // leftover bytes between feeds (partial frame)
  let pendingChunks = [];     // pre-roll history while idle (Int16Array chunks)
  let pendingLen = 0;         // total samples across pendingChunks
  let capturedChunks = [];    // utterance samples (Int16Array chunks)
  let capturedLen = 0;        // total samples across capturedChunks
  let noiseFloor = 0;
  let silenceRun = 0;
  let framesSeen = 0;
  let speaking = false;
  let done = false;

  const rms = (frame) => {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    return Math.sqrt(sum / frame.length);
  };

  const pushCaptured = (chunk) => {
    capturedChunks.push(chunk);
    capturedLen += chunk.length;
  };

  const processFrame = (frame) => {
    framesSeen++;
    const energy = rms(frame);
    const adaptive = Math.max(threshold, noiseFloor * 3);

    if (!speaking) {
      if (energy >= adaptive) {
        speaking = true;
        silenceRun = 0;
        // Flush the pre-roll into captured, then add the current frame.
        for (const chunk of pendingChunks) pushCaptured(chunk);
        pendingChunks = [];
        pendingLen = 0;
        pushCaptured(frame);
      } else {
        // Track the room noise floor only while idle so the threshold adapts.
        noiseFloor = noiseFloor === 0 ? energy : noiseFloor * 0.95 + energy * 0.05;
        pendingChunks.push(frame);
        pendingLen += frame.length;
        // Trim the pre-roll to at most preRollFrames worth of samples.
        const maxPending = frameSize * preRollFrames;
        while (pendingLen > maxPending && pendingChunks.length > 0) {
          pendingLen -= pendingChunks.shift().length;
        }
        if (framesSeen >= listenFrames) return "timeout";
      }
    } else {
      pushCaptured(frame);
      if (energy < adaptive) {
        if (++silenceRun >= silenceFrames) return "capture";
      } else {
        silenceRun = 0;
      }
    }

    if (capturedLen >= maxFrames * frameSize) return "capture";
    return null;
  };

  return {
    // Feed raw PCM bytes (any chunk size). Returns "capture" | "timeout" | null.
    feed(buffer) {
      if (done) return null;
      held = Buffer.concat([held, buffer]);
      const frameBytes = frameSize * 2;
      while (held.length >= frameBytes) {
        const frameBuf = held.subarray(0, frameBytes);
        held = held.subarray(frameBytes);
        
        // Safely copy the bytes to a newly allocated and aligned Int16Array
        const frame = new Int16Array(frameSize);
        Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).set(frameBuf);

        const status = processFrame(frame);
        if (status) {
          done = true;
          return status;
        }
      }
      return null;
    },
    capturedSamples() {
      if (capturedLen === 0) return new Int16Array(0);
      const result = new Int16Array(capturedLen);
      let offset = 0;
      for (const chunk of capturedChunks) {
        result.set(chunk, offset);
        offset += chunk.length;
      }
      return result;
    },
  };
}

// Record one utterance from the mic into outputPath (.wav).
// Resolves with { samples, reason: "capture" | "timeout" }.
export function recordUtterance({ outputPath, sampleRate = VAD_DEFAULTS.sampleRate } = {}) {
  return new Promise((resolve, reject) => {
    const detector = createVadDetector({ sampleRate });
    const child = spawn("arecord", [
      "-f", "S16_LE",
      "-r", String(sampleRate),
      "-c", "1",
      "-t", "raw", // stream raw PCM on stdout instead of writing a file
      "-q",
    ]);

    let settled = false;
    // Safety net: the VAD timeout counts frames, so if arecord emits zero bytes
    // (e.g. a hung device) nothing would ever settle the promise. Kill it after
    // the listen window plus a small slack and report a timeout.
    const listenMs = toPositiveNumber(process.env.VAD_LISTEN_MS, VAD_DEFAULTS.listenMs);
    const safetyTimer = setTimeout(() => finish("timeout"), listenMs + 5000);

    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(safetyTimer);
      child.kill("SIGTERM"); // stop recording, the utterance is captured
      const samples = detector.capturedSamples();
      if (status === "capture" && samples.length > 0) {
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });
        fs.writeFileSync(outputPath, samplesToWav(samples, sampleRate));
        resolve({ samples, reason: "capture" });
      } else {
        resolve({ samples: new Int16Array(0), reason: "timeout" });
      }
    };

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(safetyTimer);
      let errMsg = err.message;
      if (err.code === "ENOENT") {
        errMsg = `arecord binary not found. Please install 'alsa-utils' (e.g. 'sudo apt install alsa-utils' on Debian/Ubuntu)`;
      }
      reject(new Error(`arecord failed to start: ${errMsg}`));
    });
    child.stdout.on("data", (chunk) => {
      const status = detector.feed(chunk);
      if (status) finish(status);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(safetyTimer);
      if (code !== 0) reject(new Error(`arecord exited with code ${code}`));
      else resolve({ samples: new Int16Array(0), reason: "timeout" });
    });
  });
}
