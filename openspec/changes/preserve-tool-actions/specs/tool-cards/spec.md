## ADDED Requirements

### Requirement: Preserve unambiguous roles across optional additions

Tool Views SHALL select views from the declaration, request and result. A tool name MAY disambiguate compatible inputs but MUST NOT suffice alone or override conflicts. Extension identity and prose MUST NOT determine shell or code cell actions or encoding. Unused optional fields SHALL preserve session, compound web and patch views unless they compete for a role or a default could change the action. Field names alone MUST NOT resolve conflicting payloads.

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

- **WHEN** a reference or conditional rule can hide a non-neutral default for that option
- **THEN** the card withholds the action that depends on the omission, but preserves independent web operations
- **AND** a shared reference to a known default-free declaration does not by itself prevent an action

#### Scenario: Equivalent control declarations

- **WHEN** an optional session or continuation control is wrapped with a nullable alternative and supplied as null, with only neutral defaults
- **THEN** the action is the same as for an omitted optional control, without inventing an explicit value

#### Scenario: An absolute poll deadline has a format annotation

- **WHEN** the declared deadline string has a date-time annotation
- **THEN** omitting it leaves the action unchanged and supplying it requires a valid UTC deadline for a poll

#### Scenario: A launch has time controls

- **WHEN** a shell launch supplies a timeout or attachment wait
- **THEN** the request projection keeps them separate, converts only known units and declines to identify a launch with an invalid duration or an ambiguous declared timeout

#### Scenario: A control could change the action

- **WHEN** a control violates its declared constraints, a required field is missing, or an inactive option could implicitly select a different action
- **THEN** the card does not attribute an action or a delivery receipt to that request

#### Scenario: Command and interpreter evidence differ

- **WHEN** a tool accepts a command and a timeout but neither its name nor its other fields establish shell execution
- **THEN** the card does not present a shell launch

#### Scenario: The interpreter is uncertain

- **WHEN** a recognized launch omits its interpreter and a default selects another syntax or the declared choices exclude Bash-compatible shells
- **THEN** the command remains visible without assuming Bash syntax

### Requirement: Distinguish session actions from process outcomes

For an attributed shell session, Tool Views SHALL distinguish checking output, sending input and requesting termination from complete, unambiguous arguments. It SHALL keep the session neutral for incomplete, conflicting or unsupported requests. It MUST NOT infer that a process stopped from a request or display a failed request as successful.

#### Scenario: An optional stop switch is inactive

- **WHEN** a complete request omits the switch or sets it to false
- **THEN** absent or empty text means checking output, while nonempty text including whitespace means sending input

#### Scenario: A stop request races with process exit

- **WHEN** the request specifies only the session and the active stop switch, and the final result reports an earlier exit
- **THEN** the card distinguishes that outcome from a newly requested stop

#### Scenario: Additional input makes the action uncertain

- **WHEN** a stop request also supplies an empty input or a wait, or a session request supplies an unknown option
- **THEN** the card identifies the session without claiming a specific action

#### Scenario: Inactive options on an explicit stop

- **WHEN** only known nullable options accompany an explicit stop as null, regardless of wording about accepted combinations
- **THEN** the card identifies the stop request without assuming the tool accepted it

### Requirement: Preserve individual web requests

Tool Views SHALL show each recognized operation in a compound web call, including a single operation and repeated targets. It SHALL flag unrecognized or incomplete input separately without claiming an exact operation count or attributing ambiguous results to individual operations. Empty sections and known presentation options MUST NOT create actions.

#### Scenario: Search and image search share a query

- **WHEN** a request supplies the same query for text and image search
- **THEN** both operations are visible and the query alone does not assign a result to either one

#### Scenario: A request is only partly understood

- **WHEN** a supported operation accompanies an unknown section or an incomplete sibling
- **THEN** the card keeps the supported operation and indicates the other input while retaining the result for the call

#### Scenario: A web option has a restricted set of values

- **WHEN** a search accompanies an option outside its declared choices or an unresolved implicit option
- **THEN** the search remains visible and the option is marked as additional input
- **AND** equivalent choices in a nullable wrapper retain their meaning

#### Scenario: A strict wrapper retains an empty settings default

- **WHEN** a web declaration adds a required nullable setting to an otherwise empty default object
- **THEN** the default can remain inactive without supplying the setting
- **AND** an explicitly supplied object missing that required key is still incomplete
