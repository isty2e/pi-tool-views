import { keyHint, keyText } from "@earendil-works/pi-coding-agent";
import { buildDiffPresentation } from "../../src/diff/index.ts";

export const keybindings = { keyText, keyHint };

// Replay tests compare whole frames across mounts. Keep the refinement budget independent of scheduling.
export const compareUnrefined: typeof buildDiffPresentation = (request, result, options) =>
  buildDiffPresentation(request, result, { ...options, timeoutMs: 0 });
