# Card attribution in the Pi renderer

## Context

The [proposal](proposal.md) describes how Pi can send a child’s result to
a direct card. A card can also get the right child but the wrong result:

1. A parent starts `read(a.ts)` and returns without waiting for it.
2. A `message_end` handler changes the recorded request to `read(b.ts)`.
   Pi appends the parent result with the child still unfinished.
3. After `turn_end`, the read of `a.ts` finishes. The execution event and
   card’s result callback carry the same content array.

Both observations describe the read of `a.ts`. Even if the first card
mounts after the correction, it should show the confirmed `b.ts` request
without the old body. Without the correction, the receiving card should
show `a.ts` and the late result.

The [model][model] keeps correction history with the invocation, even
when no card is mounted. Each placement keeps its own renderer results.
The [interaction views][views] show how delayed events, revisions and
snapshot handoff affect what a card can display.
The [tool card](../../specs/tool-cards/spec.md) and
[composition](../../specs/card-composition/spec.md) contracts stay in force.

[model]: ../../../architecture/model/tool-cards.c4
[views]: ../../../architecture/views/tool-cards.c4

## Goals / Non-Goals

**Goals:** Use one evidence policy for standalone Pi, Pi-Bolt and PiG. Keep
confirmed requests useful when a delivery is suspect. Preserve the ordinary
view and keyboard inspection when a host cannot support richer interpretation.

**Non-goals:** Changing dispatch, creating missing cards, recording a second
history or controlling host-owned images. The host owns execution and storage.
Tool Views requires no transcript extension, handshake or host-specific fork.

## Decisions

### Split the decision at the lifetime boundary

Rereading the branch tells us what Pi saved. It cannot tell us that the
child started with different arguments or which card received a body.

| Owner | Facts and decisions |
| --- | --- |
| `src/host/source.ts` | Index the branch. Report assistant slots, declarations, result entries, child records, window membership and unique stored assignments. |
| `src/host/invocation-continuity.ts` | Link streams and attempts to branch entries. Track competing senders, sample origins and progress. |
| `src/host/parent-writes.ts` | Freeze notices before handlers finish. Reconcile them against the branch and maintain holds and restrictions independently of mounted cards. |
| `src/host/card-attribution.ts` | Bind one placement, check its own receipts and select the facts it may publish. |
| `src/display/row.ts` | Publish one frame to the card, inspector, controls and Native slots. |

`src/host/runtime.ts` normalizes Pi inputs and schedules branch reads,
file reads, timers and redraws. The session transition updates the index
and reconciles writes using the facts captured at notice. The placement
transition is a pure function of its previous state and current evidence.
It never reads the branch during paint.

```text
(continuity, host observation, branch evidence) → continuity′, affected occurrences
(placement, branch evidence, continuity view, callback?) → placement′, frame
```

Advance continuity once per host change. Each affected placement reads
the same decisions. A renderer callback changes only its own placement.
Neither transition imports the runtime or display.
The runtime cannot grant a delivery that either decision withheld.

### Keep identity separate from lookup

A **placement** pairs Pi’s call and result slots through shared state.
It binds to at most one Pi **invocation**. A correction can change the
request without changing the invocation. Each revocation starts a new
**edition**. An **attempt** is one execution of one request. It can
outlive its edition, its parent’s turn and every placement. A **sample**
is the result data supplied with an execution update or end. A **receipt**
is one placement’s observation of a result through `renderResult`. Pi can
forward one sample to several placements, replay it or never deliver it.

Continuity gives a live slot a handle scoped to its assistant stream and
content ordinal. Refine that handle in place only on a unique continuation
from the stream’s anchor to a session, assistant entry and ordinal with
matching ID and name. Carry pending writes, attempts and conflicts with it.
Failed reads leave the handle unresolved. Never merge slots by raw ID.

Pin a direct result by entry ID once assigned. Identify a child by its root
slot, the root’s result pin when known, and a unique child ID and name under
that root. Replacing a pin ends the old binding, even under the same slot.

