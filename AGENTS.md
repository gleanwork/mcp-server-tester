# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.

It is the one home for this repo's conventions, checks and recipes for adding things. `CONTRIBUTING.md` covers setup for people and links here; `CONTEXT.md` defines the domain terms; `REVIEW.md` has the review rules. Usage of the library is documented in `docs/` and the shipped skills in `skills/`, not here. `tests/agentFiles.test.ts` fails when a path or package export these files name no longer exists.

## Project Overview

`@gleanwork/mcp-server-tester` is a Playwright-based testing and evaluation framework for Model Context Protocol (MCP) servers. It provides Playwright fixtures for automated testing and data-driven eval datasets with optional LLM-as-a-judge scoring.

## Common Commands

```bash
# Build (includes UI reporter build)
npm run build

# Unit tests (Vitest)
npm test                    # Run all unit tests
npm run test:watch          # Watch mode
npm test -- src/mcp/clientFactory.test.ts  # Run single test file
npm test -- -t "creates client"            # Run tests matching pattern

# Integration tests (Playwright)
npm run test:playwright

# Code quality
npm run typecheck           # TypeScript validation
npm run lint                # ESLint
npm run lint:fix            # Auto-fix lint issues
npm run format              # Prettier formatting
npm run format:check        # Check formatting
```

## Architecture

### Core Modules (`src/`)

