# Tool cards

## Purpose

Show the request and result of a Pi tool invocation without changing what runs.
A card is one placement of Pi’s call and result components. Several cards can
represent one invocation. A tool-call ID can occur more than once.

## Requirements

### Requirement: Standalone rendering

Tool Views SHALL work with Pi alone. Given the same Pi events, branch, renderer
inputs and card history, attribution SHALL be independent of the presence, load
order and private state of other extensions. Tool Views SHALL leave execution,
session recording and native image display to Pi.

#### Scenario: No transcript extension

- **WHEN** Pi delivers a tool call and its result without any other UI extension
- **THEN** the card and keyboard inspector work without a consumer supplying or arranging components

#### Scenario: A child has no card

- **WHEN** Pi reports nested execution without mounting a child renderer
- **THEN** Tool Views does not manufacture a child card or a session entry

### Requirement: Direct request evidence

Tool Views SHALL identify a direct call by session, assistant entry and position
within that entry. A live link follows the observed assistant stream to its
committed slot. Native replay requires a unique stored argument reference with
matching ID and name. Tool Views SHALL NOT infer a direct link from value equality,
callback order or renderer completion flags.

#### Scenario: The first sibling starts

- **WHEN** Pi starts one call after recording an executable assistant message
- **THEN** other calls in that message with valid arguments can show their requests, even before they start
- **AND** a parse error on one sibling does not suppress the others or start their clocks

#### Scenario: A plausible prefix

- **WHEN** an aborted, failed or length-limited assistant message contains a plausible edit
- **THEN** the card can show the original input and any supplied result, but does not present the prefix as a complete edit

#### Scenario: Restored argument copy

- **WHEN** a renderer has a copy of a stored input and no other source evidence
- **THEN** it can show the supplied arguments without adopting the stored call’s declaration or result

### Requirement: Declaration at the time of the request

Tool Views SHALL use the declaration advertised on the branch strictly before
the containing assistant message. For a nested invocation this is the root
parent’s assistant. If the declaration is unavailable or conflicting, the card
SHALL retain independently usable facts without substituting a current schema.

#### Scenario: A checkpoint or context edit changes a declaration

- **WHEN** the declaration for a later call differs because of compaction or an edit to a checkpoint
- **THEN** each call uses the declaration from Pi’s projection of its own branch prefix
- **AND** the original visible entries still supply the requests and results

### Requirement: Stable ownership

A Pi-owned card SHALL stay with its confirmed invocation and any pinned
result entry. If either leaves the active branch or another entry takes its
place, the card SHALL retire rather than switch owners. A failed read alone
SHALL NOT end the link. After reconciliation, an independent invocation SHALL
leave the card as usable as if that invocation had not occurred.

#### Scenario: A later child reuses a completed direct call’s ID

- **GIVEN** a direct read of `a.ts` whose stored result replaced an earlier callback
- **WHEN** a different parent starts a child read of `b.ts` under that same ID
- **THEN** the first card still shows `a.ts`, its stored result and its own completion and timing
- **AND** neither inspection nor a redraw restores the earlier callback

#### Scenario: Two cards represent one child

- **WHEN** only one card receives a new child result
- **THEN** the other card cannot acquire that body from its sibling

#### Scenario: A branch disappears and returns

- **WHEN** an observed branch change removes the pinned parent result and the user later returns to it
- **THEN** the old card cannot expose its former body, even if both changes occur between paints
- **AND** a new card can use evidence from the restored branch
- **AND** returning to the same record does not authorize a result that a correction or removal invalidated

### Requirement: Evidence at first display

Outside a suspension, an unbound Pi card SHALL show independently valid
supplied data without borrowing facts from a possible owner. Later evidence
can identify an invocation already in scope at first display. Losing evidence,
removing a rival or appending an unrelated call SHALL NOT establish a link.

#### Scenario: Indistinguishable origins

- **WHEN** a copied input could come from either a direct call or a retained child and delivery is otherwise reliable
- **THEN** the card shows the supplied data without borrowing either source’s interpretation or saved result

#### Scenario: A copy could replay a removed child

- **GIVEN** the parent removed a child and a later direct call reuses its ID and tool name
- **WHEN** the host supplies a copied request and result that are indistinguishable from a replay of the removed child
- **THEN** the card withholds those fields rather than showing them in the general view
- **AND** it can still show the direct request if independent evidence identifies it

#### Scenario: The host copies arguments on restore

- **GIVEN** a direct read of `a.ts` and a retained child read of `b.ts` with the same ID
- **WHEN** the renderer receives a copy of the direct input and a reliable result for that placement, without a link to a stored call
- **THEN** the card and keyboard inspector show the supplied input and result in the general view
- **AND** neither adopts `b.ts`, the child’s status or a declaration from either candidate

### Requirement: Delivery isolation

Tool Views SHALL reject callback fields that could belong to a different
invocation on the same delivery route. This applies to ordinary display, Native
delegation, the inspector, controls, timers and delayed file context. It SHALL
preserve independently established request facts.

#### Scenario: Misrouted nested update without a child card