```text
Authority    = Pi(placement) | explicit(identity, snapshot)
             | withdrawn(reserved identity if any) | retired
Pi binding   = open(origin) | direct(slot) | child(root slot, child ID, name)
Source check = unavailable | ambiguous | present(facts) | gone
Pi frame     = hidden | ordinary(permitted supply)
             | attributed(confirmed facts, optional delivery)
```

`present` includes a call still awaiting a result. `unavailable` means the
source could not be read; `ambiguous` means there is no unique answer.
Neither proves `gone`. Withhold facts that need the missing check, keep the
binding and unresolved holds for retry, and never publish a half-built index.

### Attach early mounts to the first session

Pi can rebuild the selected chat **before** the new extension instance
receives `session_start`. This happens on `/resume` and `/reload`.
The first attachment is not a transition away from a previous session.
Distinguish the two by whether this runtime already has a manager, not by
the event reason or whether the manager object changed.

An early Pi mount has a placement but no session authority yet. Keep the
first argument identity, a copy of the input and the current renderer
observations on that placement. Capture values at receipt; retain object
references only for identity. Do not publish provisional Pi facts. A
snapshot admission or withdrawal takes the placement out of this path.

On first attachment load settings, consume any reload conflicts and index
the selected branch once. Resolve each early mount as if it had arrived
just after that read. Check content identity against the attached session’s
delivery history. The saved result wins for a confirmed direct slot; an
unlinked copy can use only independently valid supplied fields. Publish
all decisions before notifying any component. The host need not redeliver
either callback. A failed initial read follows the usual prefix rules;
it does not give the placement an open window onto future calls.

Once attached, a new start or shutdown still retires all prior placements.
Replaying one of their state objects must not create another placement.
Only the existing negative delivery handoff survives reload.

### Discover once, then revalidate

Normalize missing fields separately from `null` input, empty IDs and zero
duration. Follow a present parent edge, even if its ID is empty. A missing
parent field proves neither role. Never parse `p/1` or branch on host name.

At the first attached call **or result**, capture the session, branch tip,
open stream and pending parents. Check result-first arguments too. Keep a
prefix position, not a branch copy. Retry a captured tip against continuously
shared ancestry. If the tip was unreadable, the last verified prefix is at
most an upper bound: require evidence of continuity through the gap. With
no such anchor, only a stream already observed at mount can establish a
link. Do not backdate a later branch. Ordinary display remains subject to
all known disputes.

While open, resolve candidates in this order:

1. **Direct evidence.** Follow an observed argument reference through its
   stream position, even if a later handler clones the assistant arguments.
   Verify the committed slot, ID and name. On replay require a unique stored
   reference. Check waiting siblings at the first verified start even without
   an incremental update. A matched slot does not certify a complete request.
   Use the [request and declaration rules](../../specs/tool-cards/spec.md) at
   that assistant’s branch prefix, or the root assistant’s for a child.
2. **Competing origins.** A verified direct reference beats an ID-only child
   match unless a rival shares that reference. Check aliases in both orders.
   Equal values cannot prove ownership. A mismatch rules out a literal copy
   only for faithfully comparable fields when no stream or rewrite could
   explain the difference. A lossy conversion excludes nothing. On replay,
   account for observed corrections without guessing at unobserved values.
3. **Child evidence.** Only for a still-unbound card, follow observed parent
   edges or a unique retained child record. Require a positive link and no
   unresolved rival. A pending namespace such as `p/?` is activity, not a
   child. Count a verified live-to-stored continuation once. If an open parent
   could supply this child, wait for evidence about that parent instead of
   adopting an older namesake. A second plausible origin still blocks the link.

For example, a direct read of `a.ts` cannot explain an exact copy of `b.ts`
if no rewrite is possible. A uniquely recorded child reading `b.ts` can
still use its root’s declaration. Conversely, a bridge such as PiG can
deliver a copy of `a.ts` with no link to the direct slot. Show uncontested
data in the general view without importing either declaration or result.

