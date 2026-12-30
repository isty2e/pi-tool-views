# Design

> Historical design. For the current rules on omitted arguments, clipped traces,
> and reports of file changes, see [partial cards](../../specs/tool-cards/spec.md#requirement-independent-facts-in-partial-tool-cards)
> and [reported changes](../../specs/tool-cards/spec.md#requirement-reported-file-changes).

## Context

A resumed `exec_command` can have a recorded invocation, no command text and a known exit code. The card can say that the run failed and show the code. Hiding a known command in the preview can produce the same pixels, but the command is still available for inspection. Neither case says anything about whether the process produced output.

The first implementation lets each matcher decide whether to normalize its arguments. In a replay comparison on both Pi 1.4 and 1.10, adding one optional `null` left Pi's validated arguments unchanged in 1,352 cases per version. Tool Views lost the action in 149 of them, including searches with `exclude: null`. Normalizing before matching eliminated those differences in the comparison.

## Goals / Non-Goals

- **G1 — recognition.** Preserve each action, target and value supported by an admitted invocation. Missing details can limit a claim, but cannot erase an independent fact. Authority: the requested behavior and [tool-cards](specs/tool-cards/spec.md).
- **G2 — reporting.** Separate what was requested, what was reported and what can be shown. No invented success, empty output, match, coordinate or file effect. Authority: [tool-cards](../../specs/tool-cards/spec.md).
- **G3 — attribution.** Keep original data inspectable and observations tied to the right invocation, revision and scope. Authority: tool-cards and [card-composition](../../specs/card-composition/spec.md).

Pi owns execution, validation and recording. Tool Views does not recover bytes from a length, run a second general schema validator or change the public snapshot, recording format, settings or other extensions.

## Decisions

### 1. Normalize facts before choosing a display (G1–G3)

Keep distinct request variants for different actions. Within a variant, give each independent value its own nullable field. A launch has `command: string | null`. Its result can separately report an exit code, a running session and output, subject to the process state. A session with unknown controls can still have a known target. It is not a poll with empty input.

| Question | Evidence needed | What survives without it |
| --- | --- | --- |
| Was a command run? | Admitted invocation, compatible launch declaration and execution evidence | No action from a name alone |
| Which command? | Known command text | The run and any attributable exit |
| Can the card preview it? | Known text, enabled preview and available space | The command remains inspectable |
| Was output delivered? | Attributable delivery and a known output value | The check and independent process state |
| Can the body show that text? | Nonempty text and a visible body | An empty receipt or hidden delivery remains known |

At ingress, ask whether the key exists, then whether the supplied data establishes a value for this role. Collapse cases to `null` only when every remaining consumer gives them the same meaning. Keep absence distinct where it permits a default or fallback. At egress, decide what can be shown from the normalized fields and display settings. A blank signature cannot label a symbol, whitespace can be process output, and zero and false are values. A display decision never writes back to those fields.

### 2. Give every request the same entry point (G1, G3)

`host/source` and card attribution decide whether input is eligible, affirmatively omitted by the recorder, or supplied. Require both `nested.complete === false` and a positive, safe integer `argumentsBytes` in place of that call's arguments for a recorded omission. An aborted prefix is ineligible. A supplied `{}` is a real object. Only an established omission permits a declaration's single recorded action to stand in for missing arguments. Choosing among actions still needs the selector.

Recognizing a shell or program declaration does not establish execution. For a retained shell command, an explicit `dry_run` or `inspect` must be a permitted boolean false. An omitted switch in a complete object must have no contrary default. Losing the whole object is different: a default does not tell us which options the caller supplied. Require a non-nullable command or program source and only known execution controls or display metadata before inferring execution from a recording alone. An invalid launch default needs an explicit valid override.

`compileProjection` owns the transition from admitted JSON to effective arguments. Give object matchers only the effective object, after excluding file context from operation matching where applicable. Keep freeform inputs separate. Prepared calls, callbacks, snapshots, recorded children and trace supplements use this entry point. Pass the same effective input to cell role selection, including continuations that lack a specialized request. Do not let a matcher opt in to normalization or retry a rejected request as an omission.

Keep the saved input separate for inspection and identity. Determine line encoding from the original `raw` flag. Bind file context from the original call and, for each literal edit, from its original item **before** interpreting the operation fields. Normalize one level at a time. Never infer a local file from a dropped directory or strip apparent anchors when encoding is uncertain. Keep the path and literal text.

`schema.ts` omits an optional null only when Pi's handling of the declared property establishes omission. Apply the rule once at each supplied object boundary that Pi visits, including literal array items and settings. Reuse unchanged objects. Do not erase required, undeclared, unresolved or genuinely nullable values. Do not walk into a parsed string, a guessed union branch or a default object as though Pi had received it there.

Interpret retained values by role:

- An omitted native read offset starts at 1 unless a competing default is possible. `default: 1` agrees with that start, without inventing an explicit request. A retained null offset or limit is unknown. Only independent range evidence can number a result with an unknown start. A footer must agree with the returned lines. An empty payload alone does not establish a blank line; an explicit count of one can. A particular implementation's arithmetic on null is not evidence about another tool.
- Select the array declaration separately from the supplied value. Keep valid arrays, including empty ones, under nullable declarations. An absent or explicitly nullable filter supplies no known scope. A null alternative does not override a concrete target. Without any required target, or with malformed supplied items, decline the interpretation. This applies to paths, exclusions, command arguments, edit alternatives and web targets.
- Optional `dump` and `validateOnly` switches can be inactive under a nullable declaration with neutral defaults (false or an accepted null). Unknown or competing modes cannot choose an action. A retained null `apply` never requests a preview. Preserve the rewrite even when its intent is unknown.

### 3. Join traces to recorded activity, not the reverse (G1, G3)

`projectCell` iterates the current parent's recorded calls. A trace may add evidence only for a settled child with a unique native ID, one matching singleton trace reference, the same name and a finished trace without a trace error. Check the cell identity first. Cumulative traces cannot create or duplicate activity.

- If the recording kept input, use it. When the trace also supplies input, compare the original values. Equal action projections do not prove equal recordings.
- If Pi omitted input, its byte count checks consistency, not identity. Separate the recorded family label from permission to supplement an action. A declaration that lets the input choose an operation or mode keeps its family label, without reconstructing that choice, its targets or its suboperations from a trace. A trace can supply a command for a known launch, but cannot decide execution versus inspection or polling versus sending input. Require the same byte count and ordinary request interpretation for the declaration. Reject a contradictory or invalid supplement **and its dependent result** while keeping the native action and status.
- With no trace input, a matching non-preview result can still supply an exit for a launch with usable controls or a receipt for an established poll, send or stop. Check all reported session identifiers against the target. An unknown session cannot receive a receipt. A failed child can add only a consistent nonzero exit or signal from an error delivery. Preserve the failure label for launches and session actions, show the exit detail, and withhold output and termination receipts.

A preview can result from clipping the input alone. A nonblank `failure_message` or `failureMessage` on a matching final trace still establishes failure if the report belongs to the call. Check each channel against the recorded request. Accept an unscoped diagnostic, or one for the requested session. A launch has no requested session, so a preview cannot attach a session-specific failure to it. Missing reports could contradict a process state or receipt; never derive those, command text, or body content from the preview. Check any supplied trace input for consistency even when it cannot enrich the request. An explicit negative control can still rule out a success mark. A clipped override cannot establish usable controls. Reject non-boolean preview markers.

Use the declaration to distinguish a selector from extra data. The same spelling can be an inspection switch in one tool and unrelated data in another. Keep the declared command, required fields and known constraints in the comparison. An empty string can be a valid command argument even when the tool rejects it. Do not try to implement every schema keyword. An interpreter that Tool Views cannot decode does not change the operation. Whether supplied or defaulted, a permitted negative number can accompany a call failure without supplying a valid duration or a process observation. Missing arguments do not erase a fixed run, but they cannot prove that the caller overrode a negative default. Limit the result to call diagnostics in that case. Use a neutral mark unless the call failed. A valid override restores process reporting even if unrelated data hides the command. A contradictory default still needs a valid override.

An opaque interpreter or extra field only needs to be consistent with the declaration. In a choice of alternatives, distinguish a confirmed match from a possible match. Two proven matches contradict `oneOf`, but two branches that differ by unchecked patterns may still admit the actual value. For an opaque array or object literal, use its kind and any known bounds. Matching kinds leave the contents unknown. Reference identity does not survive serialization. Never run a caller’s pattern to decide this or infer syntax from an uncertain match.

Keep original arguments available for inspection. A supplementary input with additional data can corroborate a fixed launch but cannot reconstruct the command. A closed declaration rules out additional fields in that supplement. This differs from a historical invocation that actually retained the old `timeout` alias alongside a `timeout_ms` declaration. Keep that compatibility rule on the original input only. A session with a known target can retain a local failure without selecting a session action.

Distinguish a preview of the whole trace from truncation of an individual report. If a trace’s `details` or `structuredContent` object carries `trace_truncated: true`, even a seemingly unscoped failure there may have lost a different session’s ID. Ignore that channel and apply the preview restrictions to the intact one. Do not interpret the marker on a direct delivery.

Use only child summary facts in the activity list. Keep the parent's body separate. Replacing a result invalidates its old supplements and receipts, including on replay.

A linked card with the recorded arguments but no result of its own uses the same shell outcome as the parent’s activity list. Key the ordered activity by the recorded child in this parent publication, not a reusable tool-call ID. Capture the parent publication at attribution and share its projection on first display or inspection. Do not read the branch during paint. Pass only the producer failure, process observation, output receipt and termination report to the title. Neither the child’s native error flag nor its delivery changes. A successful check of a process that exited unsuccessfully still reports the check and the exit.

A result accepted on that placement supplies its own facts without a field-by-field fallback. An unfinished or unlinked call, an omitted request, and a consumer-owned snapshot cannot borrow the summary. Recompute it when the parent publication changes; suppress it while the link is suspended.

### 4. Match the live report to its delivery (G2, G3)

Pi can pass both `details` and `structuredContent` at execution end, then pass only content and details to the renderer and save only those fields. On a direct card, keep the missing channel as an observation of the final delivery, separate from the callback and the stored message. Use it only on the same uncontested assistant route and slot, for a placement predating settlement. A matching callback or saved result must establish the same visible payload, outcome and compatible timing. No value match can establish ownership.

The saved result still replaces every provisional field. Never override a supplied channel, restore a discarded callback, or transfer event data to another placement on replay. A changed result takes precedence. Keep the extra report on the live route, not in session history, reloaded delivery fingerprints or the shared replay projection. A tree change ends the supplement even when the host reuses the same component and content array. Nested and snapshot deliveries retain their own authority. Resolve the resulting channels together before deriving receipts, process state, diagnostics or presentation.

### 5. Resolve reports by subject and meaning (G2, G3)

`projection/result` resolves fields for one invocation and scope before titles, diffs or bodies use them. Channel order and repeated identical reports must not change the conclusion. Repeated operations still count separately.

- **Field agreement.** Resolve `output` and `applied` independently across channels for the same subject. All absent → `undefined`. Only nulls → unknown (`null`). One distinct typed value plus any nulls → that value, including `""` and `false`. A wrong type, competing concrete values or incompatible subject blocks the claim. Neither field retracts a value by reporting null.
- **Output.** A confirmed empty string means no new output. Use structured text once when content supplies no body. Keep attributable diagnostics even if output is empty, conflicting or unknown. Do not replay untrusted output via the general details fallback. A failed delivery cannot certify receipt. Resolve explicit process reports across both channels first. Output with a session identifier can imply activity only in the absence of contrary evidence. An explicit exit survives even if the other channel supplies output. An explicit running report and an exit conflict. Rejected output cannot establish activity.
- **Invocation diagnostics.** A tool can reject an option before it starts or contacts a process. Resolve the requested session number independently of the action. Keep diagnostics without a session ID and those matching the target, even when the action is unknown. Never attach a foreign or disputed session’s fields to the card. An unscoped diagnostic from the other channel still belongs to the call. Use the same scope for producer failure reports and their text. The host error flag belongs to the invocation independently. Inspection retains both originals.
- **Process reports.** A recorded launch without command text is still a launch. A rejected launch or unknown session action cannot establish process state or a receipt. Cross-check the session IDs on both channels before using process facts. The output value, successful delivery receipt and visible body are separate: an error can supply text without proving delivery, and an empty string can certify delivery without painting a line. Only a successful call can imply continuation from output or chunk metadata. Explicit running, exit code and signal reports stand on their own.
- **Capture.** Saving the full output is separate from running the command. Keep distinct storage errors from either channel under one meaning, whether or not the producer already printed them. Show each reason once without marking a successful command as failed.
- **Body selection.** Keep tool output and relevant diagnostics on the card. An error can explain a failed call even without output. Repeated delivery of the same diagnostic need not add a second copy. Leave unrelated details in [inspection](../../specs/tool-cards/spec.md#requirement-read-only-inspection), including when no body can be shown.
- **Intent and effect.** Only an absent report permits fallback to request intent. A reported application rules out a preview-only label. Intent alone never proves a write.
- **Change outcome.** Keep call reports separate from file reports. `partialFailure: true` qualifies the extent of the change. With a failed status it means failure with possible partial effects. Without failure it prevents a clean success. Opposing completion and failure reports remain visible as a conflict with failure evidence, never a green success. A file failure alone stays scoped. Host errors remain errors.

Derive the call conclusion (unreported, complete, partial, failed or conflicting) from the scoped reports. Use a warning and non-success background for conflicting reports without choosing a winner. A host error takes precedence. Fold clean receipts only when neither the call nor any file has an adverse report. Preserve reported paths, diffs and error text. Incomplete target coverage does not erase completed siblings or prove a search found nothing.

## Risks / Trade-offs

One record with every field nullable would allow a poll without a target. A single validity flag would discard the run with its command. Normalizing the saved object in place would also change trace identity. Keep the existing action variants, normalize only the fields each role owns and retain raw evidence separately. Revisit field agreement if a supported producer defines null as a retraction.

## Migration plan

Change the internal request and result representations together with their consumers. Keep the host, presentation and row responsibilities in the existing architecture. No new component, public type or stored state is needed. The [tasks](tasks.md) exercise both directions: remove one fact while preserving its siblings, then hide a known value and restore it without changing the facts.
