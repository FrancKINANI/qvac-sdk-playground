// Speech-to-Text (STT) with Whisper.
// Prerequisite: place a short audio file (ideally mono 16kHz WAV) at ./samples/input.wav
import { loadModel, transcribe, unloadModel, WHISPER_TINY } from "@qvac/sdk";
import { INPUT_AUDIO } from "../src/paths.js";

async function main() {
  console.time("model_load");
  const modelId = await loadModel({
    modelSrc: WHISPER_TINY,
    modelType: "whisper",
    onProgress: (p) => process.stdout.write(`\rloading: ${JSON.stringify(p)}`),
  });
  console.timeEnd("model_load");

  console.time("transcription");
  const text = await transcribe({
    modelId,
    audioChunk: INPUT_AUDIO,
  });
  console.timeEnd("transcription");

  console.log("\nTranscription:", text);

  await unloadModel({ modelId });
}

main().catch((err) => {
  console.error("❌ STT error:", err);
  process.exit(1);
});
