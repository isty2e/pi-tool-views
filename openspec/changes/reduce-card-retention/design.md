# Design

## Context

See proposal.md. A branch can reuse an ID, argument object or result message. A single invocation can also have several placements. Sharing by ID or deferring the observation itself would break replay.

## Goals / Non-Goals

Keep the same attribution, publication and disclosure behavior through corrections, independent placement detach, session changes and remounts. Reduce the cost of indexing and mounting without moving input capture to paint. Leave session storage, compaction policy and Pi’s media renderer alone.

## Decisions

- Store a single key until there is a second distinct member. Preserve insertion order and remove only the corrected result entry. A count cannot recover the remaining key, and a last-writer mapping would silently break ambiguity checks.
- Share the runtime’s services, keeping the Pi binding, native renderer and detach authority local to each placement. Use immutable initial visibility choices and replace only the selected invocation’s value on a toggle. Remember its initial value even if the user never toggled it: later defaults must not change it on remount.
- Reuse the first callback’s normalized arguments only for that observation of the same object. Reattach, refresh and subsequent callbacks still use their own evidence. Keep the existing preparation and attribution path. Only paint state can wait for rendering or inspection.
- Leave the renderer chain intact. In native replay Pi resolved a different renderer object on every lookup; caching by name would cross delegate boundaries.
- Keep the row itself eager. A replay trial with 9,600 unpainted cards retained 29.07 MiB. Sharing empty state and skipping empty hit regions reduced that to 27.89 MiB; a stand-in that kept the mount inputs and two component handles but could not paint still retained 27.28 MiB. The small additional saving does not justify a second lifecycle for inspection, redraw and external ownership. Let the existing placement record handle detach instead of retaining a closure per card.
- Preserve the live request when an incomplete first recording keeps only its byte count. A group can mount its children after execution. Keep a fingerprint with the pinned delivery, not another copy of the payload. Only a matching input on an independently attributed card can use that evidence. A byte count, a trace preview or a matching tool name alone cannot authorize interpretation. Revisions, disputes, branch departure and session retirement still invalidate live evidence.

## Risks / Trade-offs

- Lost or stale membership → check repeated registration and ambiguous-to-unique recovery after corrections.
- Shared state leaks between cards → exercise independent and shared placements, early attachment, mutation before paint and session retirement.
- A cheaper mount hides missing output → compare rendered content, including expanded grouped patches and images, alongside memory and interactive timings. Separate retained heap from process RSS. Measure the remaining cost before considering a whole-row proxy.