- **`config/`** - `MCPConfig` types and Zod validation for stdio/HTTP transports, `protocolMatrix()`
- **`mcp/`** - Client factory (`createMCPClientForConfig`), fixtures (`MCPFixtureApi`), protocol selection (`protocol.ts`), wire tap, and response normalization. Built on the MCP TypeScript SDK v2 (`@modelcontextprotocol/client`). `mcp/connection.ts` is the one record of what MST knows about a client it created (requested protocol, connection target for raw probes, wire tap, owned undici agent); read it with `connectionOf(client)`, and add new per-connection facts there rather than in a new side table
- **`skills/`** - Agent Skills over MCP (SEP-2640): wire schemas, entry validation, and a skills client (the SDK has no skills API yet)
- **`auth/`** - OAuth 2.1 with PKCE (`PlaywrightOAuthClientProvider`) and static token utilities. `auth/grants/` holds connectors and refresh grants: connector lookup and grant grouping (`connectors.ts`), sign-in, refresh and revocation (`grants.ts`), the local credential store, grant files on this machine (`localStore.ts`), and `credentialStoreFor()` (`stores.ts`), which resolves `--store`: no value is the default local directory, a path is another local directory, and `<namespace>/credential-store/<name>` is a plugin's store. The local store is not an extension, so no `--store` reference names it. A run stages and renews connector tokens in `evals/connectorServers.ts`
- **`assertions/`** - Unified assertion architecture (see below)
- **`evals/`** - Dataset types, loader, and runner (uses validators internally). `evals/caseExecution.ts` is the only place a case runs: every path (the `api` client on a Playwright test's connection, an eval's client, a custom `executeCase`) returns a typed `CaseExecution` (`completed` or `failed`), and the runner reads its fields instead of inspecting `response`. `caseExecution.golden.test.ts` pins the resulting `EvalCaseResult` for every path. `evals/grading.ts` grades a case's `assertions` block: it decides once whether the evidence can support tool-call assertions (`toolEvidenceGap`), builds the `toolCallTranscript` view, resolves judge settings (including the eval config's judges), then calls the validators. Built-in and plugin clients collect through `open()` sessions in `evals/desktopBatch.ts` (`collectClientBatch`, one loop for readiness, reset, diagnosis, limits, reporting and close). Run-only local clients keep their concurrent per-case path; workers wrap them in one-shot sessions. The desktop helper owns leases, the native-session ledger across resets, existing reset retries and cleanup; a desktop client supplies prepare, one case, reset, optional diagnose and dispose. A run that records the screen (`record`, ADR 0023) has the same loop start `evals/screenRecording.ts` on the session's `display` for each trial; that module names no product, and a recording that fails never fails the trial. MST checks every client's servers once per batch, before its first trial (ADR 0011): `evals/readinessCheck.ts` owns which servers, the retries (10 s, then 30 s; `MST_MCP_READINESS_RETRY_S`) and the failure, a retryable `setup` ending for each trial of the batch, over the probe and rule in `evals/mcpReadiness.ts` (`checkMcpServers`, `isMcpServerReady`). The local dispatch (`caseExecution.ts`, `prepareClientBatch.ts`) and the worker (`runners/collect.ts`) call `readyBatch`, with the client each trial runs on; a desktop client whose servers resolve only after `prepare` (`cowork`) is marked `checksServersAfterPrepare`, and `desktopBatch.ts` checks its servers after `prepare` instead. How a desktop client runs follows from `process.platform` on the machine that runs the trial, read when its batch starts, never from a config option (ADR 0011, `evals/desktopOS.ts`); its options that one OS uses, and `maxActions` against that OS's range, are checked there (`coworkOptionIssues`, `chatgptOptionIssues`) and, through `assertClientSupports`, when the config loads, against `runnerOS` (`runners/builtinRunners.ts`). The client boundary selects concrete `cowork/{macos,linux}.ts`, `chatgpt/{macos,linux}.ts` or `codex-app/{macos,linux}.ts` entry points; there is no platform-selector module. Codex app reuses ChatGPT's desktop operations with its own product identity. `evals/desktopUi/` is the desktop interface (`desktopUi.ts`: a snapshot of the app's window, a control's text, and the actions on a control) and its transports (`atspi.ts`: AT-SPI over D-Bus; `agentDesktopUi.ts` over the `agent-desktop` CLI, which only `agentDesktop.ts` runs, with `agentDesktopLinux.ts` and `agentDesktopMac.ts` adding what each OS needs), which no product owns: it names no product and imports no product's module (`tests/desktopUiBoundary.test.ts`). `automation.ts` holds the automations MST knows and `MST_DESKTOP_AUTOMATION`, the environment variable that chooses one other than the default while a move is proven (ADR 0017); `evals/desktopDefaults.ts`, outside the product-free directory because it names the clients, is the one table of each desktop client's default on each OS (`DESKTOP_DEFAULTS`); a default of `agent-desktop` needs a record in `docs/desktop-validation/` (`tests/desktopValidation.test.ts`). `mst desktop snapshot` and `mst desktop parity` (`cli/commands/desktop/`) are the read-only checks over the transports. A product's application names, links and rules stay in its directory, such as `cowork/linuxUi.ts`, and one module there names the transport (`cowork/linuxConnect.ts`). The Claude labels and wording the Linux Cowork drivers match on live in `cowork/claudeDesktopUi.ts`, for every Desktop release at once: drivers match by role, structure and those labels, never by the Desktop version; a release that renames a control adds its label beside the old one and its screens to `cowork/claudeDesktopReleases.test.ts`, and `cowork/claudeDesktopUi.guard.test.ts` fails a driver that spells a label itself or names a Desktop version. `cowork/interaction.ts` holds native receipts and typed failures; new receipts omit driver identities, while readers keep accepting old ones. macOS Swift controllers build and run through `evals/nativeHelper.ts`, which owns their environment policy
- **`llm/`** - `resolveLLMEndpoint()`: the one place MST's own LLM calls (SDK client, judges) get their base URL and credential, including gateway bearer tokens and `MST_LLM_AUTH_COMMAND`. New LLM consumers resolve through it rather than reading `*_API_KEY` themselves. See `docs/llm-gateways.md`. `llm/modelDefaults.ts` holds `BUILTIN_MODELS`, the one table of default model IDs (api client, LLM judges, agentic judges, Computer Use planner), and the `models` block that `mst.config.json` files and eval configs override it with (ADR 0015). Never hardcode a model ID elsewhere: `INIT_MODELS` (what `mst init` writes) sits beside it. A judge names the entry it takes its model from with `modelSlot`. A run warns about, and records in `run.json` as `builtinModels`, every built-in model it falls back on
- **`evals/runFormat.ts`** - The `mst.run/v1` run directory: run IDs, paths, the writer and the Zod schemas `schema/run/v1/` is generated from (`npm run schema:generate`)
- **`evals/runHistory.ts`** - An eval's history (`history.json`, `mst.history/v1`, ADR 0012): a row per run, built from the run's files and cached; eras and each variant's change since the previous run are derived from all rows on every write. Every run writes it locally and in its result store; `mst history` reads it
- **`judge/`** - LLM-as-a-judge. `llmJudge.ts` is the one core (prompt, verdict parser, output guard); each provider in `JUDGE_PROVIDER_KINDS` (`anthropic`, `vertex-anthropic`, `anthropic-agent-sdk`, `openai`, `google`) is a completion adapter mapped in `judgeClient.ts`. `questionJudge.ts` is the yes-or-no judge core (ADR 0009): `defineQuestionJudge` asks one question per model call about the transcript that `judgeTranscript.ts` renders, and each answer is yes, no or `unknown`; the prompts are files in `judge/prompts/`, and a judge's version covers them and the transcript format. `judge/agentic/` holds agentic judges (`agenticJudge`, `agenticPairwiseJudge`), which run an agent over a workspace of the trial's evidence on the `claude-agent` or `codex` runtime, and `stagedPairwiseJudge` (`stagedJudge.ts`), which runs a staged judge: a serialized bundle of files, prepare programs and agent stages. `builtinJudges.ts` has the built-in `rubric` judge
- **`proxy/`** - The dry-run proxy (`dryRunProxyServer()`), which a connector's `launch` puts in front of a vendor server to let reads through and block writes, and simulated writes (`simulatedWrites.ts`), which answer blocked writes with a success reply when an eval config sets `simulateWrites`. The proxy appends every write it stops to a JSONL write record (`writeRecordWriter.ts`; MST reads it with `writeRecordLines.ts`; the format name is in `writeRecordFormat.ts`, so neither bundle carries the other). In `evals/`, `writeModes.ts` resolves each server's write mode and runs the load check (ADR 0014), `writeRecord.ts` cuts each trial's part of the record and matches it with the transcript (also in batches and on workers), and the `writes` grader is `assertions/validators/writes.ts`. The readiness check refuses a server with no write mode that lists a write tool
- **`evals/runners/`** - Where trials are collected (ADR 0004; ADR 0013 renamed environments to runners): the `runner` kind's built-ins `local` (`builtinRunners.ts`) and `docker` (`docker.ts`: containers from the Linux Claude Desktop image in `docker/cowork-linux/`, or for `chatgpt` and `codex-app` the Linux ChatGPT image in `docker/chatgpt-linux/`, one per Docker context at a time, over the Docker CLI; `dockerContainers.ts` removes them when MST exits or its process is gone; `mst runner setup docker` builds the images), the channel helper `machineRunner` (`channel.ts`), the `mst.shard/v1` messages (`protocol.ts`), the coordinator's sharded collect (`shardedCollect.ts`, which runs a shard once more, with `attempt: 2`, for the trials its first run never sent: ADR 0018, `unsentTrials.ts`), the worker behind the hidden `mst collect` (`collect.ts`), the grade worker behind the hidden `mst grade-shard` (`gradeShard.ts`), and the run-wide `limits` (`limiter.ts`)
- **`plugins/`** - ESLint-style plugins: the `Plugin` shape and validation (`plugin.ts`), the process-wide extension table keyed by `<namespace>/<kind>/<name>` (names parsed and kind-checked in `plugin.ts` and `extensions.ts`), where each kind's lookup (next to its built-ins) adds them under bare names (`extensions.ts`), and the loader (`loadPlugins.ts`). `evals/evalPlugins.ts` loads an eval's plugins and checks it only references namespaces it loads. Domain terms are in `CONTEXT.md`; decisions in `docs/adr/`
- **`spec/`** - Conformance check registry (`checks/core.ts`, `checks/modern.ts`, `checks/skills.ts`), raw probe channel, and cross-era checks
- **`reporters/`** - The run report UI (React) and the MCP Playwright reporter, which reports evals only: each Playwright run's eval results are a `mst.run/v1` run (a variant per project) with the same report `mst run` writes (`evals/runReport.ts`). Tests and conformance checks are in Playwright's own reporter. `reporters/channel.ts` owns every attachment the reporter reads (names, payload types, read-side Zod schemas). Write with `attachReporterData(testInfo, { kind, data })`, never `testInfo.attach('mcp-...')` directly
- **`cli/`** - The CLI, shipped as `mst` and `mcp-server-tester` (the same binary). `src/cli/index.ts` defines every command, one directory each in `src/cli/commands/`; `mst --help` lists them. The hidden commands are the ones a coordinator or worker runs: `collect`, `grade-shard`, `coordinate` and `env`. `docs/cli.md` documents the public ones

