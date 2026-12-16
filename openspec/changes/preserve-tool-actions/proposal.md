## Why

A tool can add an option without changing what an existing call means. Today that can hide a patch, turn a stop request into an output check, or drop the image search from a web request.

## What Changes

- Use the declared roles and supplied values to distinguish shell session requests. Keep the action neutral when it is uncertain and distinguish a stop request from its outcome.
- Resolve ambiguous launches with the tool name and compatible input facets. Use structured channel information rather than inferring an encoding from prose.
- Keep each supported web operation visible, including single operations. Flag other inputs without assigning them an action or a result.
- Preserve unambiguous patch payloads across unused optional extensions.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `tool-cards`: Preserve supported request facts as tool declarations evolve.

## Impact

Changes request and result projection, operation grouping within a card, and card titles. No new dependency, execution hook, session data or composition interface.
