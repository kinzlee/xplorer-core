# xplorer-core

Phases 1 to 3 of the Xplorer CRM rebuild. Phase 1 is tenancy, identity, the
role matrix and an append-only event log that replays byte for byte. Phase 2 is
onboarding end to end, and an approval that reconstructs from the log alone.
Phase 3 makes behaviour configuration: sector packs are published, validated,
versioned, pinned and diffed, and two tenants differ by their pack alone.
Phase 4 is the integration spine: an outbox read from the log, delivery with
degraded mode, replay and reconciliation. Phase 5 makes areas plug-ins, so a
new one ships without reopening the core. Phase 6 puts an agent behind the
approval queue: it may propose, and only a person may apply.

Nothing here is a port of the `xplorer-crm-prototype` repository. That
repository carries no licence, so none of its code is reusable; the 10 roles
and 17 feature areas in `src/domain/roles.ts` are the domain facts its `app.js`
described, re-expressed.

## Why these four things first

The architecture map puts the event log in Phase 1 for one reason: if it
arrives after the domain services, every write already shipped has to be
rewritten to emit events, and the approval evidence for anything done before it
does not exist. It is cheap now and expensive later.

Tenancy and the role matrix come with it because every event carries both, and
retrofitting a tenant column to a log that is append-only means a migration
that rewrites history — exactly what the log exists to prevent.

## The gate

**A write is logged, and replays byte for byte.**

Two tests hold it, and they hold different halves:

- `test/replay.test.ts` builds a state twice — forward by running commands, and
  from empty by folding the log — and compares the canonical bytes. This
  catches state that changed outside the log.
- `test/projector.test.ts` asserts what each event type does against
  written-out values. This catches a reducer that ignores an event, which the
  round trip alone cannot: both sides run the same `apply`, so a dropped case
  breaks both alike and still compares equal.

Verified by breaking it. Disabling the `user.role_changed` case fails 3 tests
with both files present, and only 1 with `projector.test.ts` removed.

## The Phase 2 gate

**An approval reconstructs from the log alone.**

`reconstructApproval` takes the events about one application and returns the
record an audit asks for: who submitted, who decided, when, under which policy,
on what evidence, and every attempt the policy refused. It reads no projection
and no table, so it works over a restored backup or an exported stream.

Four properties it holds, each with a test that fails when the property is
removed:

- **Maker-checker.** A submitter holding a decider role still may not decide
  their own application. The refusal is appended before it is thrown, because
  an approval refused for maker-checker is exactly what an audit asks about and
  a silent refusal would answer with nothing.
- **Evidence is what the decider could see.** Documents attached after the
  decision are reported separately, never as evidence for it.
- **A decision is final.** A decided application cannot be decided again, by
  anyone, including a supervisor.
- **A suppressed message is on the record.** Consent and do-not-disturb are one
  gate at send time, and a message held back is an event, so the history can
  show what did not go out and why.

Verified by breaking each one: removing the evidence cutoff fails 1 test,
allowing the maker to check fails 1, and logging suppressed sends as sent fails
4.

## The Phase 3 gate

**A second tenant runs on a different pack, with no code change.**

The same command sequence against two tenants, one pinned to
`insurance@1.0.0` and one to `banking@2.0.0`:

```
insurance + compliance : approved
banking   + compliance : role_may_not_decide
banking   + supervisor : missing_documents ["bvn"]
```

Both differences come from the pack: banking lets only a supervisor decide and
asks for a BVN. Nothing in `src/` knows either sector exists.

That last claim is itself a test. `nothing in src branches on a tenant or a
pack by name` walks every source file and fails on a string literal naming a
sector or a tenant, because different behaviour proves nothing if the
difference is written into the code. Hard-coding the policy back into `decide`
fails 5 tests, that guard among them.

Three properties hold the rest:

- **A published version is never edited.** Changing behaviour means publishing
  a new version and pinning it, so a decision taken last year still names a
  pack whose content has not moved.
- **An approval is read under the pack it was taken under.** Pinning a new
  version leaves every past record byte for byte identical.