### Assertions Module (`src/assertions/`)

The assertion architecture provides a single API for both inline tests and data-driven evals:

- **`validators/`** - Pure validation functions: `validateText`, `validateSchema`, `validatePattern`, `validateError`, `validateSize`, `validateResponse`, `validateToolCalls`, `validateToolCallCount`, `validateJudge`, `validateSnapshot`, `validatePredicate`, `validateWrites`
- **`matchers/`** - Playwright custom matchers, all added in the one `assertions.extend({})` call in `matchers/index.ts` and documented in `docs/assertions.md`. Each is a thin adapter over a validator: it returns the validator's `pass` and lets Playwright apply `.not` (never negate inside a matcher)

### Library Usage

How to use the library is in the user docs. Read the page before you change the behavior it describes, and update it in the same PR:

- Matchers, validators, snapshots and sanitizers, rubrics: `docs/assertions.md`
- Eval cases, trials and `passThreshold`, tool-call assertions, concurrency: `docs/evals-guide.md` and `docs/evaluation-framework.md`
- Judges in evals, juries, pairwise judges and calibration with `mst judges check`: `docs/evaluation-framework.md`; the built-in judges' measured accuracy: `docs/judges.md`
- Fixtures (`createMCPFixture`, `closeMCPClient`, the auth fixture) and every export: `docs/api-reference.md`

This repo's own snapshots live in `tests/__snapshots__/` (platform-free `snapshotPathTemplate`), exercised by `tests/snapshot.spec.ts`; update them with `npx playwright test --update-snapshots`. The `toMatchToolSnapshot` matcher runs `validateSnapshot` against `playwrightSnapshotStore(expect)`; unit tests pass their own `SnapshotStore`.

