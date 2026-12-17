# Design

## Context

Direct presentations reuse the projection compiled from a declaration and the invocation name. Preparing recorded activity and painting a child each bypass that lookup. Separately, Pi's Bash grammar tries to recognize a function at each character of a long word. On both supported hosts a single 8 KiB literal can cost over 40 ms to color; many short words of the same total size take less than a millisecond.

## Goals / Non-Goals

Reduce first-use work while preserving the [card](../../specs/tool-cards/spec.md) and [composition](../../specs/card-composition/spec.md) contracts. Preserve the complete text, Pi syntax colors, controls and timing of presentation updates. No cross-extension or process-wide cache, alternate shell parser, saved-state change or latency guarantee.

## Decisions

- Let call preparation serve the same lazy projection to the direct request, the recorded activity list and attributed child rows. Use the existing weak entry per normalized declaration, checking the invocation name as well. The branch index owns each normalized copy and replaces it on reannouncement. A name alone cannot distinguish different declarations across a session. Keep the runtime reset boundary and compile missing declarations without retaining names.
- Apply the projection separately to each request, trace and delivery. Sharing a child request with an activity item would conflate different evidence, including omissions and later results. Consumer snapshots do not have the index's ownership guarantee: compile them independently even if the consumer supplies the same object again.
- In a single line of literal Bash words and simple path punctuation, a very long whitespace-delimited ASCII word cannot be a keyword or change the surrounding syntax. Ask Pi to color the line with a short non-keyword in each such position and expand the words in order inside the resulting styles. Restrict this to plain lines, never substitutions, quoted text, here-documents or other syntax. Use the original highlighter on a collision or any restoration mismatch. Do not strip colors, shorten what the user sees, or change the source retained for inspection.

## Risks / Trade-offs

- Stale interpretation after a branch switch or changed declaration → test reuse, replacement, reset and consumer updates, including multiple names and different child outcomes.
- Pi versions style plain spans differently → compare raw ANSI against full-source Pi output, including several words and unchanged complex commands. Keep the optimization only for equivalent output.
- Work moved into setup or repaint → measure initial preparation, expansion and redraw separately against the same unoptimized inputs on both Pi versions.
