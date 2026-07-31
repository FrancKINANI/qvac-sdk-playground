// Embeddings + minimal RAG.
// Shows what ragIngest/ragSearch do internally: chunking, local vector
// indexing, and similarity search over a small set of documents.
import {
  loadModel,
  ragIngest,
  ragSearch,
  ragCloseWorkspace,
  unloadModel,
  GTE_LARGE_FP16,
} from "@qvac/sdk";

async function main() {
  const modelId = await loadModel({
    modelSrc: GTE_LARGE_FP16,
    modelType: "embeddings",
  });

  const documents = [
    "Franck's SAR pipeline uses YOLOv8n quantized to INT8.",
    "QVAC Fabric is based on a llama.cpp fork named qvac-fabric-llm.cpp.",
    "BitNet uses ternary weights to reduce memory usage.",
    "Ghost ship detection relies on AIS data from GFW.",
  ];

  console.time("ingestion");
  await ragIngest({
    modelId,
    workspace: "test-lab",
    documents,
    chunk: false, // documents are already short; set to true for long texts
  });
  console.timeEnd("ingestion");

  const query = "How does QVAC reduce model size?";
  console.time("search");
  const results = await ragSearch({
    modelId,
    workspace: "test-lab",
    query,
    topK: 2,
  });
  console.timeEnd("search");

  console.log(`\nQuery: "${query}"`);
  console.log("Closest results:", results);

  await ragCloseWorkspace({ modelId, workspace: "test-lab" });
  await unloadModel({ modelId });
}

main().catch((err) => {
  console.error("❌ Embeddings/RAG error:", err);
  process.exit(1);
});
