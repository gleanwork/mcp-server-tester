---
status: accepted
---

# Environments run shards over a channel

> **Current names.** [ADR 0013](./0013-mst-uses-anthropics-eval-vocabulary.md) renamed the environment to the **runner**: `--env` is `--runner`, `--env-option` is `--runner-option`, the `env` kind is `runner` (`acme/runner/cloud-vm`), `machineEnvironment` is `machineRunner`, and `mst env setup` is `mst runner setup`. "Environment" now means what the client acts on. It also renamed a trial's trace to its **transcript**; "trace" now means an OpenTelemetry trace. The decision itself stands.

A desktop client runs one conversation at a time per machine, and today that machine is the user's own. While an eval runs, the machine can't be used for anything else, and its state can break or skew the results: in one Cowork run, a stray window kept taking focus, and from case 13 on no submission reached the client. The run is also slow. The walkthrough's 450 trials take about 8.5 hours on one desktop.

The design ([`docs/design/README.md`](https://github.com/gleanwork/mcp-server-tester/blob/78b667e3c0988f0c28208913f006ec3ccd4c030a/docs/design/README.md), since removed) plans `--env`, shards, gather and `--resume`, but it leaves open what an environment must do (the design explainer's open question 7; the explainer is now [How MST works](../architecture.md)). This record answers that question.

## Decision

- **An environment creates machines and opens a channel to each. MST does everything else.** The kind is `env` (`acme/env/cloud-vm`), declared under a plugin's `environments`. The built-in `local` runs the trials in the `mst run` process, as MST does today, on one shard.
- **`--env` and `--env-option` are flags, not part of the eval config.** Where the client runs doesn't change the question an eval asks.
  - The environment's schema checks `--env-option key=value`.
  - MST owns two options. `shards` defaults to 1 and can't exceed the environment's `maxShards`. `keep` is `never` (the default), `failed` (keep a failed shard's machine for inspection) or `always`.
  - `local` rejects `shards` above 1.
- **A channel has three operations:** run a command with its stdin and stdout attached, copy a directory to the machine, and copy one back. An optional fourth forwards a port, for a live view of the desktop.
  - Docker, a VM over IAP SSH and a Kubernetes pod each provide all three: `docker exec -i` and `docker cp`, `gcloud compute ssh --tunnel-through-iap` and `gcloud compute scp`, `kubectl exec -i` and `kubectl cp`.
  - MST provides a helper that builds a complete environment from a function that creates a machine, so most environments implement only that function. An environment that can't use the helper implements `runShard` itself.
- **A worker runs the same code as a local run.** The coordinator copies a bundle to the machine: `run.json`, the resolved datasets and the shard's trial keys. It then starts the hidden command `mst collect --bundle <dir> --results <location>` there.
  - `mst collect` drives the client through the same code `local` uses (`runDesktopBatch`, the proxies, native evidence), so a trace can't differ between a local and a remote run.
  - The worker never resolves a dataset or runs a judge, so it needs no dataset or judge plugins and no judge credentials.
- **The worker and the coordinator speak `mst.shard/v1`**, one JSON object per line.
  - The worker writes to stdout: `hello` (its MST version, image digest and client version), `need-tokens`, `trial` (a trace was written), `heartbeat`, and `done` (counts, and whether clean-up worked).
  - The coordinator writes `tokens`, `cancel` and `heartbeat` to stdin.
  - Before each trial, the worker sends `acquire` and waits for `granted`, so the coordinator can hold trials to the eval config's `limits` per provider and per server across every shard. The trial's `trial` message gives the room back.
  - A version mismatch fails the shard at `hello`, before any prompt.
  - A heartbeat tells a slow case from a dead channel. Each case keeps its own deadline.
  - Heartbeats go both ways: one direction of a `docker exec` stream can stop delivering while the other still does. A worker that hears nothing from the coordinator for 60 s stops waiting for `granted`, and records the trials it hasn't sent as not sent, so they run on another machine (ADR 0018).
- **Tokens travel only over stdin.** The worker writes them only to tmpfs (`/run/mst/tokens`, mode 0700), never to the bundle, the image, argv or a trace. Refresh grants stay with the coordinator, and a worker asks for new tokens before its tokens expire.
- **A shard holds whole cases.** Trials are split by `hash(caseId) mod N`, and a case's variants and trials all go to one shard, so each paired comparison runs on one machine, minutes apart.
  - A worker writes each trial's trace as soon as the trial finishes.
  - With a directory as `--results`, the coordinator copies it back after each `trial` event. With a `gs://` result store, the worker writes the traces there itself.
  - Either way, a dropped channel loses at most the trial in flight.
- **Missing isn't failed.** After collect, the coordinator gathers every shard's traces into one run. A trial with no trace is missing:
  - its case is incomplete and left out of pass rates,
  - the run is recorded as `collect: partial`,
  - `--resume <run-id>` collects only the missing trials.
- **Linux Cowork gets an owned-desktop mode.** A shard runs several variants on one desktop, so MST must write each variant's managed settings, as it already does on macOS.
  - A worker image sets `MST_DESKTOP_OWNED=1` and makes `/etc/claude-desktop/managed-settings.json` writable by the desktop user. MST then writes the file for each variant and restores it at the end.
  - Claude Desktop reads managed settings when it starts, so the image also sets `MST_DESKTOP_RESTART` to a command that restarts it. MST runs that command after writing the file; the driver itself still never starts or stops the desktop.
  - Without the variable, Linux preparation stays read-only, as it is today.
- **`run.json` records where the run ran**: the environment's name and options, the shard count, and each shard's image digest and client version. Each trace records its shard. Because options are recorded, they must not hold secrets.

## Considered

- **A fresh container per variant**, instead of owned-desktop mode. It isolates variants better, but each variant would cost a desktop start and a channel of its own. It would also split a case's variants across machines.
- **Environments that implement whole shards themselves**, with no channel. This stays possible through `runShard`, but every environment would reimplement staging, tokens and progress, and their traces could differ.

## Not decided here

- **Where the desktop image is built.** A worker image must provide what the Linux runtimes document in `docs/cowork.md` and `docs/chatgpt-desktop.md`: a fresh tmpfs HOME, a private D-Bus, an unlocked keyring, AT-SPI, a display, and a disposable container with `no-new-privileges`. Whether MST ships a Dockerfile, or each organization supplies its own image through its plugin, is decided with the Docker environment. Either way, Claude Desktop's Linux package can't go in a public image.
- **Whether "local" containers run in the laptop's Docker or on a remote Docker host** (`DOCKER_HOST=ssh://…`). That waits on whether Claude Desktop runs under Docker on Apple Silicon.
- **macOS VMs.** Cowork's own VM would need nested virtualization, so macOS runs stay on the user's desktop.

## Consequences

- The environment interfaces become public in the `./evals` entry point: `EnvironmentDefinition`, `Environment`, the channel and the `mst.shard/v1` messages. They can change between 2.0 prereleases.
- `--detach` and `mst runs` come after shards. Both need an environment with a `detach` function, and credential and result stores that aren't local.
- Fan-out is capped by rate limits, not by machines: every shard shares one LLM gateway and the same vendor servers. Runs need a cap per provider and per server, beside `maxShards`.

## Update (2026-10-10)

The first two questions under "Not decided here" are now decided:

- **MST ships a built-in `docker` environment and a default Linux Cowork image**, for open-source users. The image is a Dockerfile that MST builds locally (`mst env setup docker`), so no published image carries Claude Desktop.
- **Organizations may supply their own image** instead, with `--env-option image=<ref>`.
- **A prebuilt public image waits** until Claude Desktop's redistribution terms are confirmed.
- **Laptop Docker comes first**, and a remote Docker host later. Claude Desktop runs under Docker on Apple Silicon in a Colima VM with nested virtualization, Cowork's VM included, but its VM boots slowly there.

The `docker` environment and the image are built ([Cowork in Docker](../cowork-docker.md)). Each Docker context runs one container at a time: Claude Desktop's VM service listens on a host-wide vsock port. `run.json`'s `environment.machines` records each shard's machine: its image (`ref@id`), the worker's MST, and how the shard ended. Each trial records the client app it ran (`clientTelemetry.clientApp`; Linux Cowork reads Claude Desktop's package version). A connector server is recorded as declared, since each worker launched its own. Not built yet: each trace's shard, and workers writing traces to a `gs://` store themselves. Connector servers and variants with tool metadata run in any environment: a worker gets each connector server as its declaration, expands it with its own paths, and asks the coordinator for its access token (`need-tokens`), so refresh grants never leave the coordinator. The worker runs the tool-variant proxy beside the client, and marks the writes its dry-run proxies simulated.

## Update (2026-10-14)

[ADR 0005](./0005-grading-runs-in-an-environment.md) lets `mst grade --env` grade a stored run on an environment's machines. "The worker never resolves a dataset or runs a judge" still holds for `mst collect`. A grade worker (`mst grade-shard`) runs judges, with their keys from the secrets file, but still loads no dataset. A shard says which it runs (`ShardSpec.work`), and `machineEnvironment` runs both.

## Update (2026-11-09)

Environments are now runners: `RunnerDefinition`, `Runner`, `machineRunner` and `dockerRunner`, as [the prerelease guide](../migrations/2.0-prereleases.md#environments-are-runners) lists. From `2.0.0-rc.1`, the runner interfaces and the `mst.shard/v1` messages are frozen. That includes the types [ADR 0005](./0005-grading-runs-in-an-environment.md) and [ADR 0007](./0007-detached-runs-move-the-coordinator.md) added. Until then, these interfaces could change between 2.0 prereleases. A change that breaks a runner plugin waits for a major version, or for a new shard format beside `mst.shard/v1`. A worker still runs the coordinator's MST version: `hello` refuses any other.

## Update (2026-11-10)

`createDockerRunner` adds opt-in, in-process runtime preparation over the existing `WorkerChannel`, without a new extension kind or serialized credential options. Desktop containers start idle, initialize private directories and base settings, receive MST-managed inference when enabled, run the plugin's preparation, then start the prepared desktop without overwriting settings. Both images advertise `io.glean.mst.runtime-preparation="1"`; MST requires it before container creation, with no fallback for older images. Existing images must be rebuilt, even under the same tag. The protocol includes `/usr/bin/tini`, `sleep infinity`, bounded initialization, and supervised startup with private diagnostics and a numeric exit receipt. See the [image contract](../evaluation-framework.md#plugins). `inference: 'plugin'` disables MST inference delivery and refresh. Default `dockerRunner`, grade and headless startup keep their existing paths.

Preparation returns cleanup. During normal disposal and cooperative cancellation, MST runs it once before keeping or removing the container, including after later failures, with a fresh signal and a 30-second deadline. Emergency process termination can remove the container without awaiting the async hook; SIGKILL cannot run cleanup. A hook that throws owns rollback of its partial work. Failed preparation or cleanup prevents keeping the container; failed removal remains reported and guarded. Disposal errors retain `machineRunner`'s existing note/reason contract. Provider credentials, runtime formats, login and renewal remain plugin-owned. This adds no Linux first-party client behavior.
