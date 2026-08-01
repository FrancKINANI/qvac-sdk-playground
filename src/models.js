// Shared model configuration and knowledge base for the QVAC examples.
//
// Both pipeline.js and assistant.js load the same 4 models with identical
// configs and ingest the same RAG documents. Centralizing them here avoids
// drift and makes it easy to swap models or add knowledge in one place.
import {
  loadModel,
  ragIngest,
  ragCloseWorkspace,
  WHISPER_TINY,
  GTE_LARGE_FP16,
  LLAMA_3_2_1B_INST_Q4_0,
  TTS_MULTILINGUAL_SUPERTONIC3_Q8_0,
} from "@qvac/sdk";

export const TTS_SAMPLE_RATE = 44_100;

export const RAG_WORKSPACE = "assistant";

export const RAG_DOCUMENTS = [
  "QVAC is Tether's open-source local-first AI SDK.",
  "QVAC Fabric is the underlying inference engine, a llama.cpp fork.",
  "QVAC runs models locally on-device without any cloud dependency.",
];

// Load the 4 models and ingest the RAG knowledge base.
// Returns { whisperId, embedId, llmId, ttsId, allIds }.
export async function loadAllModels() {
  const allIds = await Promise.all([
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

  const [whisperId, embedId, llmId, ttsId] = allIds;

  await ragIngest({
    modelId: embedId,
    workspace: RAG_WORKSPACE,
    documents: RAG_DOCUMENTS,
    chunk: false,
  });

  return { whisperId, embedId, llmId, ttsId, allIds };
}

// Close the RAG workspace and unload all models (best-effort).
export async function unloadAllModels({ embedId, allIds }) {
  // Close the RAG workspace before unloading the embeddings model to prevent
  // leaking index file handles or stale workspace data.
  try {
    await ragCloseWorkspace({ modelId: embedId, workspace: RAG_WORKSPACE });
  } catch (_) {}

  const { unloadModel } = await import("@qvac/sdk");
  await Promise.allSettled(allIds.map((modelId) => unloadModel({ modelId })));
}
