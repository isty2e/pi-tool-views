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

### Requirement: Restoring a compacted session

On open or a move in the session tree, Tool Views SHALL resolve saved calls and
results from the history Pi keeps for the selected view. A summarized call
MUST NOT compete with a restored call solely because they share an ID.
Compaction during a live session SHALL NOT by itself invalidate a mounted card.

#### Scenario: A kept turn begins before the checkpoint

- **WHEN** Pi retains a tool call and its result from the turn before compaction
- **THEN** the restored card can use both, including the declaration in force at the call

#### Scenario: A tree visit crosses a checkpoint

- **WHEN** the user visits a turn before compaction and then returns to the latest turn
- **THEN** Pi’s retained calls can use their own results just as on a fresh open
- **AND** the visit does not carry a summarized call’s result over to a namesake

#### Scenario: Compaction follows a live call

- **WHEN** a mounted call is outside the newly retained history but Pi has not rebuilt the transcript
- **THEN** compaction alone neither clears the card nor prevents a correction to its result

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
- **THEN** the card can format its own request and result, and both remain available for inspection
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

### Requirement: Result preview and expansion

A bounded text result preview SHALL offer expansion when it omits output. It MAY stop before counting all rows and omit the row count. Expanding SHALL show the full formatted result from the same card.

#### Scenario: A long source preview is resized

- **WHEN** a user narrows a head preview and then expands the result
- **THEN** the preview fits the requested number of rows and the expanded view includes the previously hidden source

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

### Requirement: Preserve unambiguous roles across optional additions

Tool Views SHALL use the declaration available at the call and the supplied
request and result. When the declaration is missing or uninformative, a known
tool name can identify a family or fixed action. The name alone MUST NOT establish
a target, resolve conflicting inputs or prove execution. Extension identity and
help text MUST NOT determine shell or code cell actions or encoding. An unrelated
option SHALL NOT suppress a recognizable action.

#### Scenario: A familiar call has no declaration

- **WHEN** Pi restores an `apply_patch` invocation with a recognizable patch but no declaration
- **THEN** the card can show the requested diff without showing the argument envelope
- **AND** this interpretation alone does not authorize reading local files

#### Scenario: The tool is unknown but the result contains a diff

- **WHEN** an unfamiliar tool supplies a readable structured diff
- **THEN** the card can show the change without claiming that the tool applied it

#### Scenario: An optional annotation accompanies a patch declaration

- **WHEN** the unique required patch string remains the only payload and an unused annotation is declared
- **THEN** the patch remains visible as a requested change

#### Scenario: Pi omits optional nulls

- **WHEN** a saved session, compound web, patch or program request contains optional nulls that Pi removes before execution
- **THEN** the card interprets the effective request and keeps the supplied arguments for inspection

#### Scenario: Input role and encoding are independent

- **WHEN** descriptions change but the declared text and Base64 channels and supplied values are unchanged
- **THEN** the same channel is selected and its literal input is preserved

#### Scenario: An unresolved alternative could also carry input

- **WHEN** a competing input or session identifier is possible through an unresolved option branch
- **THEN** the session remains neutral, while an unrelated unused option alone does not prevent an action

#### Scenario: An omitted option refers to another declaration

- **WHEN** an omitted session control could select a different action through a non-neutral default
- **THEN** the card withholds the action that depends on it
- **AND** an unrelated option or a reference to a known default-free declaration does not by itself prevent an action

#### Scenario: Equivalent control declarations

- **WHEN** an optional session or continuation control is wrapped with a nullable alternative and supplied as null, with only neutral defaults
- **THEN** the action is the same as for an omitted optional control, without inventing an explicit value

#### Scenario: An absolute poll deadline has a format annotation

- **WHEN** the declared deadline string has a date-time annotation
- **THEN** omitting it leaves the action unchanged and supplying it requires a valid UTC deadline for a poll

#### Scenario: A launch has time controls

- **WHEN** a shell launch supplies a timeout or attachment wait
- **THEN** the card keeps them separate, converts only known units and omits unusable durations without losing the command

#### Scenario: A control could change the action

- **WHEN** an invalid or missing control leaves the choice between actions unresolved
- **THEN** the card withholds that action and any receipt that depends on it

#### Scenario: Command and interpreter evidence differ