- **An invalid pack never reaches the log**, and validation reports every
  problem at once rather than the first.

## The Phase 4 gate

**A connector outage loses no write.**

```
--- connector down ---
  owed            : 4
  far side has    : 0
  health          : degraded (3 consecutive failures)
  wrote during outage, now owed: 6
--- connector back ---
  delivered       : 6 in order [3,6,7,10,14,17]
  owed now        : 0
  drain again     : {"attempted":0,"delivered":0,"failed":0}
```

**There is no outbox table.** The obvious shape is a queue a dispatcher marks
off, but that is a second source of truth, and the failure it exists to
prevent — a write that reaches nobody — is what a table drifting from the log
looks like. So what is owed is a reading: the types a connector registered
for, minus what it has delivered, recomputed on every drain. A restore of the
log restores the outbox with it, which `what is owed survives a restart` pins.

Four properties, each with a test that fails when it is removed:

- **A drain stops at the first failure.** A system of record taking events in
  order would otherwise be handed a gap, and a gap is harder to find than a
  backlog.
- **Both outcomes are events.** A failure that left no trace would make a
  degraded connector look idle.
- **Delivery is at-least-once, never twice from a clean run.** `seq` rides on
  every delivery so the far side can be idempotent; a second drain sends
  nothing.
- **One success clears the failure run**, so a connector that recovers is not
  reported degraded for ever.

Removing them fails 2, 1, 2 and 4 tests respectively.

## The Phase 5 gate

**A new area ships without touching the shell.**

An area declares the event types it folds and keeps its own state; the core
holds that state by area id as `unknown` and never reads inside it. `record`
is the one command an area needs, and it is authorised the way every other
command is, because an area's id *is* a feature of the role matrix.

Two tests hold the gate from both sides. `a brand-new area ships from outside
src entirely` defines a field work-order area inside the test file and runs it
end to end, which only works if the shell takes areas as data. `the extension
path names no business area` reads the store, the area plumbing and the
dispatch block, and fails on a literal naming one — because an area that works
but is also mentioned in the core is an area the core was reopened for.

`src/areas/customers.ts` and `src/areas/cases.ts` are two real areas built that
way: merges that keep a duplicate resolvable, and a case machine where a closed
case stays closed.

**The debt that guard found is paid.** Onboarding, consent and notification
were built into the core in Phase 2, before areas existed. They now fold in
`src/areas/onboarding.ts` like any other area, and the core reducer went from
19 cases to 10. The guard covers the store, the reducer and the area plumbing,
and `onboarding folds through the same seam as any other area` fails if it
ever goes back.

`service.ts` is deliberately not on that list. Its onboarding, consent and
connector commands name their own event types because they carry policy an
area cannot reach: the tenant's pinned pack, the maker-checker rule, the
consent gate. Folding is area-blind; deciding is not.

## The Phase 6 gate

**No AI action reaches a record unapproved.**

```
after the agent proposes:
  segment      : null
  pending      : [ 'p-1 (segment-suggester)' ]
  direct write : AgentMayNotWriteError
after a person approves:
  segment      : high-value
  written by   : u-gov (ai)
  cites        : p-1
```

The prototype had an AI command centre that acted and a breach screen that
reported afterwards, which makes the breach screen the control. Here the
control is earlier. An agent wears a role of its own — `agent`, the identity
the prototype never gave it — reaching only `ai`, and the guard sits in the one
path every command takes to the log. A rule written into each command instead
would be a rule the next command forgets.

Approving appends the asked-for event **with the deciding person as its actor**
and a `viaProposal` reference, so the record shows advice taken by somebody
rather than an agent acting.

**The gate is an invariant, not a path.** `aiWritesOutsideProposals` walks a
whole log and must come back with nothing but refusals; `changesWithoutADecider`
must come back empty. A command added later that forgets the rule fails these
without anyone having written a test for that command.

Removing the properties fails the right tests: dropping the guard fails 2,
attributing the applied change to the agent fails 4, letting a proposal be
decided twice fails 1, and widening what an agent may write fails 1.

## Running it