### Playwright Fixtures (`src/fixtures/mcp.ts`)

The main test fixture provides:

- `mcpClient: Client` - Raw MCP SDK client
- `mcp: MCPFixtureApi` - High-level test API with `listTools()`, `callTool()`, `protocol`, `discover()`, `listResources()`, `readResource()`, `request()`, and `skills`

Configuration is read from `project.use.mcpConfig` in playwright.config.ts. The `mcpProtocol` option overrides `mcpConfig.protocol`.

### Protocol Versions

`mcpConfig.protocol` selects the MCP protocol: `'legacy'` (default; the `initialize` handshake, byte-identical to 1.x and guarded by `src/mcp/wireCompat.test.ts`), `'auto'`, or a revision such as `'2025-06-18'` or `'2026-07-28'`. `protocolMatrix(project, protocols)` expands a Playwright project per protocol. This repo's own `playwright.config.ts` runs the specs across `dual-stdio@{legacy,2025-06-18,2026-07-28,auto}` and `dual-http@{legacy,2026-07-28}` against `tests/mocks/dualEraServer.ts`. See `docs/protocol-versions.md`.

`mcp.callTool()` folds JSON-RPC protocol errors (e.g. `-32602` unknown tool) into an `isError` result (`callToolNormalized`); local SDK errors still throw.

### Exports

