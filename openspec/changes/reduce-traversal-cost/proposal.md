## Why

A [full traversal](../defer-card-presentation/design.md#context) can happen on
the first frame or when the user searches the transcript. In a 2,400-call
replay, comparing graphemes took most of the time spent refining reported
edits. After traversal, even plain reads held storage for features they
never used.

## What Changes

- Reuse exact emphasis spans within a changed block when successive comparisons
  have the same equality decisions and offsets. Preserve each line and charge
  its comparison budget independently.
- Keep ordinary result context without building unused diff and renderer state.
- Retain source text and measured widths without a per-line object, and paint
  only the edges needed for the selected preview.
- Compare initial traversal and retained memory with the deferred-presentation
  version, including histories with many checkpoints and context edits.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. Card output, inspection, composition and fallback rules stay the same.

## Impact

Internal diff planning, direct preparation and row storage, with focused tests
and the LikeC4 model. No package, host, settings or session format change.
