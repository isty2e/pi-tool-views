# Design

> Historical design. The [current preview contract](../../specs/tool-cards/spec.md#requirement-result-preview-and-expansion)
> and [resize sequence](../../../architecture/views/tool-cards.c4) supersede the
> whole-block highlighting, compressed storage and exact hidden-row counts below.

## Context

See [the proposal](proposal.md) and the `resizeSourcePreview` sequence in
[the card views](../../../architecture/views/tool-cards.c4).
Pi asks a component for rendered rows at a width. Its alternate-screen search
strips terminal sequences from those rows. A search can therefore visit every
result, even if the user never scrolls past the first screen.

Three costs occur at different times. The examples below are local Pi-Bolt
experiments with synthetic sessions (medians of three runs), not targets.

| Phase | Observation | Owner |
| --- | --- | --- |
| Session selection to first input echo at `--resume` startup | 2,400 calls: 1,307 ms with an empty transform cache, 106 ms on a second launch using the same directory | Host loader and extension imports |
| Reconstruct a transcript with `--session` and a warm cache | 9,600 calls, 400 checkpoints, no attached notices: Transcript UI 0.7.4 built 400 membership sets from 4,052,248 component references in 76 ms | Transcript UI |
| Search a restored session for the first time | 2,400 calls: 271 ms with mixed results, 755 ms with 288 long reads. In a separate instrumented long-read run, syntax highlighting through the first match took 566 ms, source layout 6 ms | Pi search and card rendering |

Measure an in-process `/resume` separately. On a warm 2,400-call session
with 100 checkpoints, the interval from selection to input echo averaged
74 ms standalone and 160 ms with Transcript UI 0.7.4 loaded first (two
runs each). Attaching cards mounted before `session_start` fixes missing
results independently of these timings.

## Goals / Non-Goals

**Goals:** Reduce what a card retains after a clipped source result has been
rendered. Keep the same styled terminal rows, hidden count, controls and
search positions as full layout followed by clipping. Reuse work on resize
when the retained data suffices.

**Non-Goals:** Change Pi's loader, search or history, depend on a transcript
extension, or change syntax highlighting, tool attribution, the inspector,
request-source caching, diffs or Native rendering. Reducing retained paint
does not remove the cost of the first syntax pass.

## Decisions

### Preserve the order of history, publication and display

The session index answers which declaration applied *before* each assistant
message. Advancing it over two successive suffixes must give the same answer
as advancing it once over their concatenation, including pending edits. This
law permits reuse of an unchanged branch prefix, not reordering checkpoints
and `context_edit` entries. Omitting and then restoring a checkpoint can
change later answers without changing the earlier cards. Rebase on branch
replacement. Neither a checkpoint count nor the latest summary identifies
the visible calls.

The runtime publishes permitted facts before display. A row may derive
layout from the current publication only. It must not consult session history,
replay a callback or borrow another placement's paint to fill a cache miss.
Inspection continues to use the supplied result, including hidden content.

### Keep one representation per result source block

`ToolViewRow.resultLines` owns the result cache, ordering, joins and final
clip. The source layout code in `text.ts` owns the choice between two forms:

- **Full:** the current prepared block. Use it for unlimited or expanded
  output, overlapping ends, or a hidden interval that already wraps.
- **Preview:** retain the styled logical lines at both ends, their original
  indices, widths and labels, and the original gutter and prefix information.
  The middle needs only its line count and greatest column width for reflow.
  If the middle has color escapes, keep compressed syntax paint for
  disclosure. Plain lines can come from the published source. Neither case
  retains an array of hidden lines, widths or prefixes.

Run the existing sanitization, whole-block highlighter and measurement first.
Splitting the input before highlighting would lose state across multiline
comments and strings. Compute the gutter from the entire block: a hidden
identifier can be wider than all visible labels. Derive both retained ends
from `PreviewEdges`, including one extra logical line at each join. Even a
zero-row preview may need the boundary lines while joining parts.

### Reflow the ends and prove the middle still fits

Reuse the preview only if both requested ends, including guards, are subsets
of the retained ends and the effective content width covers the maximum
hidden width. Apply the existing gutter rule on every request: if the gutter
does not fit, it disappears. Comparing outer widths alone is insufficient.

Every hidden logical line then contributes exactly one terminal row. Add
that count once. Rewrap retained lines with the normal ANSI-aware algorithm,
counting any newly hidden lines at their actual wrapped lengths. A visible
line can wrap without invalidating the middle. For example, a 128-line block
with a 12-row head preview retains 13 leading lines and the last line. Its
114 other lines need no strings for reflow while they fit.

Reassemble text, diffs, notices and receipts in their current order. Match
the actual source part, not its position among receipts that may disappear.
Only the final clip reserves space for the omission marker. For every setting
and width, clipping the joined full layout must give the same rows and count
as joining the retained ends and accounting for the skipped rows. Comparing
raw text alone would miss line numbers, join removal and search offsets.

### On a miss, promote once rather than evict on every resize

If a hidden line could wrap, the requested window reaches into the middle,
or the user expands the block, restore the full block. Keep it until normal
invalidation, even on collapse. A count at a single width cannot predict
word wrapping at the next width.

Re-highlighting on the first miss made a 38-column resize and search take
787 ms instead of 276 ms in a long-read trial. Store the highlighted middle
as a compressed JSON array of strings using Node's built-in raw deflate.
JSON preserves empty lines and unpaired UTF-16 surrogates. Copy the bytes
out of the compressor's allocation. Restore the lines and measure them
on demand, without running the highlighter again. Keep the full layout if
compression fails or the byte count reaches the number of UTF-16 code units
in the hidden lines. This conservative comparison ignores array and object
overhead. If decoding fails, prepare the current published source again,
as for plain text.

Both forms follow the existing facts, source part, numbering, palette and
host invalidation rules. Recheck the assembled body for changes to settlement,
diff visibility, limit and window. A failed highlight can supply the current
plain fallback, never a reusable entry. Suspension, replacement, withdrawal
and retirement invalidate access to the old result in either form.

### Keep first-search and startup improvements at their actual boundaries

- **Search:** Pi gives the renderer no separate search request. Guessing
  from width or timing could show unstyled text on screen. A future host
  interface could request searchable rows separately, but only if row text
  and positions agree with the stripped painted rows, including wrapping,
  preview markers and controls. Until then keep the normal render path.
- **Loader:** a temporary `.mjs` re-export cut the cold selection-to-input
  interval to 125 ms, but `/reload` kept the old imported implementation
  after an edit. Keep the TypeScript entry. Revisit a host transform cache
  only if it can reuse compilation while loading fresh module instances
  and detecting changes in imported sources and transform options.
- **Transcript reconstruction:** `CompactionAttachment.rebuild` in Transcript UI
  0.7.4 checks chat membership even with no notice to attach. In the
  400-checkpoint case, converting half the checkpoints to context edits
  reduced set builds to 200. Converting all left none; restoring them
  brought the count back to 400. Build the set on the first applicable
  placement per rebuild as a trial in that project, after incorporation.
  Do not reuse it across mutations or substitute the
  mounted tail for the ordered chat. Check notice removal, replacement,
  native fallback and reentrant changes in that project before adoption.

## Cost of retaining a preview

In local Pi-Bolt runs with 2,400 calls, the saving was concentrated in long
reads. The reference was the same working tree with full result preparations.
The same queries found the expected cards. These are medians of three
runs with warm package caches and a 110-column terminal. Heap is JavaScript
heap in MiB after forced collection, not process memory.

| Workload | Heap after search, full → preview | First search (ms) | Resize from 72 to 38 columns and search (ms) |
| --- | ---: | ---: | ---: |
| Mixed, short reads | 41.70 → 41.80 | 440 → 447 | 287 → 271 |
| 288 reads of 128 TypeScript lines | 50.49 → 45.45 | 1,228 → 1,199 | 371 → 398 |
| Same with a long Korean line at the preview boundary | 56.08 → 47.69 | 1,280 → 1,351 | 391 → 431 |

Resize timings include a 45 ms settling interval after redraw. In the
128-line case the first narrow resize promoted the previews: heap then
measured 52.08 → 51.59 MiB. Repeating the narrow resize and search took
363 → 361 ms. Returning to a tiny session after the third round trip left
8.85 → 8.99 MiB. There was no consistent first-search speedup.

In Node, disclosing all 288 blocks cost 2.5 → 14.4 ms (median of five runs).
Full rows, including color escapes, matched at 110 and 80 columns. In a
separate V8 heap snapshot of 32 clipped blocks, the retained ends no longer
kept the original highlighted buffers alive once the engine’s last regular
expression match was replaced.

The cache is a memory trade-off, not a startup optimization. With the mixed
fixture, the median interval from selection in `--resume` to the first typed
echo was 934 → 958 ms with empty transform caches and 77 → 82 ms on the
second launch (eight pairs). In-session `/resume` does not pay this loader
cost. Neither method changes which cards the host asks to render.

For `/resume` and `/reload`, compare both versions on the same history.
Check the final edit receipt and diff, a previous read by file name and its
actual text, match count and full-result control. This covered 9,600 calls
with 400 checkpoints standalone and 2,400 calls with 100 checkpoints in
both load orders with Transcript UI 0.7.4. The histories included half or
all checkpoints converted to `context_edit`, omission and restoration,
and a 24-call visible tail. For the tail, search within the remaining calls.
The SDK tests also revisit a shortened branch and return to its original tip.