- **GIVEN** a direct call is waiting or running and the host routes a nested call’s update and end to it by ID
- **WHEN** the direct card renders, even if the tools have different names
- **THEN** the nested arguments, body, error, completion and duration are absent from that card
- **AND** mounting a separate child card would not change the direct card’s decision

#### Scenario: The host rebuilds the conversation during execution

- **WHEN** an unfinished direct call reappears during a run and receives a different invocation’s result
- **THEN** the restored card does not expose that result, even if it missed the start of the run

#### Scenario: A single placement receives two direct calls

- **WHEN** two pending calls share an ID and the host updates one card with arguments from both
- **THEN** the card cannot switch from one confirmed request to the other or combine one call’s input with the other’s output

#### Scenario: A result crosses into the next run

- **GIVEN** a child in the next run has the same ID as a child in the previous run
- **WHEN** the host sends the earlier result to the new card, even if it already reported the earlier execution as complete
- **THEN** no frame of the new card shows the earlier output, status or timing
- **AND** the card keeps its independently confirmed request

#### Scenario: Sequential reuse without a delivery conflict

- **GIVEN** the earlier card still shows its own confirmed result
- **WHEN** a later invocation reuses that ID and receives its own uncontested result
- **THEN** the receiving card shows that result and the earlier card keeps its own

#### Scenario: A snapshot takes over while file context is pending

- **GIVEN** two placements of an invocation share an outstanding file read
- **WHEN** one accepts a snapshot and the read later completes
- **THEN** the previous invocation cannot add context to that placement
- **AND** the other placement can still use the result if it remains applicable

### Requirement: Direct result settlement

Tool Views SHALL resolve a saved direct result within its own assistant message’s
calls by ID and name, without guessing from order. A unique result for a
confirmed call SHALL replace the entire provisional result, including status,
details and timing, even if the host never delivers another callback. A later
read failure SHALL NOT reinstate displaced data.

#### Scenario: Parallel results arrive out of order

- **WHEN** the second call finishes first and a handler replaces its result before Pi stores it
- **THEN** its card shows the stored replacement and the first call does not borrow it

#### Scenario: A nested call consumes the direct call’s last callback

- **WHEN** the direct call’s own result becomes available in the session without a duration
- **THEN** the bound card shows that result and no duration

#### Scenario: The host serializes a call before its result

- **WHEN** Pi exports a saved call by rendering the partial call first and the result separately
- **THEN** the call retains its header and the result body appears once in each exported layout

#### Scenario: Two direct calls share the same pending ID

- **WHEN** the host restores two requests and the stored results cannot be uniquely assigned by ID and name
- **THEN** each independently confirmed request stays available without a result
- **AND** neither callback order nor the order of saved results breaks the tie

### Requirement: Nested evidence

Tool Views SHALL link a child when observed parent edges or a retained record
uniquely establish its origin, never by parsing an ID. This includes ordinary
renderers mounted by other extensions. Tool Views SHALL assess each child’s
input and status separately. A parent record cannot supply a child’s result
body. On first recording, a changed request, conflicting outcome or confirmed
removal SHALL invalidate the old body. Omission from an explicitly incomplete
summary alone SHALL NOT do so.

#### Scenario: Incomplete parent record

- **WHEN** a saved record retains one child’s arguments but only a byte count for a sibling
- **THEN** the first request remains available, and the byte count cannot reconstruct the second
- **AND** neither card acquires a body from the parent’s output

#### Scenario: A recording retains a completed child’s duration

- **WHEN** a restored card is linked to a completed child with a valid recorded duration
- **THEN** the card can show that child’s elapsed time, including zero, even in an incomplete list
- **AND** neither the parent’s duration nor an unfinished sibling’s timing fills a missing value

#### Scenario: An update supersedes a partial result

- **WHEN** a matching terminal event arrives without a new renderer result
- **THEN** the preceding partial text is not presented as the terminal body

#### Scenario: A child mounts before its start event reaches Tool Views

- **GIVEN** an earlier parent has a recorded child with the same ID and name
- **WHEN** a current parent could also account for the new card
- **THEN** the card does not adopt the earlier child while the current parent is unresolved
- **AND** a unique link to the current child permits its own request interpretation

#### Scenario: An older direct call cannot explain the child’s input

- **GIVEN** a completed direct read of `a.ts` and a uniquely recorded child read of `b.ts` with the same ID and name
- **WHEN** an extension mounts the child through the ordinary host renderer and no live stream or rewrite could explain `b.ts` as the direct input
- **THEN** the child uses its root’s declaration and can follow a correction to its own request

#### Scenario: The host omits the parent ID

- **WHEN** no observed edge or unique retained record links a callback to its parent
- **THEN** a missing parent field proves neither a direct call nor a nested one
- **AND** the card can still show uncontested supplied data

#### Scenario: A handler corrects a live child before the first append

- **WHEN** the saved child request differs from the one that accompanied the live result
- **THEN** the card shows the confirmed request without the previous body

#### Scenario: A child finishes after the parent records its request