- **WHEN** a tool accepts a command and a timeout but neither its name nor its other fields establish shell execution
- **THEN** the card does not present a shell launch

#### Scenario: The interpreter is uncertain

- **WHEN** a recognized launch omits its interpreter and a default selects another syntax or the declared choices exclude Bash-compatible shells
- **THEN** the command remains visible without assuming Bash syntax

### Requirement: Formatted tool results and inspection

The formatted result SHALL use independently readable fields and items even when siblings are incomplete or unfamiliar. It SHALL NOT substitute or append a dump of unrecognized metadata. Text returned as output remains distinct from metadata.
The inspector SHALL show the text and metadata supplied to the selected card independently of preview limits.

#### Scenario: Two files have different reports

- **WHEN** an aggregate diff identifies one file and a separate file report describes another
- **THEN** both changes are available and a repeated report for the first file need not appear twice
- **AND** a failure reported for another path remains visible even without a list of successful files

#### Scenario: A search omits optional fields

- **WHEN** one search hit lacks a score and another supplies an extra internal field
- **THEN** the card keeps the usable hits without inventing a score or printing the internal field
- **AND** missing results alone do not establish that the search returned no matches

#### Scenario: Inspect a formatted result

- **WHEN** the user opens the result view for a card with supplied text and metadata
- **THEN** the inspector includes the original text and available details and structured content independently of the preview limit

#### Scenario: Inspect a card without a result

- **WHEN** the selected card has received no result
- **THEN** the inspector describes what the card received without making a claim about the tool’s execution

### Requirement: Reported file changes

Tool Views SHALL distinguish requested changes, previews, reported effects and
failures. A successful tool return alone MUST NOT turn a request into an applied
change. The title MAY report application when the tool confirms it for the call
or reports changes covering the requested files. Conflicting, partial or negative
reports SHALL prevent an unqualified success. The same rules apply to a recorded
activity and a card with the same information.

#### Scenario: A result confirms only one of two changes

- **WHEN** a two-file patch returns a structured diff for one file and no overall confirmation
- **THEN** the card shows the reported change for that file without calling the whole patch applied
- **AND** if the tool also confirms success for the whole patch, the short file list does not negate that confirmation

#### Scenario: A report names the destination of a move

- **WHEN** the tool reports a change to the destination of the only requested move
- **THEN** the report can confirm that change without also naming the old path

#### Scenario: A preview contains a diff

- **WHEN** a dry run returns a diff and no explicit report of application
- **THEN** the card describes a preview, even if the tool finished successfully

#### Scenario: The request body is missing

- **WHEN** a recorded patch has no saved input and the only change its result reports is the creation of one file
- **THEN** the activity names the created file without inventing the patch body

#### Scenario: The result names files but does not confirm the whole patch

- **WHEN** a recorded patch has no saved input and reports one new file and another changed file without confirming the whole patch
- **THEN** the activity reports two changed files without describing both as new or the whole patch as applied

#### Scenario: Two encodings describe the same change

- **WHEN** a tool repeats the same edit in a numbered report and a unified diff
- **THEN** the formatted card need not repeat the raw diff
- **AND** a separate diagnostic or a different change remains available

### Requirement: Independent facts in partial tool cards

Tool Views SHALL preserve each known action, target and outcome independently
of missing arguments or output. Missing data MUST NOT imply zero, false, empty
output, a successful change or a match. A trace MAY supplement a uniquely matched
recorded activity. It MUST NOT be required to recognize that activity.

#### Scenario: Resume without command text

- **WHEN** a completed shell launch has a recorded argument size but no command or trace
- **THEN** the activity identifies the launch without inventing a command, exit code or success mark

#### Scenario: A trace complements a recording

- **WHEN** one matching trace supplies the omitted input and reports a nonzero exit for that launch
- **THEN** the activity can show the command and reports the failure without duplicating the call or importing a child body

#### Scenario: A clipped trace still identifies a failed call

- **WHEN** a uniquely matched launch has a shortened preview and a reported exit code of 1
- **THEN** the activity reports the failure and exit code even if the command is missing
- **AND** any shortened command is marked as a preview and cannot supply full source

#### Scenario: A trace and a recording use different input formats

