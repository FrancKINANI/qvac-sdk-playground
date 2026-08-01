// Unit test for the VAD detector — no mic required.
//
// Builds synthetic audio: 1 s silence → 1.5 s 440 Hz tone → 1 s silence, feeds
// it through createVadDetector in 20 ms chunks, and asserts the captured
// utterance covers the tone (small pre-roll, silence tail) while excluding most
// of the surrounding silence.
//
// Run: node scripts/test-vad.js   (exits 0 on pass, 1 on fail)
import { createVadDetector } from "../src/vad.js";

const SAMPLE_RATE = 16_000;
const TONE_START_MS = 1000; // 1 s of silence first
const TONE_MS = 1500;       // 1.5 s of tone
const TONE_END_MS = TONE_START_MS + TONE_MS;

function buildAudio() {
  const samples = [];
  const amp = 8000;
  const freq = 440;
  const pushSilence = (ms) => {
    for (let i = 0; i < (SAMPLE_RATE * ms) / 1000; i++) samples.push(0);
  };
  const pushTone = (ms) => {
    for (let i = 0; i < (SAMPLE_RATE * ms) / 1000; i++) {
      samples.push(Math.round(amp * Math.sin((2 * Math.PI * freq * i) / SAMPLE_RATE)));
    }
  };
  pushSilence(TONE_START_MS);
  pushTone(TONE_MS);
  pushSilence(1000);
  return samples;
}

function toBytes(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], i * 2);
  return buf;
}

function runTest() {
  const detector = createVadDetector({ sampleRate: SAMPLE_RATE, threshold: 2000 });
  const bytes = toBytes(buildAudio());
  const chunk = 640; // 20 ms frame at 16 kHz mono 16-bit
  let status = null;
  for (let i = 0; i < bytes.length && !status; i += chunk) {
    status = detector.feed(bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }

  const captured = detector.capturedSamples();
  const durationMs = (captured.length / SAMPLE_RATE) * 1000;

  // Timings below are relative to the captured clip itself: the clip starts with
  // the ~60 ms pre-roll, then the tone (which was at 1000-2500 ms absolute), then
  // a ~900 ms silence tail. So onset should be right after the pre-roll and the
  // energy should persist through most of the clip.
  let onsetMs = -1;
  let endMs = -1;
  for (let i = 0; i < captured.length; i++) {
    if (Math.abs(captured[i]) > 2000) {
      if (onsetMs < 0) onsetMs = (i / SAMPLE_RATE) * 1000;
      endMs = (i / SAMPLE_RATE) * 1000;
    }
  }

  const checks = [
    ["capture finished (status = 'capture')", status === "capture"],
    ["captured non-empty audio", captured.length > 0],
    ["speech starts right after pre-roll: onset <= 120 ms", onsetMs >= 0 && onsetMs <= 120],
    ["energy persists through the tone: end >= 1300 ms", endMs >= 1300],
    ["clip length reasonable: 1.0-3.5 s", durationMs >= 1000 && durationMs <= 3500],
  ];

  let pass = true;
  for (const [label, ok] of checks) {
    console.log(`${ok ? "✅" : "❌"} ${label}`);
    if (!ok) pass = false;
  }
  console.log(`\ncaptured: ${durationMs.toFixed(0)} ms | onset @ ${onsetMs.toFixed(0)} ms | end @ ${endMs.toFixed(0)} ms`);
  return pass;
}

// Second scenario: pure silence must time out with an empty capture.
function runSilenceTest() {
  const detector = createVadDetector({ sampleRate: SAMPLE_RATE, threshold: 2000, listenMs: 500 });
  const bytes = toBytes(new Array(SAMPLE_RATE).fill(0)); // 1 s of silence, listen window 500 ms
  const chunk = 640;
  let status = null;
  for (let i = 0; i < bytes.length && !status; i += chunk) {
    status = detector.feed(bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  const ok = status === "timeout" && detector.capturedSamples().length === 0;
  console.log(`${ok ? "✅" : "❌"} pure silence -> timeout with empty capture`);
  return ok;
}

const pass = runTest() && runSilenceTest();
console.log(pass ? "\nVAD TEST PASSED" : "\nVAD TEST FAILED");
process.exit(pass ? 0 : 1);
