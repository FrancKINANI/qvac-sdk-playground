// Text-to-Speech (TTS) with Piper.
// Note: requires eSpeakDataPath configured (Piper engine dependency for
// phonemization). Check the exact path in the QVAC install docs for your platform.
import fs from "node:fs";
import path from "node:path";
import {
  loadModel,
  textToSpeech,
  unloadModel,
  TTS_PIPER_NORMAN_EN_US_ONNX_MEDIUM,
  TTS_PIPER_NORMAN_EN_US_ONNX_MEDIUM_CONFIG,
} from "@qvac/sdk";
import { ESPEAK_DATA_PATH, SAMPLES_DIR } from "../src/paths.js";

async function main() {
  const modelId = await loadModel({
    modelSrc: TTS_PIPER_NORMAN_EN_US_ONNX_MEDIUM,
    modelType: "tts",
    configSrc: TTS_PIPER_NORMAN_EN_US_ONNX_MEDIUM_CONFIG,
    eSpeakDataPath: ESPEAK_DATA_PATH,
    modelConfig: { language: "en" },
  });

  console.time("synthesis");
  const result = textToSpeech({
    modelId,
    text: "This is a QVAC SDK local test.",
    inputType: "text",
    stream: false,
  });
  const audioBuffer = await result.buffer;
  console.timeEnd("synthesis");

  fs.mkdirSync(SAMPLES_DIR, { recursive: true });
  const outputPath = path.join(SAMPLES_DIR, "output.wav");
  fs.writeFileSync(outputPath, audioBuffer);
  console.log(`Audio written to ${outputPath}`);

  await unloadModel({ modelId });
}

main().catch((err) => {
  console.error("❌ TTS error:", err);
  process.exit(1);
});
