# Proposal

## Why

On resume, a recorded shell launch can lose its action label just because Pi kept the size of its arguments instead of the command. The same confusion between an absent field, an unknown value and a usable display value can make a card assert the wrong outcome or hide useful output.

## What Changes

- Keep the action established by a declaration and a recorded invocation separate from individual argument and result values.
- Normalize independently known fields before choosing a title, summary or body. Preserve zero, false and confirmed empty output; withhold unsupported claims and keep original data available.
- Use compatible traces only as optional evidence for an existing activity, never as a source of calls.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `tool-cards`: Preserve independently supported facts in partial calls and results across live and replayed cards.

## Impact

Internal projections, card rendering and their tests. No changes to execution, recording, composition, settings or package dependencies.
