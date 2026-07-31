// LLM text generation, streamed to observe per-token latency.
import { loadModel, completion, unloadModel, LLAMA_3_2_1B_INST_Q4_0 } from "@qvac/sdk";

async function main() {
  console.time("model_load");
  const modelId = await loadModel({
    modelSrc: LLAMA_3_2_1B_INST_Q4_0,
    modelType: "llm",
    modelConfig: { ctx_size: 2048 },
  });
  console.timeEnd("model_load");

  const history = [
    {
      role: "user",
      content: "In one sentence, explain what ternary quantization is.",
    },
  ];

  console.time("total_generation");
  const result = completion({ modelId, history, stream: true });
  process.stdout.write("Answer: ");
  for await (const token of result.tokenStream) {
    process.stdout.write(token);
  }
  console.log();
  console.timeEnd("total_generation");

  await unloadModel({ modelId });
}

main().catch((err) => {
  console.error("❌ Generation error:", err);
  process.exit(1);
});
