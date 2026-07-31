// Prepare a short test audio sample for the STT / pipeline examples.
//
// Takes any 16-bit PCM WAV (mono or stereo, any sample rate) and produces a
// trimmed, mono, 16 kHz version at samples/input.wav — the format the QVAC
// transcription examples expect. Keeps the committed sample small (~0.5 MB
// instead of several MB).
//
// Usage:
//   node scripts/prepare-sample.js <source.wav> [durationSeconds] [output.wav]
//
// Examples:
//   node scripts/prepare-sample.js ~/Desktop/recording.wav
//   node scripts/prepare-sample.js ~/Desktop/recording.wav 10
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");

const TARGET_RATE = 16_000; // Hz — Whisper's native input rate
const BITS_PER_SAMPLE = 16;

function parseArgs() {
  const args = process.argv.slice(2);
  const source = args[0];
  const duration = args[1] !== undefined ? Number(args[1]) : 15;
  const output = args[2] ?? path.join(ROOT, "samples", "input.wav");
  if (!source || !Number.isFinite(duration) || duration <= 0) {
    console.error("Usage: node scripts/prepare-sample.js <source.wav> [durationSeconds] [output.wav]");
    console.error("durationSeconds must be a positive number.");
    process.exit(1);
  }
  return { source, duration, output };
}

function readWav(buf) {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Not a RIFF/WAVE file");
  }
  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      data = { dataOffset: body, size };
    }
    offset = body + size + (size % 2); // chunks are word-aligned
  }
  if (!fmt || !data) throw new Error("Missing fmt or data chunk");
  if (fmt.audioFormat !== 1) throw new Error(`Unsupported audio format ${fmt.audioFormat} (only PCM)`);
  if (fmt.bitsPerSample !== 16) throw new Error(`Unsupported bit depth ${fmt.bitsPerSample} (only 16-bit PCM)`);
  return { fmt, data };
}

function sampleAt(buf, frameIndex, fmt, data) {
  const byte = data.dataOffset + frameIndex * fmt.channels * BITS_PER_SAMPLE / 8;
  if (fmt.channels === 1) return buf.readInt16LE(byte);
  let sum = 0;
  for (let c = 0; c < fmt.channels; c++) {
    sum += buf.readInt16LE(byte + c * BITS_PER_SAMPLE / 8);
  }
  return sum / fmt.channels; // downmix to mono
}

function toMono16k(buf, fmt, data, duration) {
  const framesPerChannel = Math.floor(data.size / (fmt.channels * BITS_PER_SAMPLE / 8));
  const framesWanted = Math.min(framesPerChannel, Math.round(duration * fmt.sampleRate));
  const targetFrames = Math.floor((framesWanted * TARGET_RATE) / fmt.sampleRate);
  if (targetFrames <= 0) throw new Error(`Audio is too short: ${framesPerChannel / fmt.sampleRate}s`);
  const ratio = fmt.sampleRate / TARGET_RATE;
  const out = Buffer.alloc(targetFrames * BITS_PER_SAMPLE / 8);
  for (let i = 0; i < targetFrames; i++) {
    const srcPos = i * ratio;
    const i0 = Math.floor(srcPos);
    const i1 = Math.min(i0 + 1, framesPerChannel - 1);
    const frac = srcPos - i0;
    const s0 = sampleAt(buf, i0, fmt, data);
    const s1 = sampleAt(buf, i1, fmt, data);
    const sample = s0 + (s1 - s0) * frac; // linear interpolation
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample))), i * 2);
  }
  return out;
}

function writeWav(file, pcm) {
  const byteRate = TARGET_RATE * BITS_PER_SAMPLE / 8;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(TARGET_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(BITS_PER_SAMPLE / 8, 32); // block align
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, pcm]));
}

function main() {
  const { source, duration, output } = parseArgs();
  const buf = fs.readFileSync(source);
  const { fmt, data } = readWav(buf);
  console.log(`Source:   ${source}`);
  console.log(`Format:   ${fmt.channels} ch, ${fmt.sampleRate} Hz, ${fmt.bitsPerSample}-bit PCM`);
  const pcm = toMono16k(buf, fmt, data, duration);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  writeWav(output, pcm);
  const seconds = pcm.length / (TARGET_RATE * BITS_PER_SAMPLE / 8);
  console.log(`Output:   ${output} (${seconds.toFixed(1)}s, mono ${TARGET_RATE / 1000} kHz, ${(pcm.length / 1024 / 1024).toFixed(2)} MB)`);
}

main();
