## ADDED Requirements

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
- **THEN** its details remain available even if they resemble a running cell update

#### Scenario: Progress is not output

- **WHEN** a running program reports call previews or running traces alongside other details
- **THEN** the card keeps the other details without listing progress as output or inventing child activity

#### Scenario: The runner does not report a cell identifier

- **WHEN** a declared continuation has recorded children but no result identifier
- **THEN** the card shows the recorded activity without inferring a delivery receipt; a conflicting identifier prevents attribution

#### Scenario: The continuation target is known but its action is uncertain

- **WHEN** a declared continuation has a target outside the declared constraints, conflicting controls, missing required values, an unknown active option or a possible implicit stop
- **THEN** the card keeps the original result and independently recorded activity without inferring a stop or delivery receipt

#### Scenario: Historical continuation without a declaration

- **WHEN** a saved continuation has a matching marked delivery, compatible legacy controls and an optional text or null display summary
- **THEN** the display summary does not suppress the receipt and cannot override conflicting controls or identity

#### Scenario: A program delivery reports contradictory cell identifiers

- **WHEN** a program reports conflicting cell identifiers during progress or completion
- **THEN** the card keeps the ordinary result and error display without attributing progress, activity or a delivery receipt to that cell