- **GIVEN** the parent reports an unfinished read of `a.ts` before saving the record
- **WHEN** the child’s card receives the result after the write, even if the start notification was also delayed
- **THEN** the card shows the uncontested result if the request survived unchanged
- **AND** if a handler corrected the request to `b.ts`, the card shows `b.ts` without the body, status or duration from `a.ts`

#### Scenario: A handler removes a child from an incomplete list

- **GIVEN** the parent’s initial record includes a running child
- **WHEN** a handler removes that child before the record is saved and the list still says it is incomplete
- **THEN** the child’s late result stays hidden even on a card first mounted after the removal
- **AND** the removal does not invalidate another child’s delivery

#### Scenario: A recording limit omits a child

- **WHEN** the first saved summary is explicitly incomplete and does not contradict a live delivery
- **THEN** the delivery remains usable without reconstructing omitted arguments

### Requirement: Recorded parent replacement

On notice of a parent revision, Tool Views SHALL suspend affected Pi-owned
child cards, including late mounts, until reconciliation. They SHALL expose
no content through rendering, interaction, Native delegation or inspection.
A confirmed revision revokes disputed input and any prior body. A new body
requires a fresh, independently attributable delivery. A verified first write
SHALL NOT suspend an unchanged child just because the parents share an ID.

#### Scenario: A second handler changes the record at the same branch tip

- **WHEN** the first announcement omits a child and the final record corrects its input
- **THEN** the confirmed child can show the corrected request after reconciliation
- **AND** a repaint cannot supply the old result as the corrected request’s body

#### Scenario: Reconciliation cannot read the parent

- **WHEN** a lookup fails or a checkpoint preserves the disputed result
- **THEN** the card stays suspended until reliable evidence settles the revision or ends its lifetime

#### Scenario: A new parent has an old ID

- **WHEN** a new parent records its first result unambiguously and a later tool keeps the turn open
- **THEN** the earlier child’s valid result, completion and controls remain available throughout

#### Scenario: Late input during a revision

- **WHEN** a child first appears during a parent revision and the final record uniquely confirms that same child with corrected input
- **THEN** the card can show the corrected request but cannot use the disputed input or body
- **AND** if the child was removed instead, an identically named child of another parent cannot take its place

#### Scenario: No valid data survives a revision

- **WHEN** an unbound card has only disputed input and output after reconciliation
- **THEN** it stays hidden and inactive until it receives independently valid data

#### Scenario: Two unresolved revisions

- **WHEN** a card is affected by two pending parent revisions and only one has settled
- **THEN** it remains suspended for the other, while cards outside both revisions stay usable

#### Scenario: Reentrant redraw during a revision

- **WHEN** invalidation invokes the renderer again, or a later expansion replays the disputed result
- **THEN** no view shows that result, even if the final request text matches the original
- **AND** a fresh result for the reconciled child can appear normally

#### Scenario: A separate execution matches the corrected request

- **GIVEN** a parent corrected a child’s request and the original execution has finished
- **WHEN** a separate execution uses the same parent ID, child ID, tool name and corrected arguments
- **THEN** its result cannot fill the corrected card, even when it is the only execution still running

#### Scenario: No independent delivery after a revision

- **WHEN** the parent corrects a child's request and the same card receives only ordinary result callbacks
- **THEN** the card shows the confirmed request without a body, even if the callback omits the previous component, copies the content or supplies different text
- **AND** an explicit snapshot can still assume control of this card under the composition contract

### Requirement: Read-only inspection

Inspection SHALL use the card’s available facts without changing its expansion
choices or authorizing more request interpretation.

#### Scenario: A selected card retires

- **WHEN** the user keeps an inspector open across retirement of its card
- **THEN** the inspector no longer exposes that card’s arguments, source or result

#### Scenario: Pi rebuilds the transcript

- **WHEN** the same confirmed invocation has equivalent placements after a rebuild or export
- **THEN** the inspector lists them once and follows the selected placement while open
- **AND** separate invocations and distinct local results remain separately inspectable

### Requirement: Inspection list summaries

Each numbered entry in `/tool-views inspect` SHALL show the current Tool Views
title, respecting the title settings. General cards SHALL also show their
bounded argument preview. The entry SHALL fit one terminal line and SHALL NOT
include a result excerpt.

#### Scenario: Several calls use the same tool

- **WHEN** two read titles have different file targets and both fit
- **THEN** the list shows each target next to its own number
- **AND** opening either entry inspects that card even if the titles later coincide

#### Scenario: A long argument distinguishes two calls

- **WHEN** a string value in the JSON preview overflows the space left on the line
- **THEN** the list shows both ends of the value with an ellipsis between them when space permits
- **AND** the arguments view retains the original value

#### Scenario: Shell command previews are disabled

- **WHEN** the list contains a recognized shell launch and a general card with a JSON `command` field
- **THEN** the shell title omits the command
- **AND** the general card still shows its ordinary JSON preview as space permits

#### Scenario: A card changes while the list stays open

- **WHEN** a listed card updates or loses access to its contents
- **THEN** the next redraw uses its current summary or marks it inactive without showing its previous contents
