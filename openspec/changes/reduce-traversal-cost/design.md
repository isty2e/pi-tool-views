# Design

## Context

On first use, a direct snapshot supplies its projection and plan to all its
placements. Other frames build plans at the row. Both routes use the same
comparison code. Neither the host call ID nor the displayed text identifies a
publication. See the [proposal](proposal.md) for the workload.

## Goals / Non-Goals

Preserve the tool-cards and card-composition contracts. Keep the same ordered
lines, labels, endings, UTF-16 spans, coarse fallback and source selection.
Reduce work and retained state without limiting history, invalidating a card
on scroll, or caching by tool ID, path, width or content across publications.
No change to the branch index, recovery or file reads.

## Decisions

### Reuse the answer to a comparison, not the input

Line matching still decides which two cells correspond. Only then can the
emphasis calculation consider the preceding successful comparison in that
block. The pinned diff algorithm consumes a common prefix first and then uses
token equality to choose its path. Once two pairs have consumed the same
number of equal leading tokens, a single bijection on the two remaining
streams preserves every subsequent comparison, including ties. Matching
lengths on each side and one UTF-16 unit per token preserve the offsets.
Thus only the two read-only span lists can be shared. A line retains its
own text, location and ending.

Use the existing ASCII grapheme case, excluding CRLF. Check both directions
of the mapping across both tails with fixed space. Do not trim a common
suffix: an earlier occurrence may win. Fall back to the regular comparison
for all other inputs, including Unicode and non-bijective mappings. A
block-local witness avoids retaining input history or a table of keys.

The same budget covers matching and refinement. Charge the full pair on a
hit and check the remaining time. A prior success under that budget already
met the edit-distance limit. Never reuse coarse or expired work. As before,
wall time can affect which refinements finish before the deadline.

### Keep unused state out of ordinary cards

Diff composition can pass the immutable projected parts through as context
when there is no change material to consume. Keep the plan itself local:
observations depend on plan identity. Preserve option validation, renames,
compound requests, inline changes and application reports. Allocate inline
storage and Native state only where used. Keep the lifetimes of direct
snapshots, row-local choices, syntax and theme invalidation unchanged.
Prefer this to evicting painted cards, which would repeat projection and
highlighting on resize, inspection and subsequent search.

### Keep source paint separate from the preview window

Long reads still need the complete syntax flow and exact column widths for
resize and disclosure. Retain the highlighted strings and their widths in
parallel, indexed by logical line. Paint a number only for a line the window
can use. A separate object and a prefix field for every hidden line are
unnecessary. Dropping the syntax or remeasuring every line at each narrow
width would trade retained memory for repeated work.

A preview needs the head, tail or both, plus the total number of wrapped
rows. Split the row limit between the selected ends and keep one extra
logical line at each boundary for joins. Each logical line produces at
least one row. Count the skipped middle after wrapping. Only the final clip
reserves a row for the omission marker. Changing the window, budget or
width can reuse the syntax, but never a clipped body for the wrong window.

## Risks / Trade-offs

- A false match can shift emphasis. Compare with independent refinements and
  the previous build, including repeated tokens, collisions, Unicode, CRLF,
  exhausted budgets and distinct line metadata.
- Irregular edits pay for a failed check. Measure both repetitive and varied
  pairs. Compare traversal with the deferred version on identical input and
  sizes, checking rendered output and post-GC heap as well as time.
- Exercise checkpoint-heavy histories before, during and after conversion to
  context edits. Test live, restored and composed paths on the supported SDKs.
