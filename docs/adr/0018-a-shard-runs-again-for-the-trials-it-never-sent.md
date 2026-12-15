---
status: proposed
---

# A shard runs again for the trials it never sent

A desktop shard runs its trials one after another in one app ([ADR 0004](./0004-environments-run-shards-over-a-channel.md)). When the app gets into a state MST can't trust, the desktop batch stops sending. Every trial it hasn't sent yet ends as not submitted, a retryable infrastructure failure of the client app ([ADR 0010](./0010-a-trial-ending-is-decided-where-it-ends.md)). This happens when:

- the client couldn't open its session at all (`ClientUnavailableError`, as when the Linux Claude Desktop didn't come back after MST wrote a variant's settings),
- a reset after a failed case failed, including the client's own in-place recovery,
- the session asked to stop, or too many cases in a row failed,
- a case threw, which ends the rest of the batch.

The machine the shard ran on is often the problem, and a fresh one would run those trials. Until now, they waited for a person to run `mst run --resume`. On a long Docker run, one broken desktop early in a shard leaves most of that shard for the next morning.

Two fixes were tried on the Docker runner alone:

- **Retry a shard whose worker exited 1 before its first trial.** The runner inferred "nothing was sent" from the exit code and the absence of `acquire` messages, and only for Cowork. [#638](https://github.com/gleanwork/mcp-server-tester/pull/638) replaced the inference with the worker's own results: the runner retries a finished shard once when every result is a trial that was never sent.
- **Continue a shard after a failed reset** ([#639](https://github.com/gleanwork/mcp-server-tester/pull/639), first version). The coordinator ran the unsent trials again, through module-level maps shared with the built-in Docker runner and a new Cowork-only telemetry flag. Plugin runners couldn't take part, and trials blocked for other reasons weren't covered.

Both answer the same question: which trials can MST send again on a fresh machine without sending a prompt twice? The answer doesn't depend on the runner or the client.

## Decision

- **A trial can be sent again when MST knows it was never sent.** Its result is not submitted (`caseExecution.status: 'not-submitted'`), its ending is a retryable failure of the client app, and the coordinator never granted its `acquire`. A worker sends `acquire` and waits for `granted` before every trial ([ADR 0004](./0004-environments-run-shards-over-a-channel.md)), so a trial that was never granted never reached the client. A trial whose submission is uncertain, or that ended for any other reason, isn't sent again. A server that wasn't ready ends as a `setup` failure, and a new machine has the same servers, so those trials aren't sent again either.
- **The coordinator runs a shard once more for those trials, for every runner.** After a collect shard ends, unless the run was cancelled, the coordinator gathers the shard's trials that can be sent again. If there are any, it writes a bundle with only those trials and calls the runner's `runShard` again with the same shard index. Their new results replace the old ones. A shard gets one more run at most. What's still incomplete afterwards waits for `mst run --resume`, as before.
- **The second run says so: `ShardSpec.attempt` is 2.** The field is optional and absent on a first run, so runners built before it keep working. A runner that names machines after the shard index uses it to name the second machine differently. `machineRunner` needs no change.
- **Freeing the machine stays the runner's job.** A runner that holds a host-wide resource releases it before another shard can use that host. The built-in Docker runner stops a kept Cowork container, or confirms it was removed, when its shard has trials to send again. If it can't, it refuses that shard's second run, which then ends like any shard whose machine couldn't be created.
- **The desktop batch reports a blocked trial as soon as it's blocked**, as it reports each trial it runs. If the worker dies afterwards, the coordinator still knows which trials were never sent.
- **A worker that dies mid-shard leaves its unasked trials to send again.** When a shard's worker said hello and the shard then stopped (its machine or its connection to the machine was lost), a trial with no result whose `acquire` the worker never sent wasn't sent either: it runs once more like a not-submitted one. A trial the worker asked to start, with no result, stays missing: it may have reached the client. A shard whose worker never started (its machine couldn't be created, say) is not run again, so a runner that refuses a machine for its own reasons keeps refusing. A runner that frees its host before a second run, as the Docker runner releases a kept Cowork container's vsock port, can't see which trials were asked: it frees the host whenever `mayRunAgain` says a trial was unsent or a request has no result.
- **The Docker runner's own retry from #638 goes.** The coordinator's rule covers it: when a client is unavailable, every trial of the shard can be sent again.

## Considered

- **Leaving it to `mst run --resume`.** It is the same rule, but a person has to notice and start it. This decision runs it once on its own, during the run.
- **A retry inside each runner.** A runner can't run part of a bundle: result paths are batch and request positions, so a smaller bundle would write over the first run's results. Only the coordinator, which writes the bundles and reads the results, can split one.
- **Retrying only some causes** (an unavailable client, a failed reset recovery). Every blocked trial is just as unsent, and naming the causes would put a client's details into the coordinator.
- **Retrying until the trials finish.** A desktop that fails twice is unlikely to work a third time, and each run of a Cowork shard pays a desktop start and its VM warm-up.

## Consequences

- A Docker run that loses a desktop finishes the shard's unsent trials in a fresh container during the run, whatever stopped the batch.
- A plugin runner gets this without changes. It sees a second `runShard` call for a shard index with `attempt: 2`, which is additive to the frozen runner interfaces.
- A shard can take up to two machine starts. With `keep: always`, the first Docker container is kept stopped rather than running.
- Local runs (`--runner local`) don't change. They have no shards, and `--resume` collects their unsent trials as before.
