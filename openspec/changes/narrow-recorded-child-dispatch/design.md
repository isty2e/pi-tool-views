# Design

## Context

Pi can keep many nested cards mounted after a checkpoint. A recorded child still takes its body from its own renderer callback. Treating it like a direct call with a saved result would lose late deliveries.

## Goals / Non-Goals

Keep every placement responsive to its own deliveries, parent revisions and branch changes. Skip unrelated host events without changing attribution, inspection, group layout or media ownership. No new index, persisted state or dependency.

## Decisions

- Keep the existing pending set and weak dispatch table. A visible, settled child can leave the pending set when the branch uniquely identifies that exact member, its outcome agrees with the displayed body and its stream is resolved. A shared ID selects candidates only. Live, omitted, ambiguous and suspended children still take the conservative path.
- Recheck the previous members on a parent write notice, before a changed record is available. On refresh the source index already reports old and new members. Execution and assistant updates target their routes; failed reads, recovery and branch switches retain full reconciliation. Publish all changes before invalidating a view.
- For delayed file context, look up candidate placements by the captured ID before checking the full source key and publication. This avoids a second history scan after a patch.

## Risks / Trade-offs

- A replacement may list no children. Dispatching only to its new members would expose an old body during the write. Exercise that interval and the final correction on multiple placements.
- Several children can share an ID. Leave these on the conservative path rather than inferring an owner, and keep callbacks independent of dispatch eligibility. Recheck grouped patches and native image output on live and restored sessions.
