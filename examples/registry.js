// Inspect the QVAC model registry.
// Run this before hardcoding any model constant: it reports what is actually
// published on the P2P registry instead of trusting docs that may be outdated.
import { modelRegistryList, modelRegistrySearch } from "@qvac/sdk";

async function main() {
  console.log("=== Full registry (may be long) ===");
  const all = await modelRegistryList();
  console.log(`Total published models: ${all.length}`);

  // Group by type for readability
  const byType = {};
  for (const m of all) {
    const t = m.addon ?? m.modelType ?? "unknown";
    byType[t] = byType[t] || [];
    byType[t].push(m.name ?? m.registryPath ?? m);
  }
  for (const [type, names] of Object.entries(byType)) {
    console.log(`\n-- ${type} (${names.length}) --`);
    console.log(names.slice(0, 10)); // preview, avoids flooding the terminal
  }

  console.log("\n=== Targeted search: embedding models ===");
  const emb = await modelRegistrySearch({ modelType: "embeddings" });
  console.log(emb.slice(0, 10));
}

main().catch((err) => {
  console.error("❌ Registry error:", err);
  process.exit(1);
});
