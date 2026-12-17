# Spec Delta

## ADDED Requirements

### Requirement: Independent facts in partial tool cards

Tool Views SHALL preserve an action established by a recorded invocation and its declaration when arguments were omitted. It SHALL determine targets, outcomes and displayable content independently. A missing or unusable value MUST NOT imply zero, false, empty output, a successful change or a match. A trace MAY supply compatible facts for a uniquely matched activity but MUST NOT be required for recognition.

#### Scenario: Resume without command text

- **WHEN** a completed shell launch has a recorded argument size but no command or trace
- **THEN** the activity reports the run without inventing a command or exit code

#### Scenario: A trace complements a recording

- **WHEN** one matching trace supplies the omitted input and reports a nonzero exit for that launch
- **THEN** the activity can show the command and reports the failure without duplicating the call or importing a child body

#### Scenario: A clipped trace still identifies a failed call

- **WHEN** a uniquely matched final trace is marked as a preview but retains a nonblank shell failure for the recorded invocation
- **THEN** the activity reports the failure without borrowing input, process state, receipts or a body from the preview
- **AND** a session-specific failure needs a matching session in the recorded request, not a session inferred from the preview

#### Scenario: A launch carries additional data

- **WHEN** an open declaration permits the supplied command and controls and the remaining input is unrelated data
- **THEN** the extra data does not erase an established launch, an attributable failure or a confirmed exit
- **AND** the trace does not reconstruct the command from a partially understood input
- **AND** an undeclared key does not select a mode or establish a session just because another declaration uses that spelling
- **AND** an empty command string counts as supplied when the declaration permits it

#### Scenario: A compatible option cannot be displayed as a control

- **WHEN** the declared shell input permits an explicit option or a default that Tool Views cannot use as a duration or interpreter
- **THEN** an attributable call failure survives without converting that value to a time or assuming command syntax
- **AND** unchecked restrictions may leave several alternatives possible without proving that more than one matches
- **AND** a different array or object reference after replay is not evidence of different content

#### Scenario: A recorded run has unresolved controls

- **WHEN** a fixed launch permits a negative control default and neither the recording nor a compatible trace confirms a usable override
- **THEN** the card retains the run and any attributable call failure, without displaying a process outcome or a success mark
- **AND** a valid override allows process reporting even when extra input hides the command

#### Scenario: A supplemental input contradicts the launch

- **WHEN** a matching byte count hides a missing required value, a violated control constraint, a competing action or an extra field on a closed declaration
- **THEN** neither the input nor the report that depends on it supplements the recording

#### Scenario: A trace report lost fields

- **WHEN** a trace marks a result channel itself as truncated and may have dropped the session identifier
- **THEN** that channel provides no facts and neither channel establishes process state or a receipt
- **AND** an intact channel can still establish a failure attributable to the recorded call

#### Scenario: A saved child has only a call renderer

- **WHEN** a card is linked to a settled child with retained arguments and has no result of its own
- **THEN** its title uses the same attributable shell outcome as the parent’s recorded activity, including a reported call failure or a successful check that observed a failed process
- **AND** it does not acquire a result body, and a result delivered to the card takes precedence over that summary

#### Scenario: An action depends on missing input

- **WHEN** the declaration permits both sending input and checking output and the arguments were not retained
- **THEN** the activity identifies the session family without choosing either action

#### Scenario: A trace cannot choose a mode

- **WHEN** the missing arguments could have selected different operations or modes and a trace matches the recorded byte count
- **THEN** the card preserves only the action or family already established without those arguments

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
