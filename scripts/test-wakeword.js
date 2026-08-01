// Unit tests for wake-word detection — no mic or SDK required.
//
// Run: node scripts/test-wakeword.js   (exits 0 on pass, 1 on fail)
import { containsWakeWord, extractAfterWakeWord } from "../src/wakeword.js";

const WAKE = "hey qvac";

const containsCases = [
  ["exact phrase", "hey QVAC", WAKE, true],
  ["with punctuation", "Hey, QVAC!", WAKE, true],
  ["misheard brand (kuvak)", "hey kuvak", WAKE, true],
  ["misheard greeting + brand", "they kuvac", WAKE, true],
  ["greeting variant", "hello qvac", WAKE, true],
  ["standalone key token", "qvac", WAKE, true],
  ["wake word inside a question", "hey qvac what time is it", WAKE, true],
  ["wrong assistant name", "hey google", WAKE, false],
  ["unrelated speech", "what is the weather today", WAKE, false],
  ["duck quack does NOT wake (word boundary)", "the duck says quack quack", WAKE, false],
  ["'quacking' does NOT wake (substring)", "i heard something quacking", WAKE, false],
  ["empty input", "", WAKE, false],
  ["single-token wake word", "qvac sdk", "qvac", true],
  ["explicit empty wake word", "hey qvac", "", false],
];

const extractCases = [
  ["wake + question tail", "hey qvac what time is it", WAKE, "what time is it"],
  ["wake only, no tail", "hey qvac", WAKE, null],
  ["misheard wake + tail", "hey kuvak what is qvac", WAKE, "what is qvac"],
  ["bare key + tail", "qvac what is the weather", WAKE, "what is the weather"],
  ["bare key only", "qvac", WAKE, null],
  ["unrelated speech", "what is the weather", WAKE, null],
];

let pass = true;
for (const [label, input, wake, expected] of containsCases) {
  const got = containsWakeWord(input, wake);
  const ok = got === expected;
  console.log(`${ok ? "✅" : "❌"} [contains] ${label}: '${input}' -> ${got} (expected ${expected})`);
  if (!ok) pass = false;
}
for (const [label, input, wake, expected] of extractCases) {
  const got = extractAfterWakeWord(input, wake);
  const ok = got === expected;
  console.log(`${ok ? "✅" : "❌"} [extract]  ${label}: '${input}' -> ${JSON.stringify(got)} (expected ${JSON.stringify(expected)})`);
  if (!ok) pass = false;
}
console.log(pass ? "\nWAKE-WORD TEST PASSED" : "\nWAKE-WORD TEST FAILED");
process.exit(pass ? 0 : 1);
