# Proposal

## Why

Expanding and collapsing a long transcript rebuilds nested activity titles even when the result body hits its cache. Short styled labels also go through full terminal truncation on each redraw.

## What Changes

- Reuse the current activity layout with the result that owns it.
- Avoid truncation when a conservative bound proves that a line fits.
- Compare standalone redraws, retained memory and exact rendered lines with the same cards before optimization.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. Tool cards and card composition retain their existing behavior.

## Impact

Internal card painting and display tests only. No host changes, settings, dependencies or session changes.
