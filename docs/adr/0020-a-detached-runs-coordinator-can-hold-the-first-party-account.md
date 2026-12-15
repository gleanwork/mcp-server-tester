---
status: proposed
---

# A detached run's coordinator can hold the first-party account

A detached run moves the coordinator to a machine the runner creates, so the machine that started the run can go offline ([ADR 0007](./0007-detached-runs-move-the-coordinator.md)). First-party Cowork couldn't detach. Its source controller (`createCoworkAccountControl`, and the pool of [ADR 0019](./0019-a-run-can-collect-one-variant-at-a-time.md)) holds the claude.ai account: the signed-in session it makes the account's calls with, the source lease and the connector journal. It ran only on the attached macOS source host, the operator's Mac, so MST refused `--detach` for a first-party client, in the eval config and in every case. A first-party run then needed that Mac on and awake for hours.

A runner can bring the account to the machine it creates. The Glean plugin's cloud-VM runner, for example, reads a session from Secret Manager onto its coordinator VM and signs a private browser in with it. MST can't tell that the account is there, or check how it got there.

## Decision

- **A runner says when its coordinator holds the account: `RunnerDefinition.coordinatorHoldsAccount(options)`.** It is optional. When it returns `true` for the run's `--runner-option`s, the runner's coordinator machine is the account's designated source host: it holds the session, the lease and the journal, and the next account preparation there recovers the journal. MST then skips its first-party detach refusals, the eval config's and the cases'. A runner without it, or one that returns `false`, is refused as before, so no existing runner changes.
- **Account control runs on Linux only for that coordinator: `authorization.coordinatorHost`.** `createCoworkAccountControl` and `createCoworkAccountPool` still accept macOS as before. On Linux they also need `authorization.coordinatorHost: true`, which a runner sets only on the coordinator it declared. Any other platform is refused.
- **The runner owns the session's path to its coordinator.** MST adds no session store, no secret format and no browser. The runner chooses where the session is kept, who can read it and how its coordinator signs in, as a plugin chooses its credential store. Grading stays out of the account: a runner grades with `--grade-runner` on its own machines, as for any detached run.

## Considered

- **The source stays on the operator's Mac, reached from the coordinator over a tunnel.** The Mac would have to stay online for the whole run, which is what detaching avoids.
- **MST stores the session and starts the coordinator's browser.** Core would then hold one product's secret and one cloud's secret store, which ADR 0016 puts in a plugin. Every MST user would carry it.
- **Allow Linux account control whenever the caller asks.** A shard's worker runs on Linux too. One flag set by the runner that owns the coordinator keeps the account off workers, where the existing checks already refuse it.

## Consequences

- A first-party run can detach on a runner that supports it, and its machine can go offline. With `split=variant` its shards share the account through the pool, as attached runs do.
- Whoever can act as the coordinator's identity can read the session the runner brings it. The runner's docs have to say who that is.
- The source lease is per machine. Two detached runs on one account, on two coordinators, don't see each other's lease, and would rewrite each other's connector settings. Run one first-party run per account at a time, or have the runner hold a lease of its own.
- Recovery after a lost coordinator needs that coordinator's journal. A runner that deletes its coordinator after a failure loses it. The account then needs the manual Cowork recovery, as after a lost Mac.
- `mst clients recover cowork` stays macOS-only. It reads claude.ai through the Mac's signed-in browser; a coordinator's browser is the runner's, and lasts only as long as the run.
