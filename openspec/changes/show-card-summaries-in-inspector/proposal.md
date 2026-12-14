# Proposal

## Why

The inspection list shows only numbered tool names. After several reads, a
keyboard user has to open calls one by one to find a particular file.

## What Changes

- Show the current Tool Views title for each visible entry in `/tool-views inspect`.
- Include the card’s short JSON argument preview on general cards.
- Keep the selection tied to the same card as its contents change or disappear.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `tool-cards`: Identify calls in the read-only inspection list using current card information.

## Impact

The inspector and card renderer share title and preview formatting. No new
settings, dependencies, host callbacks or changes to transcript layout.