- **WHEN** the recorded patch wraps the input string and the matching trace supplies it directly
- **THEN** the wrapper difference does not hide the patch or its outcome
- **AND** a byte count alone establishes neither identity nor content

#### Scenario: A launch carries additional data

- **WHEN** a command includes an unrelated option or an unusable wait
- **THEN** the command and its reported exit remain available without displaying an invalid duration
- **AND** a permitted empty command counts as supplied

#### Scenario: A supplemental input contradicts the recording

- **WHEN** a trace supplies a different session ID or a different complete command from the recorded request
- **THEN** its report does not supplement that request

#### Scenario: A trace report lost fields

- **WHEN** a session report is truncated and could have lost a conflicting session ID
- **THEN** the card does not infer a session receipt or process state from it
- **AND** a separately attributable failure remains visible

#### Scenario: A saved read preview is shorter than the returned text

- **WHEN** only the first two lines of a recorded read survive in the preview
- **THEN** the activity does not use those two lines to infer the last line of the read

#### Scenario: A saved child has only a call renderer

- **WHEN** a card is linked to a settled child with retained arguments and has no result of its own
- **THEN** its title uses the same attributable shell outcome as the parent’s recorded activity, including a reported call failure or a successful check that observed a failed process
- **AND** it does not acquire a result body, and a result delivered to the card takes precedence over that summary

#### Scenario: An action depends on missing input

- **WHEN** the declaration permits both sending input and checking output and the arguments were not retained
- **THEN** the activity identifies the session family without choosing either action

#### Scenario: A shortened session input cannot choose a mode

- **WHEN** a recording omits the input and the trace retains only a shortened session request
- **THEN** the card can show the session number without guessing whether the call sent input or checked output

#### Scenario: A live final report has an additional channel

- **WHEN** Pi narrows a uniquely attributed final delivery to content and details for a live direct card
- **THEN** the card considers both channels from that delivery, including conflicts, while the saved result agrees with the delivery
- **AND** a different saved result, a replay or a later invocation with the same ID does not inherit the additional channel

#### Scenario: Output and its presentation differ

- **WHEN** a completed check contains an empty text block but a usable output value for that session
- **THEN** the check reports receipt and the result body uses the output once, subject to the normal display settings

#### Scenario: A column of line numbers needs a known start

- **WHEN** a native text read returns two lines and Pi accepted the stored offset `"3"` as the number `3`
- **THEN** both the title and the source use lines 3–4
- **AND** if the supplied offset cannot be interpreted, the text stays available without invented coordinates

#### Scenario: Unknown controls and contradictory effects

- **WHEN** a rewrite has an unreadable apply option or the producer reports applying a requested preview
- **THEN** the card does not claim that the tool only previewed the change

#### Scenario: Reports disagree about a change

- **WHEN** one result channel reports completion and another reports failure for the same change
- **THEN** the card keeps both reports without claiming successful application

#### Scenario: A symbol lacks a usable signature

- **WHEN** an outline gives a symbol name and a blank signature
- **THEN** the outline shows the name

#### Scenario: A search can complete without a match

- **WHEN** a lookup completes with no matches
- **THEN** the card reports the lookup without claiming it found a match

### Requirement: Distinguish session actions from process outcomes

For an attributed shell session, Tool Views SHALL distinguish checking output, sending input and requesting termination from complete, unambiguous arguments. It SHALL keep the session neutral for incomplete, conflicting or unsupported requests. It MUST NOT infer that a process stopped from a request or display a failed request as successful.

#### Scenario: An optional stop switch is inactive

- **WHEN** a complete request omits the switch or sets it to false
- **THEN** absent or empty text means checking output, while nonempty text including whitespace means sending input

#### Scenario: A stop request races with process exit

- **WHEN** the request specifies only the session and the active stop switch, and the final result reports an earlier exit
- **THEN** the card distinguishes that outcome from a newly requested stop

#### Scenario: A launch has no reliable process state

- **WHEN** a recording retains only a launch and a session number, or reports both running and exited
- **THEN** the title does not mark the process as running or successfully completed
- **AND** a complete successful command result with no process fields can still show that the call returned

#### Scenario: A stop reports a nonzero exit

- **WHEN** a successful stop request reports that the process had already exited with a nonzero code
- **THEN** the exit code does not make the stop request a failure

#### Scenario: Stop and input conflict

