// Shared path helpers.
// Scripts live in ./scripts and assets in ./samples, so resolve everything
// relative to the project root instead of the current working directory.
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export const PROJECT_ROOT = path.resolve(here, "..");
export const SAMPLES_DIR = path.join(PROJECT_ROOT, "samples");
export const INPUT_AUDIO = path.join(SAMPLES_DIR, "input.wav");
export const ESPEAK_DATA_PATH =
  process.env.ESPEAK_DATA_PATH ?? path.join(PROJECT_ROOT, "espeak-ng-data");
