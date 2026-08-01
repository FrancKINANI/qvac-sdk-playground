// Text-to-Speech (TTS) with Supertonic 3.
// GGUF-based multilingual synthesis — no espeak-ng-data required.
// Language: set TTS_LANGUAGE (default "en"); override text with TTS_TEXT.
import fs from "node:fs";
import path from "node:path";
import { loadModel, textToSpeech, unloadModel, TTS_MULTILINGUAL_SUPERTONIC3_Q8_0 } from "@qvac/sdk";
import { SAMPLES_DIR } from "../src/paths.js";
import { samplesToWav } from "../src/wav.js";

const SAMPLE_RATE = 44100;

async function main() {
  const modelId = await loadModel({
    modelSrc: TTS_MULTILINGUAL_SUPERTONIC3_Q8_0,
    modelConfig: {
      ttsEngine: "supertonic",
      language: process.env.TTS_LANGUAGE || "en",
      voice: "F1",
      ttsSpeed: 1.05,
      ttsNumInferenceSteps: 5,
    },
  });

  console.time("synthesis");
  const result = textToSpeech({
    modelId,
    text: process.env.TTS_TEXT ?? "This is a QVAC SDK local test.",
    inputType: "text",
    stream: false,
  });
  const samples = await result.buffer; // Int16Array of PCM samples
  console.timeEnd("synthesis");

  fs.mkdirSync(SAMPLES_DIR, { recursive: true });
  const outputPath = path.join(SAMPLES_DIR, "output.wav");
  fs.writeFileSync(outputPath, samplesToWav(samples, SAMPLE_RATE));
  console.log(`Audio written to ${outputPath}`);

  await unloadModel({ modelId });
}

main().catch((err) => {
  console.error("❌ TTS error:", err);
  process.exit(1);
});
