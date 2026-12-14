# Proposal

## Why

Pi can mount thousands of cards before painting the visible ones. On long histories, most reverse lookups have one match and most cards never need their own paint cache.

## What Changes

- Keep exact membership without allocating a collection for every unique match.
- Share runtime services, reuse immutable defaults and allocate paint state on demand.
- Capture repeated views of the same input once within a mount callback.
- Keep an independently observed nested request usable when Pi omits large arguments from the first recording.
- Compare retained memory and interactive replay with checkpoints and context edits. Check expanded cards with Transcript UI in addition to standalone rendering.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. The tool-cards and card-composition requirements still apply.

## Impact

Internal host indexing, callback capture and display state. No new settings, dependencies or changes to the stored session format.
