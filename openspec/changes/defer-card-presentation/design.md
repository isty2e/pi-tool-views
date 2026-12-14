# Design

## Context

In a 2,400-call replay, Pi-Bolt 1.4.9 mounted every card but painted only 21 on the first fullscreen frame. Its regular mode and both modes of Pi 1.10.0 painted all 2,400. Deferring presentation saves first-frame work only for cards the host skips.

Before this change, Tool Views prepared all 2,400 cards at mount and revisited each on seven steps of an unrelated turn. [Tool cards](../../specs/tool-cards/spec.md) and [composition](../../specs/card-composition/spec.md) govern what each placement may show.

## Goals / Non-Goals

Keep ownership current between paints. Make initial projection work follow demand and ordinary dispatch follow affected calls. Avoid keeping duplicate evidence. Do not change the host protocol, infer identity from content, persist private data or impose a history cutoff.

## Decisions

- **Capture now, interpret on demand.** Snapshot normalized input, declaration, eligibility and saved result when the runtime publishes direct evidence. A weak cache keyed by the indexed occurrence shares that snapshot between placements. Only readers and live file preparation need projections. Never defer a branch lookup or read a mutable host object during paint. The row drops the handle on replacement, withdrawal or retirement.
- **Separate saved direct placements from other recipients.** Once pinned, the direct result supersedes deliveries. The index reports changed result routes and child IDs, including duplicate results and parent rechecks. Live children can introduce a reference collision before a write. Revisit matching IDs as well as all unresolved and child placements. A branch rebuild or failure affects everyone. Publish all affected frames before invalidating any. IDs narrow dispatch; only continuity and attribution decide ownership.
- **Keep negative evidence exact.** A partial event has no duration. Its aggregate fingerprint already represents every possible match. Terminal observations still need to distinguish different known durations. Deleting old entries on a timer, at agent end or by count could admit a stale copy after ID reuse.
- **Follow Pi’s request prefix.** Keep the latest checkpoint and subsequent declaration sources. A context edit can suppress a checkpoint without restoring an older one. Replacing text cancels a prior omission. Retain forward edits only for possible future sources. A converted history with edits instead of checkpoint entries is projected from the entries actually present. Keep Pi’s resolved tool list rather than a second name index per checkpoint. The first lookup for a name scans the list. Cache declarations only for tools used, and invalidate them on removal or reannouncement.

## Risks / Trade-offs

- A branch may depart and return without an intervening paint. Revalidate eagerly on branch changes, including failure and recovery. Never use the last rendered frame as evidence.
- A display or inspector that visits every card still pays for every presentation. Measure both initial and full traversal; compare output under the same host, session and widths.
- Distinct late-copy fingerprints still grow with the number of distinct samples. Preserve the reload handoff and use weak identities rather than retaining result bodies.
- Checkpoint reuse, omitted declarations and parent corrections can change what a later call may show. Compare direct and nested requests with Pi’s own prefix projection on append, fresh load and branch changes.

## Migration Plan

Change the internal cache and callers together, then narrow dispatch and compact retained evidence. Update the [architecture model](../../../architecture/model/tool-cards.c4) with the code. No stored session or settings migration is needed.