The public API is tiered. Each name is exported from exactly one of these entry points (`./types` additionally re-exports the root's shared types without runtime code):

- `.` (`src/index.ts`) - The core testing interface: fixtures, matchers and validators, MCP client, config, datasets with `runEvalDataset`/`runEvalCase`, judges, conformance, skills, and their types
- `./evals` (`src/entries/evals.ts`) - The evaluation framework: eval configs, evals/batches, extension definition types, metrics, result stores, comparisons, tool optimizations
- `./auth` (`src/entries/auth.ts`) - Low-level OAuth: discovery, token storage, client credentials
- `./experimental/clients` (`src/entries/experimentalClients.ts`) - Desktop-run metadata types, the `cowork` client's settings and audit, client plugins (may change between minors)
- `./fixtures/mcp`, `./fixtures/mcpAuth`, `./reporters/mcpReporter` - Playwright fixtures and the reporter
- `./cowork-linux-runtime` (`src/evals/cowork/linuxThirdPartyMain.ts`), `./chatgpt-linux-runtime` (`src/evals/chatgpt/linuxDriverMain.ts`) - The Node entry points of the managed Claude Desktop and ChatGPT Linux desktop drivers, exported as files rather than code; MST runs them with `process.execPath`
- `./cowork-linux-first-party-runtime` (`src/evals/cowork/linuxFirstPartyMain.ts`) - The Node entry point of the account-backed Linux desktop driver that the `cowork` client's first-party mode runs in a plugin-prepared Linux runtime
- `./cowork-linux-image`, `./chatgpt-linux-image` - The Linux Claude Desktop and ChatGPT images' Dockerfiles (`docker/cowork-linux/`, with its scripts and seccomp profile, and `docker/chatgpt-linux/`), exported as files so `mst runner setup docker` finds the directories

The subpaths are ESM only and share chunks with the ESM root (tsup `splitting`), so module state (the extension table, classes) is one instance across them. The CommonJS root and the fixtures/reporter bundles are separate copies; only `Symbol.for` state (the extension table and the plugin-load cache) is shared with those. New public names go in the narrowest tier that fits. `npm run knip` (in CI) fails on files, exports or dependencies nothing uses, so delete dead code rather than leaving it exported. `src/publicApi.test.ts` pins each entry point's runtime exports: after a deliberate change, update it with `npx vitest run src/publicApi.test.ts -u` and note any removal in the migration guides. Tests count as users, so an export only a test imports is not flagged.

### Agent Skills for Consumers (`skills/`)

`skills/` holds the agent skills MST's users install: with `npx skills add gleanwork/mcp-server-tester`, from the npm package (`files` includes `skills`) with `npx skills experimental_sync`, or as a Claude Code plugin from `.claude-plugin/marketplace.json`. They are not covered by `docs:check`; `tests/shippedSkills.test.ts` validates every dataset, case and eval config they show, and fails on a renamed client name or a link to a repo file a consumer doesn't have. When you rename a key, client or command, update the skills too. Link to docs with `https://github.com/gleanwork/mcp-server-tester/blob/main/docs/...`, not `docs/...`.

### Docs Site (`website/`)

`website/` is a Docusaurus site with its own `package.json`. It renders the pages in `docs/` where they are (one copy, read the same on GitHub), and serves them and `skills/` to AI agents over MCP at `/mcp` through `docusaurus-plugin-mcp-server` (`website/api/mcp.mjs`). Write pages in `docs/` as GitHub Markdown: the site parses `.md` as CommonMark, not MDX. A page links to repo files outside `docs/` with relative paths as usual; `website/src/remark/repoLinks.mts` points them at GitHub and fails the build when the target is missing. A new page needs a place in `website/sidebars.ts`. `tests/site/` tests the MCP endpoint with MST (`npm run test:site`, after a site build); the main Playwright config ignores it. The site deploys only when a release is tagged: `.github/workflows/deploy-website.yml` runs on `v*` tags (or by hand for a tag), builds with the Vercel CLI and uploads the prebuilt output to production. Pull requests and pushes to `main` don't deploy; `website/vercel.json` sets `git.deploymentEnabled: false`, so Vercel's Git integration makes no previews or production builds. The workflow needs the `VERCEL_TOKEN`, `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` secrets. The Vercel project (`glean-developers/mcp-server-tester`) has `website` as its Root Directory, so Vercel reads `website/vercel.json` and runs `website/api/`, and the CLI runs from the repo root; with the repo root as Root Directory, Vercel builds the library instead and fails. The site's URL, `https://mcp-server-tester-docs.vercel.app`, is set in `website/docusaurus.config.ts`; change it there if the production domain changes.

### Tests and Evals

- **Tool tests** are Playwright tests: `mcp.callTool(name, args)` (or `mcp.request(method, params, schema)`) and the matchers. Fast, deterministic, free. Use for regression testing. `mst generate` writes them as a spec. There are no direct eval cases: `toolName`, `args`, `request` and `mode` on a case fail with what replaces them, as do the tool-response assertions (`response`, `schema`, `snapshot`, `isError`, `responseSize`).
- **Evals** run every case (`input` + `assertions`) on a client and its model. Non-deterministic, costs money, measures tool description quality. In a Playwright test, `runEvalDataset({ dataset, client: 'api', model })` runs cases on the `api` client over the test's connection; other clients (`claude-code`, `codex-cli`, `cowork`, `chatgpt`, `codex-app`, plugins) run in evals (`mst run`). A case can set its own `client`, `model` and `clientOptions`; on the desktop clients, which run a variant's cases in one app, a case that changes the variant's settings fails when its dataset loads (`assertCaseClients` in `evals/runEval.ts`). The `api` client's `skills: 'catalog' | 'preload'` option offers the server's Agent Skills (skills the model loads are `kind: 'skill'` events for `toolsTriggered`; preloads are not).

### The api and claude-code Clients

`runApiClient()` and `runClaudeCodeClient()` (internal, in `src/evals/mstClient/run.ts`) return `ClientRunResult` directly: the API client drives a model through the Vercel AI SDK over the test's MCP connection; Claude Code runs as a CLI with its own connection. `clientTranscript.ts` derives the assertion/report view once at the runner boundary; native parsers use its `toolCallEvents` helper for event attribution, not a second result envelope. Tests and evals reach it only through `runEvalDataset`/`runEvalCase` or an eval. The ChatGPT app's clients (`chatgpt`, `codex-app`) are ordinary client code: `chatgptClient.ts` runs each trial through `src/evals/chatgpt/turn.ts` (check settings, use the batch's app session, snapshot native sessions, submit once, capture and attribute the native turn). `./experimental/clients` exports only the metadata types results carry (`src/evals/clientTelemetryTypes.ts`).

### Conformance Checking

`runConformanceChecks(mcp)` validates MCP protocol compliance for the negotiated era. Checks are definitions in `src/spec/checks/` with `eras`, `severity` ('must' fails the result, 'should' is a warning), and `specRef`. Legacy connections run the core checks unchanged from 1.x; 2026-07-28 connections add the modern checks (some send raw probes via `src/spec/probe.ts`; `probe: false` skips them); servers declaring the skills extension get the skills checks in every era. `runCrossEraChecks(config)` compares what a server serves across protocols. Attach results to the reporter via `testInfo`.

To add a check: add a `ConformanceCheckDefinition` to the right file in `src/spec/checks/`, and prove it with a failing server. `tests/mocks/rawModernServer.mjs` (`FAULTS=...`) and `tests/mocks/mockSkills.ts` (`MOCK_SKILL_FAULTS=...`) switch on individual spec violations.

### Debugging

- `DEBUG=mcp-server-tester:*` enables verbose logging for transport, auth, and eval runner internals
- Common pitfalls:
  - Missing `testInfo` for snapshot matchers (destructure from second test arg)
  - Wrong import path — use `@gleanwork/mcp-server-tester/fixtures/mcp` for tests, not the root path
  - Provider package not installed for the `api` client (`npm install ai @ai-sdk/<provider>`)
  - Missing `await` on async matchers (`toPassToolJudge`, `toMatchToolSnapshot`, `toSatisfyToolPredicate`)
  - Importing from `@modelcontextprotocol/sdk` (v1): use `@modelcontextprotocol/client` (types, transports, auth) or `@modelcontextprotocol/server` (mock servers)
  - Pinning `protocol: '2026-07-28'` against a legacy-only server fails by design; use `'legacy'` or `'auto'`

## Type Architecture

### Single Source of Truth

Types are organized in a canonical hierarchy to prevent duplication and drift:

- **`src/types/index.ts`** - Core shared types: `AuthType`, `ResultSource`, `GraderType`, `GraderScore`
- **`src/types/reporter.ts`** - Reporter-specific types: `MCPRunReportData`, `EvalCaseResult`, `MCPConformanceResultData`, `MCPServerCapabilitiesData`
- **`src/types/history.ts`** - An eval's history (`HistoryIndex`, `HistoryRun`, `HistoryVariant`): what `history.json` holds

### Import Guidelines

1. **For new code**: Always import from `src/types/` first
2. **For existing modules**: Import from their own domain, which re-exports from canonical source
3. **Never define** `AuthType`, `GraderType`, or other core types inline - import them

```typescript
// Correct: Import from canonical source
import type { AuthType, GraderType } from '../types/index.js';

// Correct: Import from domain module (which re-exports)
import type { EvalCaseResult } from '../types/reporter.js';

// Wrong: Inline type literal
authType?: 'oauth' | 'api-token' | 'none';  // Don't do this!
```

### UI Type Synchronization

`src/reporters/ui-src/types.ts` re-exports the types the UI uses directly from the canonical backend sources (`src/types/index.ts` and `src/types/reporter.ts`), so shapes never drift. When a component needs another type, add its re-export there; knip flags re-exports the UI doesn't use.

## Code Style

- Write TypeScript. Use Swift only for a macOS API that Node can't reach, compiled with `nativeHelper.ts`, and keep it to JSON-in, JSON-out primitives with no eval logic. New shell is only for an image's entry points and one-line glue. Don't add Python or any other language, including a script inside a TypeScript string or in an image (ADR 0006, `docs/adr/0006-mst-is-written-in-typescript.md`). Linux drivers read AT-SPI over D-Bus through `src/evals/linuxAtspiBus.ts`
- Use function declarations, not arrow function expressions for exports
- Use explicit `null` in ternaries instead of short-circuit (`condition ? 'value' : null`)
- Descriptive type names (e.g., `EvalDataset`, `MCPFixtureApi`, `Judge`, `ValidationResult`)
- No `any` types - TypeScript strict mode is enabled
- Keep `async` keyword even if no `await` currently used

## Tests for New Behavior

Every change that adds behavior adds a test that fails without it, in the same PR. Reviews of this repo keep finding new code paths that no test runs. Before you open a PR, list what the change adds and point to the test for each:

- Each new CLI flag or command, through the CLI, with the flag set: `src/cli/commands/cli.test.ts` runs the built `mst` binary. A test of the function behind it doesn't show the CLI passes the flag through.
- Each new client or config option, with the option on and off. A test that the schema accepts it doesn't show what it does.
- Each new branch, including error, fallback and non-interactive paths, such as no TTY, a missing file or a failed read. A happy-path test doesn't cover them.
- Each new process, server or proxy a command starts, through the command that starts it. A test of the module alone doesn't show the command starts it.

CI enforces this. The `diff-coverage` job fails a PR when a line it adds or changes in `src/` runs in no test, and marks each such line in the diff (`scripts/diff-coverage.ts`). It reads coverage from the unit tests and the use cases, including the processes they start, such as the built `mst` binary (`scripts/test-coverage.ts`). The Playwright specs and the report UI in `src/reporters/ui-src/` are not covered. CI runs on Linux, so a test that runs only on macOS doesn't count. Run it locally with `npm run test:coverage` and then `npm run coverage:diff`.

If a path can't be tested, name it under an `## Untested` heading in the PR description, with the reason. Put one list item per path, as ``- `src/evals/cowork/macos.ts`: drives the macOS app`` for the whole file, or ``- `src/evals/cowork/macos.ts:40-52`: drives the macOS app`` for a line range. The check ignores other text under the heading. It reads the description each time it runs, so after you edit it, re-run the `diff-coverage` job.

## Pre-Push Checklist

Before pushing commits or creating a PR, run all CI checks locally and fix any failures. These mirror the CI pipeline (`.github/workflows/ci.yml`) exactly. Build before typecheck and lint: legacy examples resolve package self-imports through `dist`.

```bash
npm run format:check        # Prettier (run `npm run format` to auto-fix)
npm run build:check         # Full build including UI reporter; fails on unused bundle imports
npm run typecheck           # TypeScript validation
npm run lint                # ESLint (run `npm run lint:fix` to auto-fix)
npm run knip                # Unused files, exports and dependencies
npm run docs:check          # Docs snippet sync
npm run test:eval-foundation # Public evaluation foundation contracts
npm run test:eval-review    # CLI smoke
npm run test:coverage       # Unit tests (Vitest) and use cases through the CLI, with coverage; builds first
npm run coverage:diff       # Every changed line in src/ runs in a test (the diff-coverage job)
npx playwright install --with-deps chromium
npm run test:playwright     # Integration tests (Playwright)

# The docs site (the CI website job)
(cd website && npm ci && npm run typecheck && npm test && npm run build && npm run smoke)
npm run test:site           # The site's MCP server, tested with MST, and every Mermaid diagram
```

If `format:check` or `lint` fails, run `npm run format` or `npm run lint:fix` to auto-fix, then re-check. If `docs:check` fails with "content-mismatch", update the snippet line range in the markdown file to match the current source. If `build:check` fails with `... is imported from external module ... but never used in "dist/..."`, a bundle uses part of a module whose other code needs that import: move that code into its own module (as `toolSurfaceProxyServer.ts` and `writeRecordFormat.ts` are) rather than silencing the warning.

**Keep in sync:** If `.github/workflows/ci.yml` changes, update this checklist to match.

## Adding New Features

### Where a Change Goes

Before you add anything, find its home ([ADR 0016](docs/adr/0016-mst-holds-only-what-every-mst-user-needs.md)). Take the first that fits:

1. Its own repo, when it uses MST only through the `mst` command or the public exports. Don't add it here, in any language.
2. An organization's plugin, when one organization needs it.
3. One client product's code (its directory and client file under `src/evals/`), when one product needs it. Core doesn't import product code: when core must treat a client differently, add a general property to the client definition and read that, as `checksServersAfterPrepare` does. Don't write `if` on a product or one of its modes in core.
4. Core, when every user of MST needs it.

A new contract, mode or protocol needs an accepted ADR before its code merges. Stop and ask the person you work for rather than writing the code first. `tests/repoShape.test.ts` fails on another language, a second `package.json`, a new top-level directory, and a new import of product code from core; its lists are in `tests/repoShape.ts`. Don't add an entry there to make it pass unless an ADR allows the change.

### New Built-in Extension (dataset source, client, judge, metric, result store, runner)

Add it to the kind's built-in record, keyed by its bare name: `builtinDatasetSources()`, `builtinClientDefinitions()`, `builtinJudges()` (`src/judge/builtinJudges.ts`), `BUILT_IN_METRICS`, `builtinResultStores()`, or `builtinRunners()` (`src/evals/runners/builtinRunners.ts`). Pairwise judges, connectors and credential stores have no built-ins: their lookups start empty. The local credential store is not an extension; `credentialStoreFor()` in `src/auth/grants/stores.ts` uses it when `--store` is unset or a directory. Each kind's lookup (`getClient`, `getJudge`, ...) lives next to that record and installs it on first use; the extension table (`src/plugins/extensions.ts`) knows no built-ins. Organization-specific extensions belong in a plugin, not here.

### New Validator

1. Create `src/assertions/validators/myValidator.ts` returning `ValidationResult`
2. Export from `src/assertions/validators/index.ts`
3. Add unit tests in `src/assertions/validators/validators.test.ts`, or in `myValidator.test.ts` when they need their own fixtures (as `snapshot.test.ts`, `judge.test.ts` and `toolCalls.test.ts` do)

### New Assertion Type (eval datasets)

1. Write the validator (see above)
2. Add the field to `EvalAssertionsSchema` in `src/evals/datasetTypes.ts`, and its result key to `GraderType` in `src/types/index.ts`
3. Add one branch to `gradeTrial()` in `src/evals/grading.ts`, and a case to `src/evals/grading.test.ts`

### New Matcher

1. Create `src/assertions/matchers/toMyMatcher.ts` using a validator
2. Import and add to the single `assertions.extend({})` call in `src/assertions/matchers/index.ts`
3. Add TypeScript declaration in `src/assertions/matchers/types.ts` (inside the `PlaywrightTest.Matchers` interface)
4. Export from `src/index.ts` (the root tier)

### New LLM Judge Provider

1. Add to `JUDGE_PROVIDER_KINDS` in `src/judge/judgeTypes.ts` (`ProviderKind` and the dataset schema derive from it)
2. Write a completion adapter in `src/judge/myProviderJudge.ts`: `(config: JudgeConfig) => JudgeCompletionAdapter`, which sends `{ system, prompt }` and returns `{ text, usage }`. Load the SDK with `loadJudgeSdk(() => import('pkg'), ...)` from `src/judge/adapterSupport.ts`, and type only the SDK surface you read (no `any`). Don't build prompts or parse verdicts there: `src/judge/llmJudge.ts` owns the prompt, the parser, the `maxToolOutputSize` guard and usage defaults for every provider. For an Anthropic- or OpenAI-shaped API, check the credential up front with `requireJudgeCredential` and resolve the endpoint per call with `resolveLLMEndpoint` (`src/llm/endpoint.ts`), so gateways work
3. Add it to `JUDGE_PROVIDERS` in `src/judge/judgeClient.ts` (the record is typed by `ProviderKind`, so a missing entry is a compile error)

### New LLM Client Provider (the api client)

Supported `LLMProvider` values for the `api` client's `provider` option (defined in `src/evals/mstClient/types.ts`):

`'openai' | 'anthropic' | 'azure' | 'google' | 'mistral' | 'deepseek' | 'openrouter' | 'xai' | 'vertex-anthropic'`

To add a new provider:

1. Add to `LLMProvider` union in `src/evals/mstClient/types.ts`, with the package to install in its doc comment
2. Add to `ProviderSchema` in `src/evals/mstClient/clientOptions.ts` (the dataset schema and the API client's supported set derive from it)
3. Add a `case` to `loadModel()` in `src/evals/mstClient/adapters/vercel.ts` that dynamically imports the provider's AI SDK package. For an Anthropic- or OpenAI-shaped API, resolve the endpoint with `resolveLLMEndpoint`, as the `anthropic` and `openai` cases do, so gateways work
4. If MST should pick a model when a variant names none, add one to `BUILTIN_MODELS.api` in `src/llm/modelDefaults.ts`

### New Transport Type

1. Add to `MCPConfig` union in `src/config/mcpConfig.ts`
2. Update `createMCPClientForConfig()` in `src/mcp/clientFactory.ts`

### New Auth Provider

1. Implement the `OAuthClientProvider` interface from `@modelcontextprotocol/client`
2. Add utilities to `src/auth/` module
3. Export documented helpers from `src/index.ts` (root); export low-level OAuth from `src/entries/auth.ts` (`./auth`)

<!-- configure-agents:review start -->

## Ask first

Agents ask a person in the current conversation before running these commands or tools in this repository. The rules live in `.claude/settings.json`; edit them there and run `configure-agents review` to update this section.

- `Bash(gh pr comment *)`
- `Bash(gh pr review *)`
- `Bash(gh pr close *)`
- `Bash(gh issue create *)`
- `Bash(gh issue comment *)`
- `Bash(gh issue close *)`
- `Bash(gh release *)`
- `Bash(gh workflow run release.yml)`
- `Bash(gh workflow run release.yml*)`
- `Bash(npx release-it)`
- `Bash(npx release-it*)`
- `Bash(npm publish *)`
- `Bash(pnpm publish *)`
- `Bash(yarn npm publish *)`
- `Bash(git push -f *)`
- `Bash(git push * -f)`
- `Bash(git push * -f *)`
- `Bash(git push *--force*)`
- `Bash(git push * main)`
- `Bash(git push * master)`
- `Bash(git push *:main)`
- `Bash(git push *:master)`
- `mcp__*github*__create_*`
- `mcp__*github*__add_*`
- `mcp__*github*__update_*`
- `mcp__*github*__merge_*`
- `mcp__*github*__submit_*`
- `mcp__*github*__delete_*`
- `mcp__*github*__push_*`
- `mcp__*slack*__*post*`
- `mcp__*slack*__*send*`

## Never

Agents never run these in this repository:

- Nothing is denied outright.

## Code review

Follow [REVIEW.md](REVIEW.md) when reviewing changes in this repository.

<!-- configure-agents:review end -->

## Commit and PR guidelines

- Branch names: a short description of the change, such as `fix/report-columns`. No tool prefixes.
- Commits: Conventional Commits, `type(scope): summary`, for example `fix(report): ...`.
- Merge method: squash, the only method this repo enables.
- Changelog: never edit `CHANGELOG.md` in a pull request, and never add an `Unreleased` section. At release, lerna-changelog writes the version's section from the merged pull requests' titles and labels, and inserts it above the first `##` heading, so a hand-written section ends up stranded below it. Give each pull request one label (`breaking`, `enhancement`, `bug`, `documentation` or `internal`; an unlabeled one is left out) and a title a user understands. The Changelog label workflow (`scripts/changelog-label.ts`) sets the label from the conventional commit title and fails when it can't; change the label when the title's type doesn't fit, such as a `fix:` that only touches CI. Upgrade steps go in `docs/migrations/`.
- Releases: the Release workflow runs `release-it` with `@release-it-plugins/lerna-changelog` ([RELEASE.md](RELEASE.md)). An agent releases only when a person asks it to in the conversation, and the person names the version or the increment. The agent follows RELEASE.md: it checks the labels and titles, runs a dry run, shows the changelog, and starts the release only after the person confirms. Then it checks the result. If a release fails after npm published, the agent doesn't rerun the workflow; it follows "If a release fails after publishing".