- **WHEN** a stop request also supplies a text input, even an empty one
- **THEN** the card identifies the session without choosing an action

#### Scenario: A stop includes a wait or an unrelated option

- **WHEN** an explicit stop includes a valid wait or a display option without supplying input
- **THEN** the card identifies the stop request without assuming the process stopped

### Requirement: Preserve individual web requests

Tool Views SHALL show each recognized operation in a compound web call,
including a single operation and repeated targets. It MUST NOT attribute
ambiguous results to individual operations. Empty sections, unknown fields
and display options MUST NOT create actions or extra input rows.

#### Scenario: Search and image search share a query

- **WHEN** a request supplies the same query for text and image search
- **THEN** both operations are visible and the query alone does not assign a result to either one

#### Scenario: A request is only partly understood

- **WHEN** a supported operation accompanies an unknown section or an incomplete sibling
- **THEN** the card shows the supported operation without adding a placeholder for the other input
- **AND** the inspector retains the supplied arguments

#### Scenario: A web option has an unusable value

- **WHEN** a search has an invalid domain filter or an open request has an invalid line number
- **THEN** the query or page remains visible without the unusable modifier

### Requirement: Output delivery on continuation cards

Action titles SHALL distinguish received output from confirmed empty output for completed shell output checks and code cell continuations. Status information alone MUST NOT count as output. The card SHALL preserve failures, input and stop actions and MUST NOT assume missing evidence means empty output.

#### Scenario: Process still active

- **WHEN** an output check returns text and the process remains active
- **THEN** the title reports receipt of output and preserves the running state

#### Scenario: A cell yields again

- **WHEN** a successful wait returns only a status prefix
- **THEN** the card reports no new output and retains the producer's message

### Requirement: Activity in a code cell result

A standalone code cell result SHALL show the nested activity recorded for that invocation, including individual operations of recognized compound web requests. It SHALL preserve the cell's output once, without creating child cards or treating a cumulative trace as a fresh invocation.

#### Scenario: Earlier activity survives in the trace

- **WHEN** a wait records a new web call but its traces include earlier calls as well
- **THEN** the result shows the new call and its operations without repeating earlier activity

#### Scenario: Traces without a current record

- **WHEN** a result has traces but no nested calls recorded for that invocation
- **THEN** the card retains the output without inventing activity

#### Scenario: Equivalent declarations under different names

- **WHEN** the structural evidence identifies a program or continuation independently of its name and only the name changes
- **THEN** activity and output interpretation are unchanged, including for programs and continuations with recorded calls but no trace protocol

#### Scenario: A file operation also identifies a cell

- **WHEN** a file read or patch includes a cell identifier without other evidence of a continuation
- **THEN** the identifier alone does not suppress the file operation

#### Scenario: A TypeScript program has nullable options

- **WHEN** the declaration permits null in place of the string bindings or output format
- **THEN** a null option has the same presentation as an omitted option and supplied string bindings remain literal

#### Scenario: An unrelated tool reuses a program name

- **WHEN** the declaration is incompatible with program execution despite a familiar name
- **THEN** its details remain available in the inspector even if they resemble a running cell update

#### Scenario: Progress is not output

- **WHEN** a running program reports a progress message alongside call previews or running traces, without a result body
- **THEN** the card can show the message without treating it as returned output or inventing child activity

#### Scenario: The runner does not report a cell identifier

- **WHEN** a declared continuation has recorded children but no result identifier
- **THEN** the card shows the recorded activity without inferring a delivery receipt; a conflicting identifier prevents attribution

#### Scenario: The continuation target is known but its action is uncertain

- **WHEN** a declared continuation has a target outside the declared constraints, conflicting action controls, a missing required control or a possible implicit stop
- **THEN** the card keeps the original result and independently recorded activity without inferring a stop or delivery receipt

#### Scenario: Historical continuation without a declaration

- **WHEN** a saved continuation has a matching marked delivery, compatible legacy controls and an optional text or null display summary
- **THEN** the display summary does not suppress the receipt and cannot override conflicting controls or identity

#### Scenario: A program delivery reports contradictory cell identifiers

- **WHEN** a program reports conflicting cell identifiers during progress or completion
- **THEN** the card keeps the ordinary result and error display without attributing progress, activity or a delivery receipt to that cell
