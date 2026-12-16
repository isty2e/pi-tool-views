# Proposal

## Why

An output check currently has the same title whether it returns data or nothing. A standalone code card hides which tools ran, and a resumed cell can include traces from earlier calls.

## What Changes

- Distinguish received output, confirmed empty output and uncertain delivery without obscuring input, termination or failure.
- Show recorded activity, including web operations, with the result of the individual code call.
- Preserve recorded children separately from the action and its receipt, including when argument constraints fail.

## Capabilities

### New Capabilities

### Modified Capabilities

- `tool-cards`: describe continuation results and current-call activity on standalone cards.

## Impact

Session result capture, projection, card titles and result layout. No new dependencies, execution changes or composition API requirements.
