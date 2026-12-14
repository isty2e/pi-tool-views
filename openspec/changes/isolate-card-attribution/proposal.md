# Proposal

## Why

Pi can route a nested tool’s result to a waiting direct card with the same ID,
even when no nested card exists. After a restart a host that copies arguments
can show a child’s request beside the direct call’s saved result.

## What Changes

- Keep a card attached to one invocation across redraws and source updates.
- Check the delivery separately. Reject misrouted arguments, output, status and
  timing even if the invocation itself is known.
- Keep direct cards independent of child placement. When the host copies
  arguments or omits parent information, keep the facts that still have a
  reliable source without guessing which call supplied the rest.
- Distinguish a new parent’s first result from a revision of an existing one.
  Preserve unrelated cards and prevent a repaint from restoring withdrawn data.
- Apply the decision to the whole card, including Native renderers, inspection
  and local file context.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `tool-cards`: isolate invocation and result ownership across ID reuse,
  overlapping calls, parent revisions and replay.

## Impact

The proposed host adapter and display row target standalone Pi (1.4.0 and
1.10.0) and Pi-Bolt. On PiG, the same rules apply to the evidence its bridge
delivers. The [design](design.md) describes what survives a copy and when
only a general view is possible.

The change requires no changes to the host, other
extensions, the [parts API](../../specs/card-composition/spec.md), tool
execution, stored sessions or runtime dependencies.

See the [proposed requirements](specs/tool-cards/spec.md).
