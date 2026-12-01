# xplorer-core

Phase 1 of the Xplorer CRM rebuild: tenancy, identity, the role matrix, and an
append-only event log that replays byte for byte.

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

## Running it

Node 24 or newer, and nothing else. No build step: Node runs the TypeScript
directly, `node:sqlite` is the database and `node:test` is the runner.

```sh
npm test        # 24 tests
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

There is no HTTP layer, no authentication, no sector pack loading and no
approval engine. Those are Phases 2 and 3. The commands here exist to exercise
the log, not to be the API.
