// Wake-word detection for the interactive assistant.
//
// whisper-tiny is unreliable on short words and consistently mishears the
// "QVAC" brand name (as "kuvak", "kuvac", ...), so instead of requiring an
// exact match we normalize the transcript and accept the known mishearings and
// greeting variants. The assistant stays "asleep" until the wake phrase is heard.
//
// Exports:
//   normalizeText(text) -> lowercase, punctuation stripped, whitespace collapsed
//   containsWakeWord(transcript, wakeWord = "hey qvac") -> boolean
//   extractAfterWakeWord(transcript, wakeWord = "hey qvac") -> string | null
//     Returns the (normalized) tail of the utterance after the wake phrase, so
//     "hey QVAC, what time is it?" yields "what time is it" — or null when the
//     utterance contains only the wake phrase itself.
//
// Environment tuning: none (pass wakeWord explicitly).

export function normalizeText(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Known whisper-tiny mishearings for the tokens that matter. "quack" is a real
// English word, so it's deliberately excluded to avoid false wake-ups.
const ALIASES = {
  qvac: ["qvac", "kuvac", "kuvak", "kuvack", "cuvac", "cuvak", "kvac", "quvac"],
  hey: ["hey", "hi", "hello", "okay", "ok", "they", "day", "a", "eh", "yo"],
  hello: ["hello", "hey", "hi", "halo", "hollow", "hell o"],
  hi: ["hi", "hey", "a"],
  okay: ["okay", "ok", "oh k"],
  ok: ["ok", "okay", "oh", "a"],
};

function aliasSet(token) {
  return ALIASES[token] ?? [token];
}

// Word-boundary match only, so "qvac" as its own word wakes the assistant but
// the substring "quack" inside "quacking" does not.
function hasKeyWord(norm, keys) {
  return keys.some((k) => new RegExp(`\\b${k}\\b`).test(norm));
}

export function containsWakeWord(transcript, wakeWord = "hey qvac") {
  const norm = normalizeText(transcript);
  const wake = normalizeText(wakeWord);
  if (!norm || !wake) return false;

  // Exact phrase match with boundaries.
  if (new RegExp(`\\b${wake}\\b`).test(norm)) return true;

  // Expand the wake phrase into greeting + key token, e.g. "hey qvac".
  const parts = wake.split(" ");
  const key = parts[parts.length - 1];
  const greeting = parts.slice(0, -1).join(" ");

  const keys = aliasSet(key);
  const greetings = greeting ? aliasSet(greeting) : [""];

  for (const g of greetings) {
    for (const k of keys) {
      const phrase = `${g} ${k}`.trim();
      if (phrase && new RegExp(`\\b${phrase}\\b`).test(norm)) return true;
    }
  }

  // Fall back to the bare key token: whisper often drops the greeting word.
  return hasKeyWord(norm, keys);
}

export function extractAfterWakeWord(transcript, wakeWord = "hey qvac") {
  const norm = normalizeText(transcript);
  const wake = normalizeText(wakeWord);
  if (!norm || !wake) return null;

  const parts = wake.split(" ");
  const key = parts[parts.length - 1];
  const greeting = parts.slice(0, -1).join(" ");
  const keys = aliasSet(key);
  const greetings = greeting ? aliasSet(greeting) : [""];

  // Try the exact phrase, every greeting+alias combination, and finally the
  // bare key token (+aliases) so "qvac what is the weather" also extracts its
  // tail. Longest first means "hey kuvak" wins over "a qvac" / bare "qvac".
  const candidates = [wake, ...keys];
  for (const g of greetings) {
    for (const k of keys) {
      candidates.push(`${g} ${k}`.trim());
    }
  }
  candidates.sort((a, b) => b.length - a.length);

  for (const phrase of candidates) {
    const regex = new RegExp(`\\b${phrase}\\b`);
    const match = norm.match(regex);
    if (match) {
      const idx = match.index;
      const rest = norm.slice(idx + match[0].length).trim();
      return rest || null;
    }
  }
  return null;
}
