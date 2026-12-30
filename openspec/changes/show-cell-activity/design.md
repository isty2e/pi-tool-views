# Design

> Historical design. The [cell activity](../../specs/tool-cards/spec.md#requirement-activity-in-a-code-cell-result)
> and [partial card requirements](../../specs/tool-cards/spec.md#requirement-independent-facts-in-partial-tool-cards)
> supersede the original checks on unknown options and matching trace inputs.

## Context

Pi records nested calls per result. Code providers may retain traces across several waits, shorten a trace or omit it entirely. An output block can be a status message.

## Goals / Non-Goals

Keep one result area per invocation. Transcript grouping, automatic completion notices, child placement and reconstructing missing child bodies are outside this change.

## Decisions

- Project output separately from the action. Use the shell's output field or the cell's marked information blocks, rather than treating nonempty rendered text as evidence. Prefer a neutral action when evidence conflicts. A process exit and a failure of the tool itself remain separate facts.
- Capture the current parent's indexed children with the direct result. Project activity from those records in recorded order using the original declarations. An unambiguous native call link can supply session outcome metadata, never a new call or a body. Disregard ambiguous IDs and keep unrelated rows. Do not parse call IDs or keep a cross-turn trace cache.
- Distinguish generic code strings from executable programs using the invocation name and declared input facets, or independent structured language and binding evidence. Bind the name with the declaration when compiling: the same input schema can be shared by a runner and a lookup. Descriptions do not identify execution. Suppress only recognized progress metadata, not ordinary results.
- A cell identifier identifies a target, not an operation. Reserve a continuation at request time only with supporting evidence from the name or controls. Otherwise a file read or patch can still identify its own payload. Later, a marked result or a recording can support a continuation where the request has no other interpretation. Neither authorizes overriding a conflicting identifier.
- To recognize TypeScript, inspect the non-null binding map and format choices. To admit values, keep the original declaration: unwrapping it first loses outer constraints and the distinction between missing and explicitly null. An allowed null option contributes nothing, while an explicit empty map remains a supplied map. Never replace the stored arguments or infer a language from prose.
- A continuation and a shell session share scalar option checks. Trace identity still uses the unmodified input. A string constant or enumeration can identify a cell target without a redundant type annotation. An invalid target constraint blocks the receipt, not membership in the current invocation. A missing declaration is a separate historical route: require a matching marked delivery and allow a text or null display summary, never unknown active controls.
- For one invocation and revision, project request role, ordered recorded activity, output evidence and remaining details separately. A declared continuation needs no result protocol for its recorded children. A conflicting cell identifier blocks attribution, while a missing identifier prevents a receipt. Only a matching, unambiguous trace may enrich a record; equality after dropping optional nulls is not trace identity.
- Check both reported identifiers before displaying progress or activity. A program has no requested target to compare against, but its two result identifiers can still disagree. A null alias supplies no identifier.
- A matching cell ID identifies the target, not the action. Check the effective controls against the available declaration. An unknown active input, missing requirement, incompatible control or possible implicit stop blocks action and receipt attribution. Keep the invocation’s recorded children and original output. A trace can still supply a child’s exit code if it matches that child independently. With no declaration, only a marked matching receipt plus well-formed legacy controls can establish a continuation.
- Invalid continuation controls do not authorize suppressing partial output. The explicit display-intent tag follows the string branch through a nullable wrapper, but does not override a contradictory constraint. A program name cannot settle a second active source or language selector.
- An empty call list and argument previews are progress on a running program, not membership or output. A progress message can stand on its own when there is no body. Keep the supplied details in [inspection](../../specs/tool-cards/spec.md#requirement-read-only-inspection).
- Put activity in the result, not in the call renderer used for source placement. Reuse existing titles and web operations. Keep producer output in its original preview and let Pi display images.

## Risks / Trade-offs

- A saved trace can be stale or truncated. Require agreement with the record before interpreting its metadata, otherwise keep the recorded request.
- Incomplete recordings can omit calls. Label incomplete activity rather than reporting a total. Keep results usable without any trace or declaration.
