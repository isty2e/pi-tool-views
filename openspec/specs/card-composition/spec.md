# Card composition

## Purpose

Allow a consumer to arrange a card’s components or supply a nested invocation
snapshot. The [ordinary Pi renderer](../tool-cards/spec.md) needs neither.
Synchronizing [source visibility](../../../docs/settings.md#card-expansion)
with an enclosing layout is out of scope: the card keeps the user’s local choices.

## Requirements

### Requirement: Optional placement

`getToolViewParts` in [`src/composition.ts`](../../../src/composition.ts) SHALL
return the parts of a participating component or `undefined`. The header, source,
result and bottom parts SHALL share the original card’s controls and lifetime.
The consumer controls outer expansion and placement, including the boundary
after any native images.

#### Scenario: Placing a card with images

- **WHEN** a consumer places the extracted parts instead of the original call and result components
- **THEN** it can place `bottom` after the images or omit it if that boundary is unknown
- **AND** opening the outer container does not change the card’s local source choice

### Requirement: Snapshot authority

After `admitNested` succeeds, that invocation’s snapshot SHALL control input,
completion, optional declaration and optional result for this card alone. The
consumer supplies an invocation identity scoped to the parent and child and
updates the snapshot if the evidence changes.

#### Scenario: Explicit null and no result

- **WHEN** the owner supplies `arguments: null` and omits `result` after a Pi callback supplied a body
- **THEN** inspection shows null input and no result, and Native receives null in both argument positions
- **AND** other cards with the same tool-call ID keep their own data

### Requirement: Withdrawal and retirement

`withdraw()` SHALL hide the parts and disable their controls. Once the card
has accepted a snapshot, only the same invocation identity can replace it.
A retired card SHALL reject all further admissions.

#### Scenario: A consumer tries to change identity

- **WHEN** the consumer calls `admitNested` with another invocation’s identity
- **THEN** admission returns `false` and the previous parts no longer expose content

#### Scenario: Updating a withdrawn card

- **WHEN** the same owner supplies a new snapshot before retirement
- **THEN** the card uses the new snapshot without restoring earlier callback data
