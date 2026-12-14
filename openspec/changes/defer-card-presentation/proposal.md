# Proposal

## Why

Restoring a long session prepares requests and diffs for every mounted card, even when Pi paints only a few. Unrelated events then revisit the same saved results, and streaming updates retain two copies of each untimed fingerprint.

## What Changes

- Capture direct evidence at publication but prepare presentations on demand.
- Revisit a saved card only when a branch or delivery change can affect it.
- Reduce retention for streaming updates and context edits. Compare against Pi’s projection across many checkpoints, including edited and converted histories.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. The existing tool-cards and card-composition requirements still apply.

## Impact

This changes the host adapter, presentation cache, card reader, tests and LikeC4 model. It adds no public API, configuration, session format or dependency.