A later edge can resolve a parent pending at mount. To exclude a rival,
look for positive evidence. For example, trace an unshared argument
reference to another slot or verify that the rival started too late to
supply this card. A missing start and an empty final list do not suffice:
one handler can delay the start notification past the write and another
can remove a child. Without a distinction, stay open and show only
independently usable fields. Losing a rival on a fork cannot break a tie.

Once bound, revalidate only that occurrence and result. New conflicting
evidence can block use, never redirect the binding. Confirmed departure or
a different result entry under the same assistant slot retires the placement.
A new placement can recover local choices for a proven invocation, never an
old placement’s delivery.

### Guard the delivery route even when no child mounts

Pi can route an update or end by raw ID alone. Continuity answers three
questions from public events and branch reads without consulting Pi’s
private pending map.

| Question | Evidence |
| --- | --- |
| Who can receive a callback? | Waiting slots, eligible starts and chat rebuilds open dispatch intervals. An end can consume the wrong slot. Pi clears pending recipients at `agent_end` and `agent_start`. |
| Who can still send events? | Track attempts across turns, runs and branch changes until an attributable end or other proof that no more events can arrive. A saved outcome is insufficient. |
| Which sample arrived? | A result can still be in transit after its sender finishes. Check its origin separately, even if the same ID now has only one sender. |

Include waiting siblings and argument updates. Two direct slots on one
placement can conflict before either sends a result. A rebuild **during**
a run can register unmatched calls from restorable assistant messages
(excluding aborted and failed ones) without another start. A restore
before `agent_start` does not keep those recipients open into the run.

Pi’s interactive UI skips a nested start with a nonempty parent ID, but
an empty parent ID lets it mount `/1` in two successive runs. Even a
complete first record does not mean the first result reached its card.
Pi waits for extension handlers before it forwards a nested event to
the UI. Either of these delays can send the old result to the new card:

- **Before Tool Views:** the earlier attempt can still explain the end.
  If several attempts fit, do not assign it or stop a clock by recency.
- **After Tool Views:** the sample already belongs to the earlier attempt.
  Reject it on the new card, even if the new attempt is the only one left.

Close a group of overlapping attempts only when no sender can still
emit an event. Keep the live edges for each parent independently of this
count. A direct start, a mismatched end or another parent using the same
ID can dispute delivery, but cannot erase an observed child from the
comparison with its parent’s first record.

Counting ends works only with one end per start and no gaps or duplicates.
Closing the group frees the route for new senders. It does not tell us
which attempt finished successfully or which samples are still in transit.

Check both callbacks before the first frame and every later publication,
even if they precede the event listener. Reject foreign arguments, body,
details, completion, error and timing regardless of tool name. Preserve
independent requests and identifiable deliveries. A callback can narrow
its own card’s permissions but cannot change a sibling’s route.

Settle a bound direct card from its own unique result in the assistant’s
window, even after the host stops delivering callbacks. Replace the whole
provisional result. A missing duration stays absent. Never fall back to the
old callback after a failed read. Duplicate slots with no unique assignment
keep their confirmed requests without a body.

### Locate the write before deciding what it revokes

Keep two questions separate:

- **Notice → result entry.** Continuity keeps each notice, its pre-write
  boundary and the possible targets. Check them against the raw result
  entries in the relevant assistant windows. Pi 1.4.0 and 1.10.0 can retain
  the announced message object on append. Use that link only when unique.
- **Result entry → call slot.** The branch index keeps those entries even
  when no slot can claim them. Only a unique assignment by ID and name
  within the window supplies a saved direct result.

For example, two `codemode` calls in a later assistant message can share ID
`p` or even `""`. Both writes can be proven new without knowing which result
goes to which slot. Neither supplies a direct body. Neither revokes the
previous turn’s child.

