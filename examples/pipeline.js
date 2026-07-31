// End-to-end pipeline: STT (Whisper) → contextual retrieval (embeddings/RAG)
// → generation (LLM) → TTS.
//
// Pedagogical goal: identify the dominant latency. It is usually model loading
// rather than inference itself — hence keeping models loaded in memory in a
// real app instead of load/unload per turn.
import fs from "node:fs";
import path from "node:path";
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
  TTS_PIPER_NORMAN_EN_US_ONNX_MEDIUM,
  TTS_PIPER_NORMAN_EN_US_ONNX_MEDIUM_CONFIG,
} from "@qvac/sdk";
import { ESPEAK_DATA_PATH, INPUT_AUDIO, SAMPLES_DIR } from "../src/paths.js";

async function main() {
  console.log("Loading the 4 models (once)...");
  const [whisperId, embedId, llmId, ttsId] = await Promise.all([
    loadModel({ modelSrc: WHISPER_TINY, modelType: "whisper" }),
    loadModel({ modelSrc: GTE_LARGE_FP16, modelType: "embeddings" }),
    loadModel({ modelSrc: LLAMA_3_2_1B_INST_Q4_0, modelType: "llm" }),
    loadModel({
      modelSrc: TTS_PIPER_NORMAN_EN_US_ONNX_MEDIUM,
      modelType: "tts",
      configSrc: TTS_PIPER_NORMAN_EN_US_ONNX_MEDIUM_CONFIG,
      eSpeakDataPath: ESPEAK_DATA_PATH,
      modelConfig: { language: "en" },
    }),
  ]);

  // Minimal knowledge base for RAG
  await ragIngest({
    modelId: embedId,
    workspace: "assistant",
    documents: [
      "QVAC is Tether's open-source local-first AI SDK.",
      "QVAC Fabric is the underlying inference engine, a llama.cpp fork.",
    ],
    chunk: false,
  });

  // 1. STT
  console.time("1_stt");
  const userText = await transcribe({ modelId: whisperId, audioChunk: INPUT_AUDIO });
  console.timeEnd("1_stt");
  console.log("User said:", userText);

  // 2. Contextual retrieval
  console.time("2_retrieval");
  const context = await ragSearch({ modelId: embedId, workspace: "assistant", query: userText, topK: 2 });
  console.timeEnd("2_retrieval");

  // 3. Retrieval-augmented generation
  const contextText = context.map((r) => r.text ?? r).join("\n");
  console.time("3_generation");
  const result = completion({
    modelId: llmId,
    history: [
      { role: "system", content: `Context:\n${contextText}` },
      { role: "user", content: userText },
    ],
    stream: false,
  });
  const answer = await result.text; // adapt to the actual returned shape (see logs)
  console.timeEnd("3_generation");
  console.log("Generated answer:", answer);

  // 4. TTS
  console.time("4_tts");
  const audio = await textToSpeech({ modelId: ttsId, text: answer, inputType: "text", stream: false }).buffer;
  console.timeEnd("4_tts");
  fs.mkdirSync(SAMPLES_DIR, { recursive: true });
  const outputPath = path.join(SAMPLES_DIR, "response.wav");
  fs.writeFileSync(outputPath, audio);
  console.log(`Answer audio written to ${outputPath}`);

  await Promise.all([
    unloadModel({ modelId: whisperId }),
    unloadModel({ modelId: embedId }),
    unloadModel({ modelId: llmId }),
    unloadModel({ modelId: ttsId }),
  ]);
}

main().catch((err) => {
  console.error("❌ Pipeline error:", err);
  process.exit(1);
});
