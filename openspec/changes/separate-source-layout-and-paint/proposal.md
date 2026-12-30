# Proposal

> This proposal describes the earlier source cache. See the [current preview contract](../../specs/tool-cards/spec.md#requirement-result-preview-and-expansion).

## Why

Searching a long session can render thousands of tool cards, including reads
whose previews show only a few lines. Each card can keep the entire highlighted
result long after the search, even when the hidden lines only contribute a count.

## What Changes

- Separate the rows a source preview can display from the information needed
  to count its hidden rows on resize. Keep whole-block syntax highlighting.
- Reuse a compact preview only where it produces exactly the same rows as
  laying out the full result and then clipping it. Preserve full disclosure,
  inspection, settings changes and recovery from failed highlighting.
- Compare memory after search with the cost of the first search, a narrower
  resize and expansion. Measure session loading and transcript reconstruction
  separately so that a gain in one phase cannot mask a regression in another.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. The tool card and card composition requirements stay unchanged.

## Impact

Only result source layout in `src/display/text.ts`, the per-card result cache
in `src/display/row.ts`, and their tests change. No new API, third-party
package, setting, loader or session format. The session attachment fix belongs to
`isolate-card-attribution`. Pi and Transcript UI are comparison hosts, not
implementation targets.
