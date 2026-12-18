# Proposal

## Why

Opening a saved edit while Pi writes the next reply or runs its tools can show `Preparing apply_patch` and JSON instead of the diff. The same child shows its requested changes when opened at idle.

## What Changes

- Distinguish a parent that could already have supplied the card from one whose reply or child execution has not reached that point.
- Keep the existing attribution checks for live calls, copies, conflicting records and revisions.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. This restores [nested evidence and stable ownership](../../specs/tool-cards/spec.md).

## Impact

Only the host adapter and its tests change. Tool execution, stored records, renderer interfaces and dependencies stay the same.
