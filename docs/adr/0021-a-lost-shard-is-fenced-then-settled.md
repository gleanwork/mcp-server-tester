---
status: proposed
---

# A lost shard is fenced, then settled

Shards of a round share one first-party account ([ADR 0019](./0019-a-run-can-collect-one-variant-at-a-time.md)). A shard whose relay is lost while it holds the account kept holding it: nothing restored, and no shard prepared again until someone ran the Cowork recovery by hand. One lost shard ended the run. In a 300-case detached run on the cloud-VM runner, two shards' IAP tunnels dropped 15 minutes in. Their four siblings finished the round, but every shard of the next round was refused, and the run collected nothing more.

The rule guards something real. A first-party task runs on claude.ai, not on the shard's machine: a task the lost shard submitted can still be running, under the round's connector settings. And the lost shard's desktop holds a copy of the account's session: while its machine runs, it could submit again. Restoring the account under either would let a task run with settings it didn't ask for.

Both can be ruled out. A runner that destroys the shard's machine destroys its desktop and its copy of the session, and only the runner knows when that is done. The source can then end the lost shard's task from claude.ai itself and prove it ended, as it does after every case (`settleTask`).

## Decision

- **A pool shard's controller has `fence()`.** A runner calls it after `disconnect()`, once it has destroyed the shard's machine. It ends the shard's task from claude.ai if it still runs, proves its terminal result, and gives the account back as `restore` does: the round's other shards go on, and the last holder puts the account back. A task the shard began but never bound is first given the grace a submit takes to show its session (outside the pool's queue, so the other shards' calls don't wait), then resolved as recovery resolves it.
- **Fencing proves completion or fails closed.** When the task can't be proved complete (two sessions could be it, say), `fence()` rejects and the shard keeps retaining, as before.
- **Only a disconnected shard is fenced.** A connected one restores or closes. `createCoworkAccountControl`, one shard's controller, has no `fence`: its run has no other shards to go on.
- **A run that fails after it is saved says where it is.** A failed run goes to the result store as a finished one would, and `mst run` prints its `Output:` line before failing, so a detached run's coordinator resumes and grades it. A lost shard's trials it never asked for run again on a new machine ([ADR 0018](./0018-a-shard-runs-again-for-the-trials-it-never-sent.md)).

## Considered

- **Restore when the relay is lost.** The lost shard's task, and its desktop, could still be running.
- **Fence on the worker's word that it stopped.** A worker that lost its channel can't be heard. Only the machine's destruction stops its desktop.
- **Settle every session that matches the prompt.** On a dedicated account it would cost at most a trial, but it ends tasks that may be another's. Kept for later, if ambiguity shows up in runs.

## Consequences

- A lost shard costs the trial it was running (an infrastructure failure, not sent again) and a new machine for the trials it never asked for.
- A runner has to destroy the machine before it fences. A runner that keeps a failed shard's machine can't fence it.
- Fencing a running task takes up to the settle deadline (3 minutes), during which the other shards' calls wait. Their calls allow 6 minutes.