**At notice.** On Pi 1.4.0 and 1.10.0 the observed path is `message_start`,
`message_end` handlers, then a new entry. A handler can replace the message
before append. Treat notice of a change to an existing entry as a separate
case under the [replacement contract](../../specs/tool-cards/spec.md#requirement-recorded-parent-replacement).

Track one write per `message_start`. Freeze what Tool Views sees at that
point: list presence and completeness, child IDs, names, multiplicity,
inputs and outcomes. Handlers can mutate the message in place. Match a
`message_end` only when unique. Freeze its facts separately as hints for
locating targets. Keep unmatched notices separate. Only the settled branch
supplies the final record.

A start for one verified open slot without a result is a possible first
write unless evidence also points to an edit. Mask only contradictions for
that slot. For possible revisions, missing starts or conflicting notices,
hold every plausible target, including parents without an earlier child list.
A hold hides affected cards, including newly mounted ones. Intermediate
hints can suspend an open placement but cannot bind or retire it. Discard
disputed fields received during the hold. Do not queue them for release.

**Settlement.** A notice, microtask, checkpoint or changed tip alone cannot
release a hold. Recheck the relevant window and pins even at the same tip.

- **First write:** a new entry uniquely linked to the notice proves append
  after the handlers. The next sibling’s start can prompt that check.
  Exclude an older pin only if the notices are accounted for and the pin
  still checks out. Equal text, counts or an unrelated append cannot exclude
  an edit.
- **Possible edit:** require a boundary that follows this write’s handlers
  and a successful read of the settled entry. A sibling start cannot prove
  this. Use the enclosing `turn_end` or `agent_end` where it closes the
  write interval. At `turn_end` verify `messageEntryId` and check
  `toolResultEntryIds` individually. Missing IDs can leave gaps. Never zip
  arrays by position. Retry failed reads against that boundary.
- **Unmatched notice:** on verified closure, reconcile the possible targets
  even without the missing event. Otherwise keep the hold. A retry must not
  publish through a newer write.

**Removal or omission?** Compare the same write’s initial list, live
evidence and settled record, even on retry with no cards. Pi marks a
list incomplete for unfinished calls as well as for recording limits.

- Match the initial list to the settled entry and compare members under
  the same root. Losing a uniquely identified member is a removal, even
  if both lists say `complete: false` or the entire summary disappears.
  A complete list that omits a child known to belong in that snapshot
  also establishes removal.
- If the initial list never included the child, absence from an incomplete
  first record alone leaves a compatible live delivery intact. Pi can omit
  a whole call at the count limit or keep just `argumentsBytes` instead of
  the input. The latter still records membership.
- A child seen only in an intermediate edit is a hint. Do not infer
  removal from that hint, an ambiguous match or a failed read.

| Evidence | Effect on the invocation |
| --- | --- |
| Independent write | Lift just this hold. Keep the earlier request, result and timing if nothing else displaced them. |
| First record | Pin a unique assignment. Revoke disputed facts on a correction or conflicting outcome. Confirmed removal retires a bound child and restricts later mounts. Omission grants nothing new. |
| Revision of an existing entry | Revoke the prior delivery even if the request text matches. Restore only confirmed facts. Confirmed removal retires a bound child. |
| Completed write with several possible targets | Preserve facts valid under every assignment. Revoke the remaining disputed fields. Do not choose by order. |
| Incomplete observation or failed read | Keep the hold for retry. A failed read is not an empty branch. |

### Carry restrictions across mounts

Track each outstanding write separately. A **hold** masks a card until
that write settles. An independent write can release only its own hold.
**Revocation** discards disputed fields and unmatched samples and requires
proof for each new body. Lifting a hold cannot undo it.

Before pinning, keep restrictions with the live handle or the unresolved
write’s possible targets. After pinning, key them by session, assistant
entry, slot ordinal, result entry, child ID and name. When assignment is
ambiguous, keep the possible associations with raw entries.

Check restrictions **before ordinary fallback**, even if no owner was found:

- For a bound card, check its own occurrence. For an open card, use child
  ID and name to query both the branch and the restrictions under roots
  in scope at mount. Include removals even if the branch lists no children.
  Use these restrictions to veto disputed fields, never to prove an owner.
  An unconfirmed hint expires with its write. It cannot reserve an ID,
  and its expiry cannot bind an existing card to a different parent.
- Test the input and result separately. If a removed child could account
  for both, hide both. A byte count alone cannot identify an input.
  A later copied call with the same ID and name may therefore lose even
  ordinary display. Remember the distinct comparable inputs invalidated
  under the same pin, not just the latest one. If history is unavailable,
  withhold the affected fields until the restriction’s scope can be checked.
  A different input alone cannot identify a callback body. A distinct
  verified slot or an independent delivery can establish its own fields.
  Neither a new turn nor a copy does so.
- Verified departure retires the affected placements even during a hold.
  Drop receipts and positive permissions. Keep restrictions and unresolved
  writes dormant for the absent pin. On return to that pin, recheck them
  before displaying a new card. A different pin under the same slot does
  not inherit them. Keep restrictions across checkpoints and runs. Discard
  them at session retirement.

First binding is not a correction. Recheck the placement’s receipts against
the binding. Drop an unproven body and advance the local generation so its
replay and dependent state cannot follow. This does not revoke a sibling’s
result or ban copies of a distinguishable, uncontested new sample. A
placement that bound before receiving any body has nothing to discard.

### Keep the execution tied to its request

Pi 1.4.0 and 1.10.0 run the nested call recorder **before** awaiting
the start listeners. At `message_start` for the parent result,
`takeRecord` snapshots the list and releases that parent’s counter.
The parent can return and the run can end while a child is still active.

Continuity keeps each start’s parent edge and request, plus the possible
origins at launch. Use the live stream and the initial write together:

- **Delayed start.** An initial `unfinished` member can precede its
  `tool_execution_start` notification. Keep that member’s pre-edit
  request facts. Compare the delayed start with the original parent
  edge, member and input. The flat list identifies the root slot, not
  the immediate caller. Reserve unfinished members by root until their
  actual start supplies that edge. Count a unique continuation once, in
  its original edition, even if an unrelated turn has begun.
- **Late completion.** `tool_execution_end` carries no arguments. Resolve
  it against outstanding attempts, not the latest child list. If the
  request survived, the card can use its own uncontested late result.
  After a correction to `b.ts`, finishing `a.ts` supplies no body,
  status or time for `b.ts`. Changing the path back to `a.ts` does not
  restore the old edition.
- **New execution.** Before Pi takes the record, a second child of `p`
  gets `p/2`. After `takeRecord`, calling `read(b.ts)` through the same
  context can produce `p/1` again, in a separate record. It does not
  rerun the corrected `p/1` even if the first attempt has finished. A
  still-running `p/1` can start its own child after the root snapshot.
  Follow that live edge when unique without adding a member to the saved
  list. These IDs illustrate the ordering; they are never parsed.

An unassigned start competes with a stored namesake during discovery,
even without a card. When a delayed start and a new execution both fit,
leave the origin unresolved. Mark the delivery conflict on both streams:
neither card can rely on a result that reaches it before the execution
listener runs. Later evidence can narrow the choices but cannot move an
execution to a new edition.

### Match progress with a local receipt

An execution event can advance **progress**. Only a local receipt supplies
a provisional body. An attributable end displaces partial output even
without a final receipt. It cannot turn partial text into the final body.

**Compare what crossed the boundary.** Pi 1.4.0 and 1.10.0 pass `content`
and `details` to `renderResult`, with phase, error and available timing in
options or context. Normalize these fields at observation. Compare the
common projection, including phase, and reject conflicting supplied metadata.
Keep missing time distinct from zero. An event-only `structuredContent`
neither vetoes a matching callback nor becomes visible through it. Unreadable
values are not evidence of equality. Ignore unsupported details for an
otherwise matching same-event body. Do not use them to match a copy.

**Uncontested delivery.** Without a dispute or prior restriction, keep
independently valid renderer results even if the host sends no execution
payload. A faithful copy can match for display. An event without a
comparable body still constrains phase.

**Reused route.** Continuity records the possible origins of each event
sample, even if no card receives it. The runtime indexes this evidence
weakly by the `content` array that Pi forwards, not by the event or
result wrapper. Keep conflicting origins ambiguous. Card attribution
checks each receipt against those origins and its own discarded samples.
Snapshot the projection on each observation: an attempt can mutate an
array or return it again at completion. A new phase is a new sample,
not another sender. When two calls share a constant array, its identity
can no longer prove a delivery. Independent routes may still compare the
common fields as for a copy.

If a callback could be a replay, wait for its own matching event before
showing it. When the outcome is disputed, show the independently confirmed
request without claiming the tool is still running.

When a host copies data, keep the route conflict separate from the weak
index. A missing key or equal text cannot clear it. Compare the observable
fields: if both an earlier delivery and the current attempt fit, withhold
the disputed fields. Without a revocation, a copy can still match when
independent evidence rules out earlier deliveries. If Pi drops the
current result, its end cannot supply the missing body.

**After a child’s delivery is revoked.** Require all three links for a new
provisional body:

1. **Request → execution.** The execution must independently identify this
   child of this pinned parent in the reconciled edition. Pi 1.4.0 and
   1.10.0 supply no such link for a new start after the parent record
   closes. Matching IDs, arguments and a single remaining attempt are
   insufficient. Show only independently confirmed facts. Exercise a
   positive execution link in a simulated transition, without adding
   a host API. The existing snapshot API transfers authority separately.
2. **Execution → sample.** Require an update or end from that attempt.
   The event and receipt must both follow revocation and the last release.
   Never pair across a hold, disputed route, handoff, departure or intervening
   sample. Progress during a hold can displace a partial but cannot authorize
   a later receipt.
3. **Sample → placement.** Require the same `content` array and matching
   observable fields. Reject aliases of displaced samples and competing
   deliveries. A copy, changed text, completion flag or missing previous
   component cannot prove freshness. Grant only this result, once per
   receiving placement. Never restore disputed input.

**Listener order.** Keep the current event’s comparison evidence apart from
each placement’s candidate. Either listener can run first when an optional
layout mounts a renderer through Pi.

- **Event first:** displace an incompatible result, not the request. A
  placement can mount between event and callback. A mismatch does not
  consume the event.
- **Callback first:** retain a distinguishable new candidate on that card
  even if it conflicts with the preceding partial. Withhold it while the
  conflict lasts. When the event confirms the match, publish and schedule
  redraw without waiting for another callback.

Pi can replay a cached result on resize with exactly the fields and array
of an `updateResult` call. A replay cannot displace a candidate or renew a
grant. If a callback is indistinguishable from a discarded sample, do not
use it to anticipate an event. Keep a still-authorized display intact.

### Transfer one placement, not the invocation

Mounting a child through Pi needs no
[parts API](../../specs/card-composition/spec.md).
Extracting parts changes layout only. The row checks `admitNested` against
its reserved identity. Reject a retired placement. A different identity
withdraws the placement and returns `false`.

On first admission or withdrawal the row invokes a bound detach callback
before notifying readers. The runtime drops this placement’s Pi receipts,
subscriptions, timers and file recipients. Keep invocation continuity and
captures needed by siblings. On admission reserve the identity and publish
only the snapshot. Pi callbacks and delayed reads cannot fill an omitted
result or replace explicit null input. `withdraw()` hides and disables the
card, keeping its reservation. Only an admissible snapshot can reactivate it.
Session retirement ends both lifetimes.

### Publish one decision to every reader

Resolve competing inputs in this order:

1. Retirement wins, including verified departure of a Pi pin during a hold.
   For a detached card use only its snapshot or withdrawal state.
2. Hide a suspended Pi card. Otherwise prefer verified saved direct facts
   over provisional fields, even if the live route is contested.
3. Check remaining fields against the binding, route, edition and local
   generation. Show a confirmed request without a body if necessary.
   Ordinary display can show independently valid input or output alone.
   Never splice fields from different possible owners. With nothing
   permitted, hide the card and disable its actions.

Publish only selected facts and their identity, not a source object from
which a reader can recover withheld data. In particular, a cached direct
presentation in `src/host/prepared.ts` can include a result. Attach it only
to the matching committed frame. A request-only frame needs a request-only
projection. Caches accelerate an authorized read; they cannot decide it.

Stage all affected frames and invalidate stale handles before notifying
any card. Pi 1.10.0 can flush arguments inside `render(width)` where 1.4.0
calls back during `updateArgs`. Use the current index there. Coalesce
notifications outside the renderer stack. Never invalidate a sibling
synchronously during paint or count a reentrant redraw as delivery.

Keep two display lifetimes separate:

- **Publication.** A new frame invalidates old actions even if Native state
  survives. Recheck the current publication on interaction and delegated
  invalidation. On each paint record the exact bounds of each interactive
  slot. If the saved result appears below the call without a result callback,
  keep both targets. Translate a click only inside the matching region;
  padding and the bottom rule do not belong to either delegate.
- **Native state.** Preserve the shared state and each slot’s previous
  component while the same owner can keep using the previous data. Adding
  a saved result or confirming a matching provisional one qualifies. A
  correction or removal of previously exposed data does not. Reset both
  slots and shared state together on incompatible replacement, revocation,
  handoff, withdrawal or retirement. During a hold disable the delegates;
  reuse them only if the previous permissions survive.

Pass Native the selected arguments in both positions, consistent flags in
context and result options, and the host’s rendering helpers. Use local
rendering when delegation is unavailable or unsafe. Throwing can trigger
host fallback. Inspect the selected placement’s current frame. Check clocks
against its own progress. Start file capture only for an eligible live
request with an unambiguous target. On completion recheck each recipient’s
placement, authority, edition, local generation, request, plan, result and
capture separately.

Pi’s HTML renderer serializes a partial call before asking for either
result layout. A saved result alone does not mean the callback was lost.
If a newly mounted partial call is painted on its own with the result
already saved, give the host the rest of that synchronous render pass to
claim the result slot. Only a surviving call without a slot needs a redraw.
A card that was waiting when the session committed its result can show it
inline immediately. A mounted result slot always takes over.

Build the inspection list from current publications, not from the number of
live component references. Compare facts only within a confirmed occurrence.
Keep distinct receipts and file observations separate. Bind each menu item
to one row so that a later withdrawal cannot redirect an open inspector.

Use a completed child’s recorded duration on replay, independently of the
parent’s completeness. Live execution timing takes precedence. A duration
does not authenticate a body or carry across a disputed request.

### Laws for reviewing the transition

Label histories by actual execution and field origin independently of the
adapter. Use SDK traces for stock Pi, distinguish optional layout callbacks
and test bridge copies and existing-entry notices separately. A synthetic
notice tests the contract, not whether stock Pi emits it.

**Erase placements.** For fixed host events and verified branch reads,
drop every renderer and layout operation, leaving zero placements:

```text
continuity(run(trace)) = advanceHost(erasePlacements(trace))
```

Check this with a common continuation: mount a card and offer the same
callback. A correction must still bar the old body. Conversely, inserting
a receipt on card A must not give card B a body. Removing other placements
leaves a retained card’s facts, controls and next delivery decision unchanged.
Keep nested execution, clock, choices and settings fixed. Compare both
omission and reordering of independent writes.

**Forget evidence.** Let `q` project a supported history `h` to the host
observations and local callbacks available to the adapter. Let `S(h)`
contain the true ownership and field-origin claims. For a reachable
observation `o`, the strongest sound attribution is

```text
safe(o) = ⋂ { S(h) | q(h) = o }
```

This universal quantification along `q` is right adjoint to pulling claims
back along `q`. Erasing evidence merges possible histories, so the bound can
only shrink. Losing a reference cannot prove a child. A lossy copy cannot
exclude more origins than an exact one. This bounds attribution, not ordinary
display. An impossible observation grants nothing. A correction is a new event.

**Pair by witness.** For an attributed provisional result, consider only
receipts that passed the route, progress and freshness checks. Join them
to requests in the pullback `Requests ×_W Receipts` on the shared witness:

```text
W = (invocation, request edition, placement lifetime, local generation)
```

When execution proof is required, derive the receipt’s first two coordinates
by following `receipt → sample → attempt → (invocation, edition)`. The
placement supplies the other two. If any link is unresolved, there is no
witness. In particular, matching the array proves at most the first link.
The `p/1` reuse above matches every ID and argument but belongs to a
separate record. Joining on those values would admit a false pair.

A saved direct result joins on the unique slot and pinned entry alone.
Each matching placement can use it independently. Ordinary display makes
no claim to an invocation. Two unknown owners never justify a join.

**Swap listeners.** Let `E` be an execution event and `C` a renderer result.
Require the following only if the adapter can identify one route, attempt
and sample in both orders, without an alias or indistinguishable replay:

```text
observe(run(prefix · E · C)) = observe(run(prefix · C · E))
```

Compare the resulting frame and next delivery decision. Intermediate
frames can differ, but **every prefix** must exclude foreign fields.
No hold, rival, new sample, correction or handoff may intervene. In
particular, `E · new run · C` is not a listener swap. After revocation a
copy fails in either order.

**Skip paints.** Transport of existing permissions along observed event
paths composes as partial maps: the empty path preserves each permission,
and `T(f after e) = T(f) ∘ T(e)`. A hold can mask a surviving permission.
Revocation removes it from transport. A fresh grant is a new permission.
If a pin leaves branch A on the way to B, returning to A before painting
cannot revive the card or erase the pin’s restriction. If the only read on
B failed, the adapter cannot infer departure.

Include positive controls: the right saved result must appear and a surviving
request must recover after its last hold clears. Hiding every card would pass
the exclusion checks alone.

## Risks / Trade-offs

- **Missing evidence** → Prefer ordinary data to guessed ownership. If even
  the delivery is disputed, the result can stay absent until a verified
  delivery or stored result arrives. An unreadable source can leave a hold
  in place until retirement.
- **Reload** → Retire placements and rebuild positive evidence from the
  branch. On an in-process reload, pass the new runtime only the counts
  of outstanding senders by route, the IDs of unfinished members whose
  starts are still unconfirmed, and the evidence needed to reject old
  samples. Scope the handoff to the same session manager and consume it
  once. A child missing from the record may still send an end. Neither
  a stored outcome nor a reload drains a sender. An old and a new sender
  on the same route contest both ends, not the next independent start.
  Without continuity, do not infer a clean route from the recorded list.
  Preserve saved results and never transfer a placement, body or permission.
- **Mutable messages** → Recheck announced targets and affected pinned owners.
  Detecting arbitrary silent edits and persisting in-memory corrections are
  outside this renderer’s scope. On restart, the stored branch governs.
- **Long sessions** → Index affected pins and routes. Retain one restriction
  per affected identity, not an edition log. After accounting for an end,
  release working data. Keep the current comparison for active streams,
  weak sample associations and only the facts needed to settle conflicts.
  A sender with no identifiable end can contest its ID until session
  retirement. Neither elapsed time nor branch departure proves it stopped.
  Never keep old bodies alive to reject replay. Losing a weak key cannot
  lift a restriction or establish a match.
- **Repeated work** → Recheck shared slots once per boundary. Use indexed
  prefixes rather than projecting history for each checkpoint. Never read
  the branch during paint. Skip callback comparisons entirely once the
  placement has pinned a direct result.

## Migration Plan

Exercise both transitions against labelled histories. Move stream and route
tracking out of the branch index and write settlement out of the runtime.
Replace the card’s `requireDelivery` flag and competing runtime checks.
Switch both callbacks and all readers to the selected frame together.

The `disputedDelivery` sequence in the [current views][views] covers
the standalone route. Check it alongside Native and composed placements.
Roll back the host adapter and row together. No public API, dependency
or stored session change is needed.
