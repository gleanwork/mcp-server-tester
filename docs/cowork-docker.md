# Claude Desktop in Docker

`mst run --runner docker` runs `cowork` evals in Linux containers instead of on your own desktop. Each shard gets a container with its own Claude Desktop, and Cowork's VM runs inside it. Your machine stays usable while the eval runs.

**Which image a shard runs.** The eval's client picks it:

| Client                                                                      | Image                             | Container                                                                   |
| --------------------------------------------------------------------------- | --------------------------------- | --------------------------------------------------------------------------- |
| `cowork` (the default)                                                      | `mst-cowork-linux:<MST version>`  | Claude Desktop and Cowork's VM, with inference (`ANTHROPIC_*`)              |
| `chatgpt`, `codex-app`                                                      | `mst-chatgpt-linux:<MST version>` | The ChatGPT desktop app; see [ChatGPT in Docker](./chatgpt-docker.md)       |
| Headless: `codex-cli`, `api`, `claude-code`, plugin clients with `headless` | `mst-cowork-linux:<MST version>`  | No desktop, VM devices or inference ([Headless clients](#headless-clients)) |

Grade shards run in the eval client's image, without a desktop.

MST provides the image as a Dockerfile that you build yourself (`mst runner setup docker`). It installs Claude Desktop from Anthropic's Linux package repository at build time; MST doesn't publish an image with Claude Desktop in it.

This page describes default third-party mode. First-party Linux mode attaches
to a separately prepared plugin account image; stock `--runner docker` does not
stage an account. It requires one attached shard, a dedicated account, one
designated macOS source host and a private source-control relay, with no
MST-managed inference credential. Its native Linux behavior has only offline
fixture validation. See [Linux account runtime and source control](./cowork.md#linux-account-runtime-and-source-control)
for the implemented boundary and remaining live-validation requirements.

## What you need

- A Docker host with KVM, and `/dev/vhost-vsock`, `/dev/vhost-net` and `/dev/net/tun`. Cowork runs its agent in a VM, so the container needs hardware virtualization:
  - **Linux:** a machine (or VM with nested virtualization) where `/dev/kvm` exists.
  - **Mac with Apple Silicon (M3 or later, macOS 15 or later):** a [Colima](https://github.com/abiosoft/colima) VM with nested virtualization.

    ```bash
    colima start mst-kvm --vm-type vz --nested-virtualization --cpu 6 --memory 12 --disk 40
    ```

- Inference for Claude Desktop: MST's [LLM gateway settings](./llm-gateways.md), `ANTHROPIC_BASE_URL` with `MST_LLM_AUTH_COMMAND` or `ANTHROPIC_AUTH_TOKEN`, or `ANTHROPIC_API_KEY`.

## Build the image

```bash
npx mst runner setup docker --runner-option contexts=colima-mst-kvm
```

This builds `mst-cowork-linux:<MST version>` on each Docker context you name (default: the current one). The image installs the same MST version you run, because a worker must run the same MST as `mst run`. From a source checkout, it packs and installs the checkout. Pin Claude Desktop with `--runner-option claudeDesktopVersion=<version>`. Rebuild after upgrading MST.

If the eval loads plugins, add `--config eval.json`: the image then installs them (see [Plugins](#plugins)).

Plugins that use `createDockerRunner` runtime preparation (experimental: it may change between minor versions) need a rebuilt image, even when its existing tag matches this MST version. Deferred startup checks the versioned image capability before creating a container and refuses older images. Re-run setup on each context with the same eval config. Custom images must implement the [runtime preparation protocol](./evaluation-framework.md#plugins), including `/usr/bin/tini`, `sleep infinity`, settings initialization and supervised prepared startup, before advertising support.

The build also downloads Cowork's VM bundle (1.2 GB), which Claude Desktop would otherwise download in every new container. It reads the bundle's files and SHA-256 checksums from the Claude Desktop package, downloads them from the same place Claude Desktop does, and checks them. If the package's manifest can't be read, the build goes on without the bundle and Claude Desktop downloads it on first use.

## Run

```bash
npx mst run --config eval.json --runner docker --runner-option contexts=colima-mst-kvm
```

The eval config needs nothing Docker-specific. The container runs Linux, so the `cowork` client runs there with the accessibility automation, whatever OS you run `mst run` on. MST checks the eval's `cowork` options against Linux when the config loads: `computerUseModel` and `appVersion` are macOS options and fail. Leave `coworkSetup.approveWriteTools` off for read-only runs. On MST-owned workers, verified reads are preapproved, and MST refreshes the rules from each server's listing before every case; other tools remain visible but are not automatically approved. See [owned worker read permissions](./cowork.md#read-permissions-on-an-owned-worker).

A Cowork session can reach any public host: its web fetch, and the commands it runs in its VM. That's Claude Desktop's `coworkEgressAllowedHosts`, `["*"]` in the image. Set `coworkSetup.egressAllowedHosts` (in the eval or a variant) to name hosts instead, or `[]` for none. It's one list for both, by host, so it can't allow reads only: a host a session may fetch from, its commands may also send to. Private and local addresses are blocked whatever the list says. MCP servers aren't affected: they go through MST, and the dry-run proxy still blocks their writes. WebSearch runs on the model provider's side and needs no hosts.

To turn off Claude Desktop's built-in tools, set `coworkSetup.disabledBuiltinTools` (in the eval or a variant; a variant's list replaces the eval's), e.g. `["WebSearch"]` when the model's provider can't run Anthropic's server-side web search, as with an LLM gateway that serves Claude through Snowflake, Bedrock or Vertex: every search returns a 400 there. That's Claude Desktop's `disabledBuiltinTools`; the eval's tools are added to the image's own, which stay off. The model doesn't see a disabled tool.

Claude can ask a clarifying question (`AskUserQuestion`). MST answers each one with its first option, as ACE does; set `coworkSetup.clarifyingQuestions: "disabled"` to turn the tool off instead, so the model proceeds on its best assumption. See [Claude Desktop in MST](./cowork.md).

Tool search is on, here and in the macOS eval profile: Claude Desktop lists each MCP server's tools by name and loads a tool's definition when the model searches for it, rather than sending every connector's tools in every request. That's Claude Desktop's `toolSearchEnabled` (Claude Desktop 1.21459.0 or later), which Desktop leaves off in gateway mode unless the settings turn it on; Claude Desktop signed in to claude.ai has it on. Set `coworkSetup.toolSearch: false` (in the eval or a variant; a variant's value wins) to send every tool in every request, as before. The gateway must accept what tool search adds to each request, such as the `tool-search-tool-2025-10-19` beta, or every request fails with HTTP 400. A transcript with tool search on shows `ToolSearch` calls, and `tool_search_hit_rate` counts them.

Options (`--runner-option key=value`):

| Option                 | Meaning                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `shards`               | How many containers. A case's variants and trials all run in one.                                                                    |
| `contexts`             | Docker contexts, comma-separated. Each runs one Claude Desktop container at a time (see below). Default: the current one.            |
| `image`                | Another image, such as one your organization builds. Default: `mst-cowork-linux:<MST version>`.                                      |
| `readyTimeout`         | Seconds a new container's desktop has to come up. Default: 1200.                                                                     |
| `memory`               | Each container's memory, in Docker's syntax (`8g`, `512m`). Default: all the context can spare for Claude Desktop, `2g` for grading. |
| `cpus`                 | Each container's CPUs (`1.5`, `4`), at most the context's. Default: no limit.                                                        |
| `keep`                 | `never` (default), `failed` or `always`: keep containers to look at afterwards.                                                      |
| `claudeDesktopVersion` | `mst runner setup` only: the Claude Desktop package to install.                                                                      |

**One container per Docker host at a time.** Claude Desktop's VM service listens on a fixed vsock port for the whole host, and containers don't separate vsock. So two Claude Desktop containers can't run on one Docker host. To run shards side by side, give each its own host: several Colima VMs on a Mac, or remote Docker hosts, listed in `contexts`. With more shards than contexts, the extra shards wait for a free context. A plugin runner that creates its own hosts (VMs, say) can hand their contexts to this one: see `dockerRunner` in [the evaluation framework](./evaluation-framework.md#plugins).

**Trials a shard never sent run once more.** When the desktop gets into a state MST can't trust, the shard stops sending and records each trial it didn't send as not sent, a retryable infrastructure failure. This happens when Claude Desktop doesn't come back after MST writes a variant's settings (the restart and its VM warm-up fail twice), when a reset after a failed case fails, or when the session stops. MST then runs those trials once more in a fresh container (`<name>-retry`) and keeps the answers the shard already had ([ADR 0018](./adr/0018-a-shard-runs-again-for-the-trials-it-never-sent.md)). It only sends a trial again if the worker never asked to start it, so no prompt is sent twice. When `keep` retains the first container, MST stops it before the second one needs the Docker host; if MST can't stop or remove it, the trials aren't run again. Collect what's still left with [`mst run --resume`](./cli.md#run---run-an-eval-config).

**A lost channel loses as little as it can.** When MST stops hearing from a worker (`The worker sent nothing for 60 s; its channel may be gone.`), as when the socket to a remote Docker host drops, the shard fails, but the worker can still be running in its container. It stops hearing from MST too, and within a minute and a heartbeat it records the trials it hasn't sent as not sent. So before MST removes or keeps the container, it waits for that (90 s), then tries to copy the results back for up to 5 minutes, and stops at the first copy that works. It does the same for a worker that exited while its results couldn't be copied. The shard's reason says how many results came back afterwards (`2 more result(s) came back from its machine afterwards.`). Answers that come back count, trials the worker never sent run again in a fresh container, and the rest are missing. A cancelled run doesn't wait.

### Memory and CPUs

`shards` decides how a run's cases are split, not how much memory it uses. MST reads each context's memory and CPUs (`docker info`), and limits each container to its share:

```text
[mst] colima-mst-kvm has 11.7 GiB and 6 CPUs: 1 Claude Desktop container at a time, 10.7 GiB each
```

- **A Claude Desktop container** is alone on its context, so it may use all the context can spare: its memory less 1 GiB for Docker itself, or half its memory on a context under 2 GiB. Claude Desktop gives Cowork's VM 4 GB, which it fills only as it needs: one shard with one remote server peaked at 2.5 GiB for the whole container, with about two CPUs busy.
- **Grade containers** share a context: as many run at once as fit in 2 GiB each (or `memory`), and in `cpus` each when you set it. The rest wait. A grade shard whose judges run their own agents (Claude Code, Codex) at `concurrency` above 1 needs more: raise `memory`.
- **Out of memory**, the kernel stops a process in that container, not the Docker daemon or another shard's. MST says so: a shard whose worker was stopped fails with `Container … ran out of memory`, and so does one whose desktop ran out while it started (`Couldn't create a machine for shard …: Container … ran out of memory`). A shard whose desktop or VM was stopped later, mid-run, ends `done, but Container … ran out of memory`, its trials failed as infrastructure.

A Docker context's memory is its VM's, not the machine's. Colima and Docker Desktop VMs take their memory from your Mac: two 12 GiB Colima VMs on a 16 GiB Mac can run out of memory however few shards you run. Size the VMs (`colima start --memory`) to fit beside what else the machine runs. The shard count never changes with a context's size: it decides which shard each case is on, and `--resume` relies on it.

## Plugins

Each container's worker loads the eval's plugins, so the image must have them. `mst runner setup docker --config eval.json` installs each plugin the eval config names in the image, at `/opt/mst/plugins`:

- **A plugin must be a package:** a directory with a `package.json`, installed where the eval config finds it (`node_modules` beside it). A plugin named by a file path can't be installed, and setup says so.
- **Packed here, not downloaded:** setup runs `npm pack` on each plugin as this machine has it installed, so a private or linked package needs no registry access. The image build then installs each package's dependencies from the npm registry.
- **The image's MST:** a plugin's own `@gleanwork/mcp-server-tester` is the one the image runs.
- **Same version, or no run:** a run sends each plugin package's version to its workers, and a worker whose image has another version stops with "This worker has plugin …; the run uses …". After you change or upgrade a plugin, run `mst runner setup docker --config eval.json` again.

The image holds one set of plugins: setting it up for another eval replaces them.

`mst grade --runner docker` grades in these containers too ([Grading in a runner](./cli.md#grading-in-a-runner)). Its workers load the eval's judge plugins from the same `/opt/mst/plugins`, and need the SDK each judge runs. The image has `@openai/codex-sdk` (for the `codex-cli` client, below), not `openai` or `@anthropic-ai/claude-agent-sdk`: add them in an image of your own, for example `FROM mst-cowork-linux:<tag>` with `RUN npm install -g openai`, and pass it with `--runner-option image=<ref>`. Grade containers start without a desktop, VM devices or inference, so several share one Docker context: as many as its memory holds (see [Memory and CPUs](#memory-and-cpus)).

## Headless clients

The image also runs clients that need no desktop: the [`codex-cli` client](./codex.md), whose SDK and CLI the image installs, MST's `api` and `claude-code` clients, and plugin clients that declare `headless: true` (a plugin that runs another app, such as an Electron app with no window, adds it to the image in its own runner's setup). A shard whose clients are all headless starts as a grade container does, without a desktop, VM devices or inference, so `ANTHROPIC_*` settings aren't needed and several shards share one Docker context. The client's own credentials (for `codex`, `OPENAI_API_KEY`, and `OPENAI_BASE_URL` for a gateway) reach the worker in the run's `--secrets-file`. The image sets `MST_JUDGE_SANDBOX=container`, so Codex runs its shell without its own sandbox, confined by the container.

## What happens

For each shard, MST:

1. Starts a container with the VM devices, MST's seccomp profile, and a tmpfs at `/run/mst`. It isn't privileged.
2. Writes the inference token into the tmpfs, over `docker exec`'s stdin, and refreshes it every 4 minutes. The token is never in the image, on a command line, or on disk.
3. Waits for the desktop: Claude Desktop starts in gateway mode (no Claude.ai account), and the image clicks through the one first-run screen. This takes a few seconds; Cowork's VM isn't started yet.
4. Copies the shard's bundle in, and runs `mst collect` as the desktop user. For each variant, MST writes its servers and model into Claude Desktop's managed settings and restarts it ([owned-desktop mode](./cowork.md#attach-to-a-prepared-linux-desktop)). The restart boots Cowork's VM, and returns once the VM is ready.
5. Copies results and each trial's Cowork session folder back as trials finish, then removes the container. The first copy takes the whole results directory; each later one takes only the files that changed since the last copy that succeeded.

**Containers don't outlive their run.** A Claude Desktop container holds its unpacked VM, about 10 GB, so a leftover one can leave the next run's container without the disk Cowork's VM install needs. When MST exits, or gets SIGTERM or SIGHUP, it removes its containers before it goes; Ctrl-C stops the shards first and removes them as usual. If it's killed outright (SIGKILL, a crash), the next `--runner docker` run on the same machine removes them: each container is labeled with the machine and process that started it (`mst.owner.host`, `mst.owner.pid`), and a container whose process is gone is removed before a new one starts. Containers another machine started are left alone, and so are kept ones (`keep`), which MST renames `<name>-kept`; remove those yourself with `docker rm -f <name>-kept`.

## Each variant costs a VM boot

Claude Desktop reads its managed settings, and lists each MCP server's tools, only when it starts. It keeps the tool list for its whole run: a server's `notifications/tools/list_changed` doesn't refresh it. So each variant on a shard is a restart, and a restart stops Cowork's VM and boots a new one. A shard runs all of one variant's cases before the next variant's, so it restarts once per variant. A variant's datasets share that restart: MST skips a restart when the settings are the ones the desktop already runs with. Variants with tool metadata are the exception: their servers are a proxy with a URL of its own for each batch, so each of their datasets restarts too.

On a Mac, under nested virtualization, a boot takes about 2 minutes: the guest takes 1.5 to 2.5 minutes to start, while Claude Desktop gives it 60 seconds and fails that task. After each restart, the image starts one-line warm-up tasks ("Reply with OK.") until a VM startup completes, so a case finds it running. The guest connecting isn't enough: Cowork then installs its SDK in the guest within 30 seconds, and when that times out, the startup fails with the VM still connected. Another warm-up task retries the install. Claude Desktop reinstalls the VM after a failed start unless the bundle is marked as reinstalled already, and clears that mark once a start succeeds. The image marks the seeded bundle again before each restart, so a variant's restart doesn't reinstall it. You'll see those tasks in the container's task history. Measured on an M5 Pro: a fresh container to a finished one-case run took 2 min 39 s. A Linux host with KVM, without nesting, should boot the VM much faster; that hasn't been measured yet.

## When something fails

A case that fails and leaves the desktop in an unknown state (a task that didn't submit, a session MST can't read) keeps a failure diagnosis: what the desktop showed at that moment, before MST resets it for the next case. A run that keeps full transcripts (`"redactStoredResponses": false` in the eval config) stores it as the trial's artifacts, `.mcp-test-results/<eval>/runs/<run>/artifacts/<variant>/<case>/<trial>/`; a run with redacted transcripts (the default) doesn't keep it, since it holds what the screen and logs showed:

- `screen.png`: the screen
- `accessibility.txt`: every control the app showed, with its role, name and whether it was enabled
- `logs/`: the last 256 KiB of each of Claude Desktop's logs (`main.log`, `cowork_vm_node.log`, `mcp.log`, …)
- `system.json`: free memory, load, and the free space on the disk Cowork's sessions are on

They can hold what the case's session would have: keep them like any run's results. Capturing them takes no action on the app. A case that kept a session of its own (a task past its deadline, or one that found Cowork's VM down) keeps the diagnosis beside it, in the session copy's `mst-diagnosis/`. Judges don't see `mst-diagnosis/`: it's evidence of the run, not the task's output.

To see what the desktop did in every case, not only the ones that failed, record the screen: `"record": "screen"` in the eval config, or `mst run --record screen`. Each trial keeps a video of its turn in its artifacts' `mst-recording/`, ending with a walkthrough of the files the answer presents (each opened in Claude's file viewer and paged through, for up to 90 s), and the run's report plays it ([Recording the screen](./evaluation-framework.md#recording-the-screen)). The image has `ffmpeg` for it.

To look further, keep the container and look inside:

```bash
npx mst run --config eval.json --runner docker --runner-option keep=failed
docker exec -it -u mst <container> bash
```

- `/run/mst/session/`: the session's logs (`claude.log`, `restart.log`), and `ready` or `failed`
- `~/.config/Claude-3p/logs/`: Claude Desktop's logs. `main.log` says whether it took the managed settings, and `cowork_vm_node.log` covers the VM
- `/etc/claude-desktop/managed-settings.json`: the settings Claude Desktop reads

A trial whose task found Cowork's VM down (its shell answers "Workspace unavailable") is an infrastructure failure, `Cowork's workspace was unavailable: …`, left out of pass rates. Its session is kept as evidence, and `cowork_vm_node.log` says why the VM startup failed.

The image is in `docker/cowork-linux/` of the package. Its `seccomp.json` is Docker's default profile ([moby/profiles](https://github.com/moby/profiles), Apache-2.0) with one rule added: sockets of the `AF_VSOCK` family, which Claude Desktop uses to reach Cowork's VM.