Node 24 or newer, and nothing else. No build step: Node runs the TypeScript
directly, `node:sqlite` is the database and `node:test` is the runner.

```sh
npm test        # 76 tests
npm run gate    # the Phase 1 gate alone
npx tsc --noEmit
```

TypeScript and `@types/node` are dev dependencies for the typecheck only; the
tests need no install.

## What is here

| Path | What it holds |
| --- | --- |
| `src/domain/canonical.ts` | Deterministic JSON. The hash chain and the gate both depend on one value having one spelling |
| `src/domain/roles.ts` | 10 roles, 17 features, `authorize` as the only way in |
| `src/domain/events.ts` | The event envelope: tenant, actor, subject, payload, chain |
| `src/store/schema.sql` | The log, with `UPDATE` and `DELETE` refused by trigger |
| `src/store/eventStore.ts` | Append, read, and `verify` over the hash chain |
| `src/replay/projector.ts` | `apply` and `replay`: the only way state is built |
| `src/app/service.ts` | Commands: authorize, append, fold. State changes no other way |
| `src/domain/onboarding.ts` | The application state machine and the approval policy |
| `src/domain/evidence.ts` | Documents by digest, never by their bytes |
| `src/domain/notification.ts` | The one consent and do-not-disturb gate |
| `src/replay/approvalRecord.ts` | The Phase 2 gate: an approval, from events alone |
| `src/domain/sectorPack.ts` | Packs: the shape, validation, the policy they impose, the diff |
| `src/domain/connector.ts` | Connectors, degraded mode, and reconciliation |
| `src/app/dispatcher.ts` | The Phase 4 gate: what is owed, read from the log |
| `src/domain/area.ts` | The Phase 5 gate: areas as plug-ins, and the registry |
| `src/areas/customers.ts`, `src/areas/cases.ts` | Two areas built through that seam |
| `src/areas/onboarding.ts` | Onboarding and consent, moved out of the core |
| `src/domain/supervision.ts` | The Phase 6 gate: what an agent may write, as a log invariant |
| `src/areas/supervision.ts` | Proposals, their decisions, and refused attempts |

## Decisions worth knowing

**Append-only is enforced by the database.** `UPDATE` and `DELETE` on `events`
raise, so a careless migration has to drop a trigger by name to do damage.

**The chain is per tenant.** Each event hashes its own canonical bytes together
with the hash before it in that tenant's stream, so a row changed or removed
with the triggers dropped is still detectable: `verify` returns the `seq` of
the first event that does not agree.

**Sequence and hash belong to the store.** A caller that could choose its own
position could overwrite history by reusing one.

**State is a value, not an object graph.** Projections are plain records so two
states can be compared as bytes. Nothing in `State` holds a reference to the
store.

**An unknown event type is ignored, not refused.** A log written by a newer
build should still replay to the state this build can describe.

## What Phase 1 does not include

SQLite is the store here because it runs with no install and makes the
guarantees testable. The architecture map argues for Postgres in production for
tenant isolation and reporting; `EventStore` is the seam where that swaps, and
`schema.sql` is the only file with SQL in it.

The customer portal is not built. The architecture map pairs it with
supervision in Phase 6, and the trust boundary it needs — a portal actor
reaching only its own records — is a rule of the same kind as the agent rule
above, in the same place. It is the next thing to add.

There is no HTTP layer and no authentication. Packs are published through a
command rather than from a file or a registry, and promotion between
environments is not modelled: `sector.pack_published` is the event a promotion
pipeline would emit.

The dispatcher is driven by a caller rather than by a scheduler, and retries
have no backoff: `drain` is the unit a timer or a worker would call. Delivery
events share the tenant's stream, so a busy connector lengthens it; a
production store would partition them.

Two asymmetries are deliberate. A role that cannot reach a feature writes
nothing at all, because a denial that logged would hand an unauthorised caller
a way to write to the log. A policy refusal against someone who *can* reach the
feature is logged, because that is a governance event. And document bytes never
enter the log: it holds the digest, so an approval names exactly the document
it was taken on and a document swapped afterwards stops matching.
