# Design

## Context

A child’s recorded outcome and its callback body come from different sources. Pi can also store a byte count instead of the arguments that Tool Views saw during execution.

## Goals / Non-Goals

Keep all card consumers on one attribution decision, including delayed context. No new history, inference from byte counts, replay reads or cooperation from a layout extension.

## Decisions

- Check terminal compatibility when accepting a receipt, including one held for its event. A conflicting delivery cannot replace a valid body. A correction to an earlier final result still invalidates that result. Partial text has no terminal outcome and must yield to completion, including failure.
- Match the executed file signature to the admitted request. Where Pi omitted arguments, the capture’s live input is a candidate only. Require the attributed card’s verified input and matching request before publication. Keep the existing lifetime, overlap, version and source checks.
- On a settled, uniquely routed child, a repeated call or result that the attribution step would ignore need not run branch resolution again. Keep layout changes, new deliveries and branch notifications independent. Compare against the accepted receipt, never the last attempted callback.
- Reuse a digest only if the new normalized payload matches the accepted projection and the projection retained every hashed field. A reused array is not proof. Retain no extra payload and pass a copy of metadata to mutable Native renderers. Opaque details and extended content keep the full comparison.

## Risks / Trade-offs

- A callback may arrive before its matching event. Pending and immediate delivery must use the same check.
- Direct and nested partial updates can repeat the same text on a fresh array. Equal content on screen does not make the arrays interchangeable for the next event. Replaying the visible update must not displace a pending result.
- A different input may have the same length. Only the existing live digest check admits omitted input. A fresh replay without this evidence keeps the ordinary fallback.

## When matching finishes before a card mounts

Pi can deliver the first renderer callback after turn reconciliation and file matching. At that point, two executions with the same patch but different surrounding lines look identical to the renderer. Waiting another tick cannot recover the missing information.

Match the selected material at settlement, using the saved direct result or the requested changes when no child receipt is available. Keep only matched coordinates and owned excerpts under the live context budget. Bind them to the indexed invocation revision, normalized request, target occurrence and ordered literal sides with their supplied coordinates. Line pairing and emphasis belong to the receiving card. Neither a path nor an ID proves identity. A later result can use a match only for hunks it actually presents; it cannot gain a result or a new diff from these observations.

Use the same admission check for cards already mounted, cards arriving during matching and later callbacks. Recheck the revision after asynchronous work. Replacement, branch rebuild, disposal or eviction revoke the handoff. A detached placement cannot receive Pi data. Unmatched sides and unavailable material retain their ordinary presentation. Release file storage after matching regardless of delivery; never read at mount, resize or replay.
