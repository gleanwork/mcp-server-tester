---
status: proposed
---

# A run can collect one variant at a time

A run splits its trials into shards by case, and each shard runs every variant of its cases, minutes apart on one machine ([ADR 0004](./0004-environments-run-shards-over-a-channel.md)). That keeps a case's variants comparable, and it is the right default when a variant's settings live on the machine that runs it: a third-party Cowork desktop, ChatGPT, Codex, Claude Code.

First-party Cowork keeps a variant's connector settings on the claude.ai account, and every machine signs in to that one account. Two shards running different variants would rewrite each other's settings mid-trial. So first-party Cowork ran on one shard: MST's source controller (`createCoworkAccountControl`) and the plugins that use it refused any other count, and the connector journal held one pending task. A 100-case, two-variant eval ran 200 trials one after another.

## Decision

- **`--runner-option split=variant` collects a round per variant, one round after another.** MST owns `split`, as it owns `shards` and `keep`. `case`, the default, is what runs do now. With `variant`, a round holds one variant's requests with one set of client settings, in the order the eval lists variants. A round's trials are split over the shards by case (`shardOf`, as now). Every shard of a round ends before the next round's shards start. A run stopped during a round starts no other round. The rounds' results go into one set, so grading, comparisons and `run.json` read one run, as before.
- **A shard says its round: `ShardSpec.round` is `{ index, count }`.** It is optional and absent when split by case, so runners built before it keep working. A runner that names machines after the shard index names each round's differently. `RunnerContext.split` tells `open` how the run is split. ADR 0018's second run of a shard happens inside its round.
- **`run.json` records it.** `runner.split` is `variant` when not `case`, and each machine has its `round`. `--resume` keeps the run's split.
- **Shards of a round share one first-party account (`createCoworkAccountPool`).** The pool holds the source lease and checks the source identity once. Each shard attaches with its own bundle, which the pool authorizes as before. A shard of many must have one set of settings in all its batches: a round's. The first shard to prepare applies the connector settings. Others with the same settings join without writing. Others with different settings are refused while any shard holds the account. The last shard to restore puts the account back. Each shard's tasks are its own: a task begun beside others has an ID in the journal (`tasks`), and sessions that other shards bound or settled are theirs (`settledSessions`), so recovery never mistakes one shard's session for an unknown one. A one-shard run writes the journal it wrote before, and `createCoworkAccountControl` stays one shard's controller.
- **A lost relay still never restores.** A shard whose relay is lost while it holds the account keeps holding it, so the last of the others to restore doesn't put the account back. The pool then keeps its lease and the journal for the existing Cowork recovery, and refuses new preparations. (Since [ADR 0021](./0021-a-lost-shard-is-fenced-then-settled.md), a runner that destroyed the shard's machine fences it, and the round goes on.)

## Considered

- **Two runs, one per variant, merged afterwards.** A run of one variant still needs every shard to share the account, so it needs the pool anyway. Merging runs would need new tooling, and two runs' histories, judges and comparisons would have to be reconciled.
- **A lock around each shard's batch.** Shards would take turns on the account, which is the one-shard run again, with more machines.
- **Splitting by variant always.** Variants of a case then run up to a round apart, and on different machines. For clients whose settings are per machine, that weakens the paired comparison ADR 0004 chose and adds a machine start per round, for no gain.

## Consequences

- A first-party run with `shards=N` and `split=variant` runs N trials of a variant at once, on one account. The account's own limits on concurrent tasks still apply.
- Each round pays its machines' starts. A round's shards share the account's source calls, which run one at a time. A task that has to be ended from claude.ai can make the other shards wait for up to the time that takes.
- A case's variants run a round apart, not minutes apart. Anything that drifts in between (an index, a model, the service) shows up as a difference between variants.
- Plugin runners get rounds without changes. One that refuses more than one first-party shard can allow them when `context.split` is `variant`, through the pool.
