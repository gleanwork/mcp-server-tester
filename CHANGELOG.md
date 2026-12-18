








## v2.0.0-rc.9 (2026-12-18)

#### :rocket: Enhancement
* [#693](https://github.com/gleanwork/mcp-server-tester/pull/693) feat(evals): keep the files codex and ChatGPT agents write, and their native session ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#692](https://github.com/gleanwork/mcp-server-tester/pull/692) feat(cowork): save what a first-party task delivered outside outputs/ ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### :bug: Bug Fix
* [#694](https://github.com/gleanwork/mcp-server-tester/pull/694) fix(cowork): keep first-party Linux trials going on links, emoji and question cards ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#689](https://github.com/gleanwork/mcp-server-tester/pull/689) fix(telemetry): keep Claude subagent calls under the tool that launched them ([@jay-zhang-glean](https://github.com/jay-zhang-glean))

#### Committers: 2
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Jay Zhang ([@jay-zhang-glean](https://github.com/jay-zhang-glean))

## v2.0.0-rc.8 (2026-12-15)

#### :rocket: Enhancement
* [#647](https://github.com/gleanwork/mcp-server-tester/pull/647) feat(chatgpt): configurable stallTimeout for silent native transcripts ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#682](https://github.com/gleanwork/mcp-server-tester/pull/682) feat(detach): detach a first-party Cowork run on a runner whose coordinator holds the account ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#673](https://github.com/gleanwork/mcp-server-tester/pull/673) feat(runners): collect a run one variant at a time (split=variant) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### :bug: Bug Fix
* [#690](https://github.com/gleanwork/mcp-server-tester/pull/690) fix(cowork): fence a lost shard and settle it, so the round goes on ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#667](https://github.com/gleanwork/mcp-server-tester/pull/667) fix(cowork): keep missing read grants and refresh them before each case ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))
* [#653](https://github.com/gleanwork/mcp-server-tester/pull/653) fix(runners): bound the docker runner's results copy, so a dead context can't hold a run ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#645](https://github.com/gleanwork/mcp-server-tester/pull/645) fix(evals): do not count completed measurement failures toward the desktop batch stop ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#687](https://github.com/gleanwork/mcp-server-tester/pull/687) fix(runners): save a run's trials before failing on a runner that can't close ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#686](https://github.com/gleanwork/mcp-server-tester/pull/686) fix(runners): send a dead worker's unasked trials again on a new machine ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#685](https://github.com/gleanwork/mcp-server-tester/pull/685) fix(evals): refuse clientOptions without client over a shared config's client ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#666](https://github.com/gleanwork/mcp-server-tester/pull/666) fix(runner): recover a shard's results after its channel is lost ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))
* [#684](https://github.com/gleanwork/mcp-server-tester/pull/684) fix(cowork): match Claude Desktop by its labels for every release, never its version ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#683](https://github.com/gleanwork/mcp-server-tester/pull/683) fix(grade): grade a first-party Cowork run in a runner ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#681](https://github.com/gleanwork/mcp-server-tester/pull/681) fix(cowork): start third-party tasks on Claude Desktop 19's new-session screen ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#680](https://github.com/gleanwork/mcp-server-tester/pull/680) fix(auth): don't revoke the old grant when signing in again with the same client ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#679](https://github.com/gleanwork/mcp-server-tester/pull/679) fix(cowork): keep a first-party shard through a lost claude.ai tab or slow source calls ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#678](https://github.com/gleanwork/mcp-server-tester/pull/678) fix(runs): never save a resumed run before its stored trials are read back ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#677](https://github.com/gleanwork/mcp-server-tester/pull/677) fix(cowork): restart first-party Claude once when a reset finds it unclean ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#676](https://github.com/gleanwork/mcp-server-tester/pull/676) fix(cowork): press a question card's first option, not Desktop 19's Minimize ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#675](https://github.com/gleanwork/mcp-server-tester/pull/675) fix(cowork): give a third-party question card its first option too ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#674](https://github.com/gleanwork/mcp-server-tester/pull/674) fix(cowork): give every question its first option and never fail a case on one ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#672](https://github.com/gleanwork/mcp-server-tester/pull/672) fix(cowork): clear a 1P prompt Claude never took ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#671](https://github.com/gleanwork/mcp-server-tester/pull/671) fix(cowork): continue past a gateway notice that covers the warm-up task ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#670](https://github.com/gleanwork/mcp-server-tester/pull/670) fix(cowork): bind 1P tasks past blocks of several system reminders ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#669](https://github.com/gleanwork/mcp-server-tester/pull/669) fix(cowork): verify connectors Claude binds after init ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#668](https://github.com/gleanwork/mcp-server-tester/pull/668) fix(cowork): paste long prompts in pieces that stay text ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#652](https://github.com/gleanwork/mcp-server-tester/pull/652) fix(judges): accept Claude Agent SDK 0.3, whose Claude Code runs current models ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#664](https://github.com/gleanwork/mcp-server-tester/pull/664) fix(runner): copy shard results incrementally, off the message loop ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))
* [#665](https://github.com/gleanwork/mcp-server-tester/pull/665) fix(run): let --resume take --no-grade for a run collected without grading ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))
* [#663](https://github.com/gleanwork/mcp-server-tester/pull/663) fix(cowork): let Cowork's prompt settle before Linux desktop-ready returns ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))

#### Committers: 3
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Nikhil Pitta ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
- [@haowei-zhang-glean](https://github.com/haowei-zhang-glean)

## v2.0.0-rc.7 (2026-12-11)

#### :rocket: Enhancement
* [#650](https://github.com/gleanwork/mcp-server-tester/pull/650) feat(chatgpt): match rendered Markdown prompts with promptWhitespace renderedText ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#644](https://github.com/gleanwork/mcp-server-tester/pull/644) feat(chatgpt): opt-in promptWhitespace lineEdges for Markdown-parsed Linux prompts ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#616](https://github.com/gleanwork/mcp-server-tester/pull/616) feat(cowork): save a first-party task's output files beside its transcript ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#632](https://github.com/gleanwork/mcp-server-tester/pull/632) feat(report): show the MST mark in the report header ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix
* [#662](https://github.com/gleanwork/mcp-server-tester/pull/662) fix(cowork): keep Cowork failures inside one trial ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#661](https://github.com/gleanwork/mcp-server-tester/pull/661) fix(judges): accept magnitude as the verdict strength in staged judges ([@satvik-nayak-glean](https://github.com/satvik-nayak-glean))
* [#651](https://github.com/gleanwork/mcp-server-tester/pull/651) fix(chatgpt): ignore code-fence info strings in renderedText native matches ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#649](https://github.com/gleanwork/mcp-server-tester/pull/649) fix(chatgpt): match native prompts outside inline code spans and decode \< ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#648](https://github.com/gleanwork/mcp-server-tester/pull/648) fix(chatgpt): unwrap native email autolinks and links inside literal brackets ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#646](https://github.com/gleanwork/mcp-server-tester/pull/646) fix(chatgpt): accept literal bracketed text beside unwrapped native autolinks ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#643](https://github.com/gleanwork/mcp-server-tester/pull/643) fix(chatgpt): match exact Linux plain-line prompts and line-initial whitespace entities ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#642](https://github.com/gleanwork/mcp-server-tester/pull/642) fix(chatgpt): recognize bounded native prompt serialization ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#641](https://github.com/gleanwork/mcp-server-tester/pull/641) fix(chatgpt): preserve verified composer paragraph boundaries ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#631](https://github.com/gleanwork/mcp-server-tester/pull/631) fix(report): center the case detail dialog ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal
* [#660](https://github.com/gleanwork/mcp-server-tester/pull/660) fix(deps): bump cross-spawn from 7.0.6 to 7.1.2 in /website ([@dependabot[bot]](https://github.com/apps/dependabot))
* [#659](https://github.com/gleanwork/mcp-server-tester/pull/659) fix(deps): bump ws from 8.22.2 to 8.23.1 in /website ([@dependabot[bot]](https://github.com/apps/dependabot))
* [#658](https://github.com/gleanwork/mcp-server-tester/pull/658) fix(deps): bump terser from 5.51.2 to 5.51.4 in /website ([@dependabot[bot]](https://github.com/apps/dependabot))
* [#657](https://github.com/gleanwork/mcp-server-tester/pull/657) fix(deps): bump http-proxy-middleware from 2.0.11 to 2.0.12 in /website ([@dependabot[bot]](https://github.com/apps/dependabot))
* [#656](https://github.com/gleanwork/mcp-server-tester/pull/656) fix(deps): bump dompurify from 3.4.17 to 3.5.1 in /website ([@dependabot[bot]](https://github.com/apps/dependabot))
* [#654](https://github.com/gleanwork/mcp-server-tester/pull/654) fix(deps): bump fast-xml-parser from 5.12.0 to 5.12.1 ([@dependabot[bot]](https://github.com/apps/dependabot))
* [#636](https://github.com/gleanwork/mcp-server-tester/pull/636) fix(deps-dev): bump fast-uri from 3.1.8 to 3.1.9 in /examples/filesystem-server ([@dependabot[bot]](https://github.com/apps/dependabot))
* [#629](https://github.com/gleanwork/mcp-server-tester/pull/629) fix(deps): bump fast-uri from 3.1.8 to 3.1.9 in /examples/basic-playwright-usage ([@dependabot[bot]](https://github.com/apps/dependabot))

#### Committers: 4
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Nikhil Pitta ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
- Satvik Nayak ([@satvik-nayak-glean](https://github.com/satvik-nayak-glean))
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

## v2.0.0-rc.6 (2026-12-03)

#### :bug: Bug Fix
* [#639](https://github.com/gleanwork/mcp-server-tester/pull/639) fix(runners): run a shard's never-sent trials once more on a new machine ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))
* [#640](https://github.com/gleanwork/mcp-server-tester/pull/640) fix(evals): resolve unnamed AT-SPI actions by index ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
* [#638](https://github.com/gleanwork/mcp-server-tester/pull/638) fix(cowork): retry a Docker shard whose desktop never came back, only when no trial was sent ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))
* [#637](https://github.com/gleanwork/mcp-server-tester/pull/637) fix(cowork): restart owned Linux desktops after retained drafts ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))

#### :house: Internal
* [#635](https://github.com/gleanwork/mcp-server-tester/pull/635) chore(deps): bump Codex SDK to 0.172.0 ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))

#### Committers: 2
- Nikhil Pitta ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
- [@haowei-zhang-glean](https://github.com/haowei-zhang-glean)

## v2.0.0-rc.5 (2026-11-30)

#### :boom: Breaking Change
* [#626](https://github.com/gleanwork/mcp-server-tester/pull/626) feat(cli)!: run client setup and recovery through mst clients ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :rocket: Enhancement
* [#627](https://github.com/gleanwork/mcp-server-tester/pull/627) fix(cowork): recover owned desktops after reset scan timeouts ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))
* [#625](https://github.com/gleanwork/mcp-server-tester/pull/625) feat(cli): make mst clients and mst judges readable ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#578](https://github.com/gleanwork/mcp-server-tester/pull/578) feat(evals): keep ChatGPT Work native rollout traces ([@jay-zhang-glean](https://github.com/jay-zhang-glean))
* [#620](https://github.com/gleanwork/mcp-server-tester/pull/620) feat(evals): add agent-desktop as an opt-in desktop transport with read-only parity checks ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#593](https://github.com/gleanwork/mcp-server-tester/pull/593) Allow safe comparisons across stopped-write modes ([@aurelia-wang-glean](https://github.com/aurelia-wang-glean))

#### :bug: Bug Fix
* [#634](https://github.com/gleanwork/mcp-server-tester/pull/634) fix(cowork): preapprove verified reads on owned Linux workers ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))
* [#630](https://github.com/gleanwork/mcp-server-tester/pull/630) fix(ci): fail on a changed file with no coverage, and run the coverage scripts through tsx ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#624](https://github.com/gleanwork/mcp-server-tester/pull/624) fix(cowork): recover from Linux desktop reset failures ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))
* [#609](https://github.com/gleanwork/mcp-server-tester/pull/609) fix(auth): keep a saved grant unless the server rejects it ([@moses-lee-glean](https://github.com/moses-lee-glean))

#### :memo: Documentation
* [#621](https://github.com/gleanwork/mcp-server-tester/pull/621) docs: one page for how MST works, and no design proposals left in the docs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#619](https://github.com/gleanwork/mcp-server-tester/pull/619) docs(adr): ADR 0017 keeps both transports until a move is proven ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#617](https://github.com/gleanwork/mcp-server-tester/pull/617) docs(adr): propose ADR 0017, one automation for every desktop client ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal
* [#623](https://github.com/gleanwork/mcp-server-tester/pull/623) ci: warn when a pull request changes a page's code and not the page ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#622](https://github.com/gleanwork/mcp-server-tester/pull/622) test: fail when the docs stop matching the code ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#628](https://github.com/gleanwork/mcp-server-tester/pull/628) ci: fail pull requests whose changed lines in src/ no test runs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#605](https://github.com/gleanwork/mcp-server-tester/pull/605) test(repo): fail on another language, a second package and core imports of product code ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#618](https://github.com/gleanwork/mcp-server-tester/pull/618) refactor(evals): put the Linux desktop transport behind an interface no product owns ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 5
- Aurelia Wang ([@aurelia-wang-glean](https://github.com/aurelia-wang-glean))
- Jay Zhang ([@jay-zhang-glean](https://github.com/jay-zhang-glean))
- Moses Lee ([@moses-lee-glean](https://github.com/moses-lee-glean))
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [@haowei-zhang-glean](https://github.com/haowei-zhang-glean)

## v2.0.0-rc.4 (2026-11-20)

#### :rocket: Enhancement
* [#614](https://github.com/gleanwork/mcp-server-tester/pull/614) feat(cowork): send macOS Claude Desktop inference to an LLM gateway ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### :bug: Bug Fix
* [#615](https://github.com/gleanwork/mcp-server-tester/pull/615) fix(cowork): answer 1P questions beside the sidebar and update notice; fail fast and settle in time ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### Committers: 1
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

## v2.0.0-rc.3 (2026-11-19)

#### :bug: Bug Fix
* [#611](https://github.com/gleanwork/mcp-server-tester/pull/611) fix(cowork): keep one stuck first-party task from failing the batch, later arms and recovery ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### Committers: 1
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

## v2.0.0-rc.2 (2026-11-18)

#### :bug: Bug Fix
* [#608](https://github.com/gleanwork/mcp-server-tester/pull/608) fix(cowork): make first-party Linux runs survive connector drift, URL prompts and re-renders ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### :memo: Documentation
* [#606](https://github.com/gleanwork/mcp-server-tester/pull/606) docs: say Claude Desktop for the app the cowork client drives ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal
* [#604](https://github.com/gleanwork/mcp-server-tester/pull/604) ci(website): pin the Vercel CLI as a site devDependency ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#603](https://github.com/gleanwork/mcp-server-tester/pull/603) ci(website): put the globally installed Vercel CLI on PATH ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 2
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

## v2.0.0-rc.1 (2026-11-16)

#### :boom: Breaking Change
* [#598](https://github.com/gleanwork/mcp-server-tester/pull/598) fix(evals)!: a desktop turn that runs out of time is a trial ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#577](https://github.com/gleanwork/mcp-server-tester/pull/577) fix(store)!: check stored results, baselines and artifacts ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#595](https://github.com/gleanwork/mcp-server-tester/pull/595) refactor(linux)!: port the Linux desktop drivers and image helpers to TypeScript ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#592](https://github.com/gleanwork/mcp-server-tester/pull/592) feat(judges)!: a judge can fall back on its own model and still take a configured one ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#574](https://github.com/gleanwork/mcp-server-tester/pull/574) fix(run-format)!: record what produced a run, and give schemas versioned IDs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#573](https://github.com/gleanwork/mcp-server-tester/pull/573) fix(run-format)!: keep what a newer MST wrote, and publish transcript schemas ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#568](https://github.com/gleanwork/mcp-server-tester/pull/568) fix(evals)!: score keys are assertion keys; freeze the runner interfaces ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#567](https://github.com/gleanwork/mcp-server-tester/pull/567) fix(history)!: compare what the runs show: servers, write modes, plugins, option keys, judge identities ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#564](https://github.com/gleanwork/mcp-server-tester/pull/564) fix(writes)!: keep failed trials' records, claim lines once, hold read-only servers to their tools ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#562](https://github.com/gleanwork/mcp-server-tester/pull/562) feat!: every write is accounted for (ADR 0014) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#561](https://github.com/gleanwork/mcp-server-tester/pull/561) refactor!: traces are transcripts (ADR 0013) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#560](https://github.com/gleanwork/mcp-server-tester/pull/560) refactor!: environments are runners (ADR 0013) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#557](https://github.com/gleanwork/mcp-server-tester/pull/557) fix(cli)!: drop Ink so init, generate, login and token run without a terminal ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :rocket: Enhancement
* [#591](https://github.com/gleanwork/mcp-server-tester/pull/591) feat(evals): default Claude Code gateway context to 1M ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#571](https://github.com/gleanwork/mcp-server-tester/pull/571) feat(evals): codex-cli keeps Codex's rollout trace (rolloutTrace) ([@jay-zhang-glean](https://github.com/jay-zhang-glean))
* [#581](https://github.com/gleanwork/mcp-server-tester/pull/581) feat: add source-controlled Linux Cowork first-party runs ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#580](https://github.com/gleanwork/mcp-server-tester/pull/580) feat: add plugin-owned Docker runtime preparation ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#583](https://github.com/gleanwork/mcp-server-tester/pull/583) feat(models): set default models in config files, and warn about built-in ones ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#576](https://github.com/gleanwork/mcp-server-tester/pull/576) feat(cowork): support local first-party account sessions ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#555](https://github.com/gleanwork/mcp-server-tester/pull/555) feat(report): the history page ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#554](https://github.com/gleanwork/mcp-server-tester/pull/554) feat(evals): an eval's history of runs ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#521](https://github.com/gleanwork/mcp-server-tester/pull/521) feat(judges): show each judge's version in mst judges ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#559](https://github.com/gleanwork/mcp-server-tester/pull/559) feat(skills): add run-mcp-eval and calibrate-mcp-judge, shorten the guide ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix
* [#585](https://github.com/gleanwork/mcp-server-tester/pull/585) fix(codex): persist opt-in auth caches across trials ([@haowei-zhang-glean](https://github.com/haowei-zhang-glean))
* [#582](https://github.com/gleanwork/mcp-server-tester/pull/582) fix(cowork): run on Claude Desktop's current Linux UI ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#575](https://github.com/gleanwork/mcp-server-tester/pull/575) fix(detach): start no command after a cancel the coordinator already saw ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :memo: Documentation
* [#599](https://github.com/gleanwork/mcp-server-tester/pull/599) docs: mark the experimental and internal parts of the client contract ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#596](https://github.com/gleanwork/mcp-server-tester/pull/596) docs(agents): make AGENTS.md the one home for conventions, fix stale agent files, and test them ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#572](https://github.com/gleanwork/mcp-server-tester/pull/572) docs(telemetry): call the client's OpenTelemetry host telemetry ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#566](https://github.com/gleanwork/mcp-server-tester/pull/566) docs: use ADR 0013 vocabulary on the site and in the docs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#563](https://github.com/gleanwork/mcp-server-tester/pull/563) docs(site): add a Docusaurus docs site that serves the docs over MCP ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal
* [#602](https://github.com/gleanwork/mcp-server-tester/pull/602) test(cowork): wait on the claude.ai mirror by real time, not a step count ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#594](https://github.com/gleanwork/mcp-server-tester/pull/594) ci: label every pull request for the changelog ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#590](https://github.com/gleanwork/mcp-server-tester/pull/590) fix(docker): pack MST even when an npm dry run started it ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#586](https://github.com/gleanwork/mcp-server-tester/pull/586) fix(deps): bump fast-xml-parser from 5.8.0 to 5.12.0 ([@dependabot[bot]](https://github.com/apps/dependabot))
* [#589](https://github.com/gleanwork/mcp-server-tester/pull/589) docs(changelog): release-it writes the changelog; stop hand-written Unreleased entries ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#584](https://github.com/gleanwork/mcp-server-tester/pull/584) ci(website): deploy the docs site only on release tags ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#588](https://github.com/gleanwork/mcp-server-tester/pull/588) docs(agents): require a test for each new behavior ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#570](https://github.com/gleanwork/mcp-server-tester/pull/570) docs(release): describe the inputs, not commands to copy ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#569](https://github.com/gleanwork/mcp-server-tester/pull/569) docs(release): agents release when a person asks ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#565](https://github.com/gleanwork/mcp-server-tester/pull/565) fix(site): deploy the docs site with Vercel's Git integration ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#558](https://github.com/gleanwork/mcp-server-tester/pull/558) docs(adr): Anthropic's eval vocabulary, and graders that check outcomes ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#556](https://github.com/gleanwork/mcp-server-tester/pull/556) docs(changelog): the full v2.0.0-rc.0 section, from the now-labeled pull requests ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 4
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Jay Zhang ([@jay-zhang-glean](https://github.com/jay-zhang-glean))
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [@haowei-zhang-glean](https://github.com/haowei-zhang-glean)

## v2.0.0-rc.0 (2026-11-06)

#### :boom: Breaking Change
* [#539](https://github.com/gleanwork/mcp-server-tester/pull/539) refactor!: dispatch clients through sessions ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#536](https://github.com/gleanwork/mcp-server-tester/pull/536) refactor!: built-in clients return the common result ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#535](https://github.com/gleanwork/mcp-server-tester/pull/535) refactor!: ChatGPT runs as ordinary client code, without the capability pipeline ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#531](https://github.com/gleanwork/mcp-server-tester/pull/531) feat!: MST checks every client's servers before the first trial ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#532](https://github.com/gleanwork/mcp-server-tester/pull/532) feat!: the Codex CLI client is codex-cli ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#530](https://github.com/gleanwork/mcp-server-tester/pull/530) feat!: reject client options that have no effect ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#529](https://github.com/gleanwork/mcp-server-tester/pull/529) feat!: one name for each client option ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#527](https://github.com/gleanwork/mcp-server-tester/pull/527) feat!: the trial's OS decides how a desktop client runs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#526](https://github.com/gleanwork/mcp-server-tester/pull/526) feat!: the Codex surface is the codex-app client ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#525](https://github.com/gleanwork/mcp-server-tester/pull/525) feat!: the mst client is now api ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#494](https://github.com/gleanwork/mcp-server-tester/pull/494) feat(clients): Codex and ChatGPT in the docker environment and on VMs, headless docker shards ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#487](https://github.com/gleanwork/mcp-server-tester/pull/487) feat(cowork): Cowork on MST's Linux desktop can reach public hosts (coworkSetup.egressAllowedHosts, default *) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### :rocket: Enhancement
* [#543](https://github.com/gleanwork/mcp-server-tester/pull/543) feat: list client defaults and validate environment OS ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#538](https://github.com/gleanwork/mcp-server-tester/pull/538) feat(evals): Cowork answers clarifying questions with their first option ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#533](https://github.com/gleanwork/mcp-server-tester/pull/533) feat(evals): Cowork has tool search on ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#532](https://github.com/gleanwork/mcp-server-tester/pull/532) feat!: the Codex CLI client is codex-cli ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#523](https://github.com/gleanwork/mcp-server-tester/pull/523) feat(cli): mst clients lists each client and what it needs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#515](https://github.com/gleanwork/mcp-server-tester/pull/515) feat(judge): run a judge on several models as a jury ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#514](https://github.com/gleanwork/mcp-server-tester/pull/514) feat(judges): add the built-in preference pairwise judge ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#513](https://github.com/gleanwork/mcp-server-tester/pull/513) feat(judges): add the built-in criteria judge ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#512](https://github.com/gleanwork/mcp-server-tester/pull/512) feat(judges): the tool-use judge ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#510](https://github.com/gleanwork/mcp-server-tester/pull/510) feat(judges): the grounded-in-tools judge ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#509](https://github.com/gleanwork/mcp-server-tester/pull/509) feat(judges): the task-completion judge ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#507](https://github.com/gleanwork/mcp-server-tester/pull/507) feat(judges): calibration set, script and docs/judges.md ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#504](https://github.com/gleanwork/mcp-server-tester/pull/504) feat(judge): the yes-or-no judge core, and unknown verdicts ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#503](https://github.com/gleanwork/mcp-server-tester/pull/503) feat(label): mst label serves a page to label one trial at a time ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#501](https://github.com/gleanwork/mcp-server-tester/pull/501) feat(report): show each judge's calibration and corrected pass rate ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#500](https://github.com/gleanwork/mcp-server-tester/pull/500) feat(judges): mst judges check measures a judge against labels ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#499](https://github.com/gleanwork/mcp-server-tester/pull/499) feat(labels): store labels in a run; mst label import and export ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#485](https://github.com/gleanwork/mcp-server-tester/pull/485) feat(telemetry): build a stored run's traces for export after the run ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#475](https://github.com/gleanwork/mcp-server-tester/pull/475) feat(cli): mst optimize start, evidence, try and finish ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#474](https://github.com/gleanwork/mcp-server-tester/pull/474) feat(optimize): store tool optimizations on an eval ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#493](https://github.com/gleanwork/mcp-server-tester/pull/493) feat(judges): record each judge's identity in run.json and in every score ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#476](https://github.com/gleanwork/mcp-server-tester/pull/476) feat(docker): size containers to their Docker context, and say when one runs out of memory ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#494](https://github.com/gleanwork/mcp-server-tester/pull/494) feat(clients): Codex and ChatGPT in the docker environment and on VMs, headless docker shards ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#489](https://github.com/gleanwork/mcp-server-tester/pull/489) feat(connectors): a connector's launch gets the run's ID (runId) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#488](https://github.com/gleanwork/mcp-server-tester/pull/488) feat(cowork): an eval can turn off Cowork built-in tools on MST's Linux desktop (coworkSetup.disabledBuiltinTools) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#486](https://github.com/gleanwork/mcp-server-tester/pull/486) feat(cowork): trials record TTFT, tool approvals, final context and web searches; resume keeps model calls and host telemetry ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### :bug: Bug Fix
* [#552](https://github.com/gleanwork/mcp-server-tester/pull/552) fix(skills): keep the shipped skills true to the code, and ship them in the package ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#549](https://github.com/gleanwork/mcp-server-tester/pull/549) fix(evals): the codex-cli client gives its model calls the host's request IDs, as Cowork and Claude Code do ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#547](https://github.com/gleanwork/mcp-server-tester/pull/547) fix(evals): a failure after the client ends the attempt as infrastructure, whatever the client said ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#548](https://github.com/gleanwork/mcp-server-tester/pull/548) fix(evals): a shard's failures on its machine are its outcome, and never its siblings' ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#546](https://github.com/gleanwork/mcp-server-tester/pull/546) fix(evals): record grading as complete only when a resume has nothing to grade ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#545](https://github.com/gleanwork/mcp-server-tester/pull/545) fix(evals): stored redaction drops nested judge and pairwise metadata ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#542](https://github.com/gleanwork/mcp-server-tester/pull/542) fix(evals): a variant's coworkSetup applies in shard runs ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#524](https://github.com/gleanwork/mcp-server-tester/pull/524) fix(evals): redact the connector tokens workers ask for ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#522](https://github.com/gleanwork/mcp-server-tester/pull/522) fix(evals): MST redacts every client result, telemetry included ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#519](https://github.com/gleanwork/mcp-server-tester/pull/519) fix(evals): a client that runs out of the case time is a trial ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#511](https://github.com/gleanwork/mcp-server-tester/pull/511) fix(judges): ask a yes-or-no question again when its answer can't be read ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#508](https://github.com/gleanwork/mcp-server-tester/pull/508) fix(judge): read a yes-or-no answer whose reasoning has unescaped quotes ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#506](https://github.com/gleanwork/mcp-server-tester/pull/506) fix(label): export no row for a trial the judge failed on ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#505](https://github.com/gleanwork/mcp-server-tester/pull/505) fix(cli): mst judges check --json prints JSON ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#502](https://github.com/gleanwork/mcp-server-tester/pull/502) fix(grade): resume a run graded as it ran ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#498](https://github.com/gleanwork/mcp-server-tester/pull/498) fix(resume): refuse local resumes, and stop token retries on cancel ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#491](https://github.com/gleanwork/mcp-server-tester/pull/491) fix(deps): take the undici and zod security releases ([@dependabot[bot]](https://github.com/apps/dependabot))
* [#497](https://github.com/gleanwork/mcp-server-tester/pull/497) fix(macos): say what to fix when a native helper does not build ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#495](https://github.com/gleanwork/mcp-server-tester/pull/495) fix(cowork-linux): recover trials lost to transient infra failures (token race, failed reset, resume) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### :memo: Documentation
* [#544](https://github.com/gleanwork/mcp-server-tester/pull/544) docs: accept ADR 0011 and record deferred work ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#520](https://github.com/gleanwork/mcp-server-tester/pull/520) docs(adr): propose ADR 0011, a client is a product ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#518](https://github.com/gleanwork/mcp-server-tester/pull/518) docs(adr): accept ADR 0010 ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#492](https://github.com/gleanwork/mcp-server-tester/pull/492) docs(adr): propose ADR 0009, users calibrate judges against their own labels ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal
* [#553](https://github.com/gleanwork/mcp-server-tester/pull/553) ci(release): release from a workflow with npm trusted publishing ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#551](https://github.com/gleanwork/mcp-server-tester/pull/551) ci(release): publish to npm from CI with trusted publishing on a release tag ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#550](https://github.com/gleanwork/mcp-server-tester/pull/550) chore(deps): clear npm audit's high and critical findings and approve blocked install scripts ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#541](https://github.com/gleanwork/mcp-server-tester/pull/541) refactor: use product OS entry points ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#540](https://github.com/gleanwork/mcp-server-tester/pull/540) ci: install only the browser used by tests ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#537](https://github.com/gleanwork/mcp-server-tester/pull/537) refactor: expose desktop client sessions ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#534](https://github.com/gleanwork/mcp-server-tester/pull/534) refactor: native trace readers move to their clients ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#517](https://github.com/gleanwork/mcp-server-tester/pull/517) refactor(evals): clients decide how an attempt ended (ADR 0010) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#516](https://github.com/gleanwork/mcp-server-tester/pull/516) refactor(evals): record how each trial ended (ADR 0010) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#496](https://github.com/gleanwork/mcp-server-tester/pull/496) refactor(cowork): run the credential helpers on Node, not /usr/bin/python3 ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#473](https://github.com/gleanwork/mcp-server-tester/pull/473) chore(deps): bump @modelcontextprotocol/server from 2.2.0 to 2.3.0 ([@dependabot[bot]](https://github.com/apps/dependabot))
* [#465](https://github.com/gleanwork/mcp-server-tester/pull/465) chore(deps): bump @modelcontextprotocol/client from 2.2.0 to 2.3.0 ([@dependabot[bot]](https://github.com/apps/dependabot))
* [#467](https://github.com/gleanwork/mcp-server-tester/pull/467) chore(deps-dev): bump vite from 8.3.0 to 8.3.4 ([@dependabot[bot]](https://github.com/apps/dependabot))
* [#490](https://github.com/gleanwork/mcp-server-tester/pull/490) ci: run on ubuntu-24.04, where Playwright 1.57 installs its browsers ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### Committers: 2
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

## v2.0.0-beta.14 (2026-10-23)

#### :rocket: Enhancement
* [#481](https://github.com/gleanwork/mcp-server-tester/pull/481) feat(telemetry): each trial is sent as an OpenTelemetry trace over OTLP, for every client (telemetry.otlp) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#478](https://github.com/gleanwork/mcp-server-tester/pull/478) feat(plugins): plugins take settings from mst.config.json, checked by their schema and sent with the eval config (ADR 0008) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#464](https://github.com/gleanwork/mcp-server-tester/pull/464) feat(evals): detached runs (--detach, mst runs) move the coordinator to an environment's machine (ADR 0007) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#466](https://github.com/gleanwork/mcp-server-tester/pull/466) feat(judge): plugin judges call models through MST, OpenAI judges take a reasoning effort, and skipped results keep their metadata ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#463](https://github.com/gleanwork/mcp-server-tester/pull/463) feat(auth): plugins can provide credential stores (--store <namespace>/credential-store/<name>) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### :bug: Bug Fix
* [#483](https://github.com/gleanwork/mcp-server-tester/pull/483) fix(docker): a failed image build says why, with the build's last lines ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#482](https://github.com/gleanwork/mcp-server-tester/pull/482) fix(proxy): the dry-run proxy passes on the upstream server's instructions ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#480](https://github.com/gleanwork/mcp-server-tester/pull/480) fix(cowork): a failed desktop restart is retried, a stalled Cowork VM boot starts again, and the MCP preflight rechecks failed servers ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#479](https://github.com/gleanwork/mcp-server-tester/pull/479) fix(proxy): a connector can use the dry-run proxy only to renew its token (forwardWrites), with a longer request timeout (requestTimeoutMs) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#477](https://github.com/gleanwork/mcp-server-tester/pull/477) fix(grade): large runs are saved and graded, the coordinator parses results once, and `mst grade --resume` finishes a partial grading ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#472](https://github.com/gleanwork/mcp-server-tester/pull/472) fix(cowork): a Linux prompt too long for a deep link is pasted, and a truncated one fails as infrastructure ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#471](https://github.com/gleanwork/mcp-server-tester/pull/471) fix(cowork): a Linux reset stops the failed case's task before it opens the next one ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#470](https://github.com/gleanwork/mcp-server-tester/pull/470) fix(cowork): a timed-out task records what it was waiting on, and keeps its screenshot and logs ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#469](https://github.com/gleanwork/mcp-server-tester/pull/469) fix(cowork): Linux HITL denies a task's request for a folder of the user's computer ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#468](https://github.com/gleanwork/mcp-server-tester/pull/468) fix(cowork): Linux HITL doesn't fail on a large screen, keeps its error's cause, and an untouched failure doesn't fail a finished task ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#462](https://github.com/gleanwork/mcp-server-tester/pull/462) fix(evals): --resume keeps a run collected with --no-grade ungraded ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#434](https://github.com/gleanwork/mcp-server-tester/pull/434) [evals] Fix Codex trace attribution, transient reads and large result storage ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))

#### Committers: 2
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Nikhil Pitta ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))


## v2.0.0-beta.13 (2026-10-19)

#### :rocket: Enhancement
* [#451](https://github.com/gleanwork/mcp-server-tester/pull/451) feat(evals): export dockerEnvironment, so plugin environments can run Cowork containers on Docker hosts they create (such as cloud VMs) ([@aurelia-wang-glean](https://github.com/aurelia-wang-glean))
* [#450](https://github.com/gleanwork/mcp-server-tester/pull/450) feat(grade): mst grade --env grades a stored run on an environment's machines (ADR 0005) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#447](https://github.com/gleanwork/mcp-server-tester/pull/447) feat(report): show each pass rate's likely range, flag runs with too few trials, and use one layout for every run ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#444](https://github.com/gleanwork/mcp-server-tester/pull/444) feat(results): result stores hold whole runs, and mst run --results chooses one ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix
* [#461](https://github.com/gleanwork/mcp-server-tester/pull/461) fix(cowork): grade the answer Cowork wrote, not its closing message, and keep a timed-out task's trace ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#460](https://github.com/gleanwork/mcp-server-tester/pull/460) fix(evals): tool-variant proxy endpoints carry no server timeouts, so Cowork takes them ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#459](https://github.com/gleanwork/mcp-server-tester/pull/459) fix(cowork): bind the session a submission created when Claude changed its stored prompt ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#458](https://github.com/gleanwork/mcp-server-tester/pull/458) fix(judge): check a Codex judge's sandbox in its preflight, so a broken sandbox stops grading instead of recording guesses ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#457](https://github.com/gleanwork/mcp-server-tester/pull/457) fix(judge): let a container be a Codex judge's sandbox, so mst grade --env can run Codex judges ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#454](https://github.com/gleanwork/mcp-server-tester/pull/454) fix(cowork): ten-minute Cowork queries and judges; workers run the coordinator's MST ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#448](https://github.com/gleanwork/mcp-server-tester/pull/448) fix(cowork-linux): submit a long prompt whose Start task is below the window, and fail a reset that leaves a draft ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#449](https://github.com/gleanwork/mcp-server-tester/pull/449) fix(chatgpt): isolate macOS runs and recover from the quit prompt ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#446](https://github.com/gleanwork/mcp-server-tester/pull/446) fix(cowork-docker): remove a run's containers even when it dies, and keep what the desktop showed when a case fails ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### :memo: Documentation
* [#452](https://github.com/gleanwork/mcp-server-tester/pull/452) docs(adr): MST is written in TypeScript (ADR 0006) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#453](https://github.com/gleanwork/mcp-server-tester/pull/453) docs(evals): describe a Docker-host environment that keeps hosts and has the image ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal
* [#455](https://github.com/gleanwork/mcp-server-tester/pull/455) refactor(cowork): port the macOS Computer Use driver to TypeScript ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#456](https://github.com/gleanwork/mcp-server-tester/pull/456) test(chatgpt): don't depend on Linux's coarse mtime in the quit-prompt test ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 3
- Aurelia Wang ([@aurelia-wang-glean](https://github.com/aurelia-wang-glean))
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v2.0.0-beta.12 (2026-10-14)


## v2.0.0-beta.11 (2026-10-13)

#### :rocket: Enhancement

- [#437](https://github.com/gleanwork/mcp-server-tester/pull/437) feat(evals): record each shard's machine and the client app a run ran ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#433](https://github.com/gleanwork/mcp-server-tester/pull/433) feat(evals): install an eval's plugins in the docker image, and check workers run their versions ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix

- [#438](https://github.com/gleanwork/mcp-server-tester/pull/438) fix(report): keep each variant's trials in its own column in the trial dialog ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#436](https://github.com/gleanwork/mcp-server-tester/pull/436) fix(report): count cached tokens, only the eval's servers' MCP calls, and never compare with a run missing trials ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#435](https://github.com/gleanwork/mcp-server-tester/pull/435) fix(cowork): give a Linux owned desktop's HTTP servers their credentials ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :memo: Documentation

- [#439](https://github.com/gleanwork/mcp-server-tester/pull/439) docs: define official MCP servers and the client's own connectors ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1

- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))



## v2.0.0-beta.10 (2026-10-12)

#### :boom: Breaking Change

- [#430](https://github.com/gleanwork/mcp-server-tester/pull/430) fix(claude-code): run in an empty directory, on Claude Code's own model ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#427](https://github.com/gleanwork/mcp-server-tester/pull/427) fix(cowork): Linux settings and HITL for the current Claude Desktop ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :rocket: Enhancement

- [#432](https://github.com/gleanwork/mcp-server-tester/pull/432) perf(evals): seed Cowork's VM bundle and boot its VM once in the docker image ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#428](https://github.com/gleanwork/mcp-server-tester/pull/428) feat(evals): built-in docker environment and Linux Cowork image ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#423](https://github.com/gleanwork/mcp-server-tester/pull/423) feat(evals): connector servers and tool-metadata variants on shards ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix

- [#430](https://github.com/gleanwork/mcp-server-tester/pull/430) fix(claude-code): run in an empty directory, on Claude Code's own model ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#429](https://github.com/gleanwork/mcp-server-tester/pull/429) fix(cli): bundle Ink and React so the CLI runs in React 19 projects ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1

- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))



## v2.0.0-beta.9 (2026-10-10)

#### :boom: Breaking Change

- [#416](https://github.com/gleanwork/mcp-server-tester/pull/416) feat(cowork)!: headless Cowork disables AskUserQuestion ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#392](https://github.com/gleanwork/mcp-server-tester/pull/392) fix!: the reporter tells repeated cases apart; the last scenario and host names ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#391](https://github.com/gleanwork/mcp-server-tester/pull/391) feat(reporter)!: the MCP reporter reports evals only, as runs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#389](https://github.com/gleanwork/mcp-server-tester/pull/389) feat(evals)!: runs are directories in the mst.run/v1 format ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#388](https://github.com/gleanwork/mcp-server-tester/pull/388) feat(evals)!: case judges sit beside assertions; pairwise judges in eval configs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#385](https://github.com/gleanwork/mcp-server-tester/pull/385) refactor!: servers are a map keyed by label; variants pick servers by label ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#384](https://github.com/gleanwork/mcp-server-tester/pull/384) refactor!: plugin extension names say their kind (ADR 0003) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#383](https://github.com/gleanwork/mcp-server-tester/pull/383) refactor!: evals run on clients; tool optimization replaces variant experiments (ADR 0002) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#382](https://github.com/gleanwork/mcp-server-tester/pull/382) refactor!: results record trials and scores (ADR 0002) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#376](https://github.com/gleanwork/mcp-server-tester/pull/376) refactor!: result fields name the client (ADR 0002) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#374](https://github.com/gleanwork/mcp-server-tester/pull/374) refactor!: eval configs compare variants (ADR 0002) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#373](https://github.com/gleanwork/mcp-server-tester/pull/373) refactor!: the simulator and the external-host runtime are internal ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#372](https://github.com/gleanwork/mcp-server-tester/pull/372) refactor(evals)!: direct cases are Playwright tests ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#371](https://github.com/gleanwork/mcp-server-tester/pull/371) refactor(evals)!: client cases name a client and model, not mcpHostConfig ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#369](https://github.com/gleanwork/mcp-server-tester/pull/369) refactor(evals)!: Cowork and ChatGPT take their options directly ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#368](https://github.com/gleanwork/mcp-server-tester/pull/368) refactor(evals)!: name the client, its model and its options as separate keys ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#359](https://github.com/gleanwork/mcp-server-tester/pull/359) feat(evals)!: tool optimization report with clear-evidence recommendations ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#364](https://github.com/gleanwork/mcp-server-tester/pull/364) refactor(evals)!: clients have canonical names ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#361](https://github.com/gleanwork/mcp-server-tester/pull/361) refactor(evals)!: cases and run controls use common eval terms ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#356](https://github.com/gleanwork/mcp-server-tester/pull/356) feat(cowork)!: run the installed Claude Desktop unless the manifest pins a version ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :rocket: Enhancement

- [#421](https://github.com/gleanwork/mcp-server-tester/pull/421) feat: one dataset form, and shared configs that set redaction ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#417](https://github.com/gleanwork/mcp-server-tester/pull/417) feat(evals): plugin datasets by name, mst datasets, mst judges ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#415](https://github.com/gleanwork/mcp-server-tester/pull/415) feat(judge): agentic judges get the trial's client artifacts in their workspace ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- [#413](https://github.com/gleanwork/mcp-server-tester/pull/413) feat(evals): run-wide limits per provider and per server across shards ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#408](https://github.com/gleanwork/mcp-server-tester/pull/408) feat(proxy): simulated writes — the dry-run proxy answers writes with a success reply (simulateWrites) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- [#412](https://github.com/gleanwork/mcp-server-tester/pull/412) feat(judge): agentic judges — an agent (Claude Agent SDK or Codex) grades over a workspace of the trial's evidence ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- [#410](https://github.com/gleanwork/mcp-server-tester/pull/410) feat(evals): client artifacts — an allowlisted, bounded copy of a trial's session folder for judges ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- [#411](https://github.com/gleanwork/mcp-server-tester/pull/411) feat(evals): mst run --resume collects a run's missing trials ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#409](https://github.com/gleanwork/mcp-server-tester/pull/409) feat(evals): run an eval's trials on shards in an environment ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#397](https://github.com/gleanwork/mcp-server-tester/pull/397) feat(cli): mst grade regrades a stored run; mst run --no-grade only collects ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- [#407](https://github.com/gleanwork/mcp-server-tester/pull/407) feat(cowork): owned-desktop mode for Linux workers ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#406](https://github.com/gleanwork/mcp-server-tester/pull/406) feat(evals): run a shard in a worker over a channel (mst.shard/v1) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#404](https://github.com/gleanwork/mcp-server-tester/pull/404) feat(evals): the env extension kind, local, --env and --env-option ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#393](https://github.com/gleanwork/mcp-server-tester/pull/393) feat(report): say what graded a run, split the headline, and show answers ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#390](https://github.com/gleanwork/mcp-server-tester/pull/390) feat(reporter): every run writes a report; mst open opens it ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#386](https://github.com/gleanwork/mcp-server-tester/pull/386) feat(cli): narrow a run by tag, case cap and several variants; narrowed runs are partial ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#381](https://github.com/gleanwork/mcp-server-tester/pull/381) feat(cli): mst run --case and --trials ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- [#380](https://github.com/gleanwork/mcp-server-tester/pull/380) feat(evals): connector servers: mst auth, then runs with fresh tokens ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- [#379](https://github.com/gleanwork/mcp-server-tester/pull/379) feat(auth): connectors and grants: sign in once, refresh per run ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- [#378](https://github.com/gleanwork/mcp-server-tester/pull/378) feat(proxy): dry-run proxy blocks writes to an HTTP MCP server ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- [#375](https://github.com/gleanwork/mcp-server-tester/pull/375) feat: Cowork on macOS resets after a failed case ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#370](https://github.com/gleanwork/mcp-server-tester/pull/370) feat(evals): Cowork takes tool variants through the tool-variant proxy ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#354](https://github.com/gleanwork/mcp-server-tester/pull/354) feat(evals): pairwise judge contract and comparePairwise ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### :bug: Bug Fix

- [#422](https://github.com/gleanwork/mcp-server-tester/pull/422) fix(cli): say where --output-dir puts runs, and the judge reference form ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#414](https://github.com/gleanwork/mcp-server-tester/pull/414) fix(evals): classify Codex resource-listing tools correctly ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
- [#405](https://github.com/gleanwork/mcp-server-tester/pull/405) fix(cowork): the Computer Use planner retries a request that couldn't reach the API ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- [#402](https://github.com/gleanwork/mcp-server-tester/pull/402) fix(evals): save each trial's trace when it finishes ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#400](https://github.com/gleanwork/mcp-server-tester/pull/400) fix(evals): traces keep the large tool results Claude Code saves to a file ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#401](https://github.com/gleanwork/mcp-server-tester/pull/401) fix(cowork): a reset survives a refused proposal, and restarts Claude when it can't finish ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#399](https://github.com/gleanwork/mcp-server-tester/pull/399) fix(evals): a judge that can't score leaves the trial ungraded, not failed ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#395](https://github.com/gleanwork/mcp-server-tester/pull/395) fix(evals): a failed batch no longer costs the run its results ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#394](https://github.com/gleanwork/mcp-server-tester/pull/394) fix(cowork): act only while Claude is in front; stop after three failures in a row ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#355](https://github.com/gleanwork/mcp-server-tester/pull/355) fix(cowork): run on managed Claude Desktop deployments and behind LLM gateways ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#353](https://github.com/gleanwork/mcp-server-tester/pull/353) fix(evals): Linux Cowork approves built-in tool confirmation cards under approveWriteTools ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### :memo: Documentation

- [#420](https://github.com/gleanwork/mcp-server-tester/pull/420) docs: plainer examples in the design walkthrough and use cases ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#419](https://github.com/gleanwork/mcp-server-tester/pull/419) docs: align the design docs, glossary and guides with main ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#403](https://github.com/gleanwork/mcp-server-tester/pull/403) docs: ADR 0004, environments run shards over a channel ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#396](https://github.com/gleanwork/mcp-server-tester/pull/396) docs(cowork): MST does not control Cowork's own connectors ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#387](https://github.com/gleanwork/mcp-server-tester/pull/387) docs(skills): rewrite the agent skills for 2.0 ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#362](https://github.com/gleanwork/mcp-server-tester/pull/362) docs: evals test a client and a model ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#358](https://github.com/gleanwork/mcp-server-tester/pull/358) docs: adopt common eval vocabulary (CONTEXT.md and ADR 0002) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal

- [#418](https://github.com/gleanwork/mcp-server-tester/pull/418) chore(deps): Tailwind CSS 4 for the report UI ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#366](https://github.com/gleanwork/mcp-server-tester/pull/366) chore(deps-dev): bump source-map-js from 1.2.1 to 1.2.2 ([@dependabot[bot]](https://github.com/apps/dependabot))
- [#367](https://github.com/gleanwork/mcp-server-tester/pull/367) chore(deps): bump smol-toml from 1.8.0 to 1.9.0 ([@dependabot[bot]](https://github.com/apps/dependabot))

#### Committers: 3

- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Nikhil Pitta ([@nikhil-pitta-glean](https://github.com/nikhil-pitta-glean))
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))



## v2.0.0-beta.8 (2026-10-05)


## v2.0.0-beta.7 (2026-10-01)


## v2.0.0-beta.6 (2026-09-25)


## v2.0.0-beta.5 (2026-09-24)

## v2.0.0-beta.3 (2026-09-18)


## v2.0.0-beta.2 (2026-09-17)


## v2.0.0-beta.1 (2026-09-17)

#### :bug: Bug Fix
* [#273](https://github.com/gleanwork/mcp-server-tester/pull/273) fix: make repeated regex checks consistent ([@JiangLLM](https://github.com/JiangLLM))

#### Committers: 2
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Jiang Wu ([@JiangLLM](https://github.com/JiangLLM))


## v2.0.0-beta.0 (2026-09-14)

#### :rocket: Enhancement
* [#196](https://github.com/gleanwork/mcp-server-tester/pull/196) experimental: Add external host driver runtime ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix
* [#270](https://github.com/gleanwork/mcp-server-tester/pull/270) fix(mcp): omit empty auth provider transport option ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#269](https://github.com/gleanwork/mcp-server-tester/pull/269) fix(evals): reuse source host for first comparison arm ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### Committers: 2
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v1.1.1 (2026-07-10)

#### :rocket: Enhancement
* [#227](https://github.com/gleanwork/mcp-server-tester/pull/227) feat: capture tool call outputs and reference them by id in transcript ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#219](https://github.com/gleanwork/mcp-server-tester/pull/219) feat(evals): surface variant-experiment results in the reporter ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#218](https://github.com/gleanwork/mcp-server-tester/pull/218) feat(reporter): promote tool recall to a headline metric ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix
* [#226](https://github.com/gleanwork/mcp-server-tester/pull/226) fix(evals): surface the real provider error on mcp_host 404s ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#225](https://github.com/gleanwork/mcp-server-tester/pull/225) fix(evals): warn once when testInfo is missing ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#217](https://github.com/gleanwork/mcp-server-tester/pull/217) fix(reporter): align tab nav width with content ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal
* [#228](https://github.com/gleanwork/mcp-server-tester/pull/228) fix: unblock CI on main after #227 (format:check + lint) ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### Committers: 2
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v1.1.0 (2026-06-18)

#### :rocket: Enhancement

- [#204](https://github.com/gleanwork/mcp-server-tester/pull/204) feat: add external eval result storage ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#213](https://github.com/gleanwork/mcp-server-tester/pull/213) feat: add runVariantExperiment for AI-driven tool variant optimization ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#201](https://github.com/gleanwork/mcp-server-tester/pull/201) feat: add eval run comparison utility ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#200](https://github.com/gleanwork/mcp-server-tester/pull/200) feat: add runtime tool overrides ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal

- [#203](https://github.com/gleanwork/mcp-server-tester/pull/203) internal: centralize public type exports ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 2

- Robert Jackson ([@rwjblue-glean](https://github.com/rwjblue-glean))
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))



## v1.0.1-beta.0 (2026-05-18)


## v1.0.0 (2026-04-21)

#### :rocket: Enhancement

- [#185](https://github.com/gleanwork/mcp-server-tester/pull/185) feat: add AI skills for test, eval, and host eval generation ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#177](https://github.com/gleanwork/mcp-server-tester/pull/177) fix: include response preview in matcher failure messages ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix

- [#186](https://github.com/gleanwork/mcp-server-tester/pull/186) fix: terminate MCP session before closing client ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#182](https://github.com/gleanwork/mcp-server-tester/pull/182) fix: pre-release cleanup for documentation accuracy and validator diagnostics ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#181](https://github.com/gleanwork/mcp-server-tester/pull/181) fix: resolve pre-release gate P0/P1 blockers in examples and docs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#179](https://github.com/gleanwork/mcp-server-tester/pull/179) fix: remove zod from install command in README ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#178](https://github.com/gleanwork/mcp-server-tester/pull/178) fix: remove stale glean-server references from example READMEs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#174](https://github.com/gleanwork/mcp-server-tester/pull/174) fix: remove phantom systemPromptAdditions from docs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#173](https://github.com/gleanwork/mcp-server-tester/pull/173) fix: export refreshAccessToken from public API ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#172](https://github.com/gleanwork/mcp-server-tester/pull/172) fix: case-insensitive AbortError check in eval runner ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :memo: Documentation

- [#183](https://github.com/gleanwork/mcp-server-tester/pull/183) docs: clarify runEvalDataset two-argument signature ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#176](https://github.com/gleanwork/mcp-server-tester/pull/176) docs: document programmatic validators and createMCPFixture ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#180](https://github.com/gleanwork/mcp-server-tester/pull/180) docs: add security warning about http:// for remote servers ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#179](https://github.com/gleanwork/mcp-server-tester/pull/179) fix: remove zod from install command in README ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#178](https://github.com/gleanwork/mcp-server-tester/pull/178) fix: remove stale glean-server references from example READMEs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#175](https://github.com/gleanwork/mcp-server-tester/pull/175) docs: document runEvalCase() in API reference ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
- [#174](https://github.com/gleanwork/mcp-server-tester/pull/174) fix: remove phantom systemPromptAdditions from docs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1

- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))



## v1.0.0-beta.8 (2026-04-07)

#### :rocket: Enhancement
* [#157](https://github.com/gleanwork/mcp-server-tester/pull/157) feat: support multiple judges per eval case ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#155](https://github.com/gleanwork/mcp-server-tester/pull/155) feat: add CLI host type for MCP host simulation ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#160](https://github.com/gleanwork/mcp-server-tester/pull/160) feat(auth): add customLoginFlow callback for complex OAuth flows ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#152](https://github.com/gleanwork/mcp-server-tester/pull/152) feat: add vertex-anthropic and anthropic-agent-sdk judge providers ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#153](https://github.com/gleanwork/mcp-server-tester/pull/153) feat: include judge metadata in eval results ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#149](https://github.com/gleanwork/mcp-server-tester/pull/149) feat: custom judge registry for user-defined judge executors ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#143](https://github.com/gleanwork/mcp-server-tester/pull/143) feat: regex pattern matching for tool call arguments ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
* [#142](https://github.com/gleanwork/mcp-server-tester/pull/142) feat: include request data in eval results and HTML report ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### :bug: Bug Fix
* [#159](https://github.com/gleanwork/mcp-server-tester/pull/159) chore(deps): override release-it's undici to fix 3 security alerts ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#144](https://github.com/gleanwork/mcp-server-tester/pull/144) fix: DetailModal crash when clicking on failed eval cases ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))

#### Committers: 2
- Chenhao Yang ([@chenhao-yang-glean](https://github.com/chenhao-yang-glean))
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v1.0.0-beta.7 (2026-03-18)


## v1.0.0-beta.6 (2026-03-10)

#### :rocket: Enhancement
* [#138](https://github.com/gleanwork/mcp-server-tester/pull/138) feat: omit tool responses from saved baseline files by default ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix
* [#139](https://github.com/gleanwork/mcp-server-tester/pull/139) fix: per-iteration tool call trace and prompt overflow as infra error ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v1.0.0-beta.5 (2026-03-10)

#### :rocket: Enhancement
* [#137](https://github.com/gleanwork/mcp-server-tester/pull/137) feat: reporter UX improvements ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#136](https://github.com/gleanwork/mcp-server-tester/pull/136) feat: add 95% Wilson CI to multi-iteration eval results ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v1.0.0-beta.4 (2026-03-09)

#### :boom: Breaking Change
* [#123](https://github.com/gleanwork/mcp-server-tester/pull/123) refactor!: rename llm_host eval mode to mcp_host ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :rocket: Enhancement
* [#124](https://github.com/gleanwork/mcp-server-tester/pull/124) feat(reporter-ui): show CI badge in report header for CI-generated reports ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#125](https://github.com/gleanwork/mcp-server-tester/pull/125) feat(reporter-ui): respect prefers-reduced-motion OS preference ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#123](https://github.com/gleanwork/mcp-server-tester/pull/123) refactor!: rename llm_host eval mode to mcp_host ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#117](https://github.com/gleanwork/mcp-server-tester/pull/117) refactor(reporter-ui): extract shared rateColorClass and formatMs utilities ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#110](https://github.com/gleanwork/mcp-server-tester/pull/110) feat(reporter-ui): tabbed layout separating Tests and Evals views ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix
* [#132](https://github.com/gleanwork/mcp-server-tester/pull/132) fix: update init template deps to match library versions ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#130](https://github.com/gleanwork/mcp-server-tester/pull/130) fix: resolve all v1.0.0 release verification blockers ([@scalvert](https://github.com/scalvert))
* [#129](https://github.com/gleanwork/mcp-server-tester/pull/129) fix: resolve all pre-1.0.0 release blockers ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#126](https://github.com/gleanwork/mcp-server-tester/pull/126) docs: fix stale content, add markdown-code for snippet sync ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#121](https://github.com/gleanwork/mcp-server-tester/pull/121) fix(reporter-ui): show performance table for single-tool MCP servers ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#122](https://github.com/gleanwork/mcp-server-tester/pull/122) fix(reporter-ui): aggregate conformance checks across projects conservatively ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#120](https://github.com/gleanwork/mcp-server-tester/pull/120) fix(types): correct stale toolPrecision JSDoc ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#118](https://github.com/gleanwork/mcp-server-tester/pull/118) fix(reporter-ui): remove redundant guard on ConformanceCheck.message ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#119](https://github.com/gleanwork/mcp-server-tester/pull/119) fix(reporter-ui): aria-live filter announcements and remove source fallback ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#111](https://github.com/gleanwork/mcp-server-tester/pull/111) fix(reporter-ui): accessible names and Lucide icons for DarkModeToggle and Logo ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#114](https://github.com/gleanwork/mcp-server-tester/pull/114) fix: remove duplicate recharts dependency and phantom accuracy field in preview script ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#113](https://github.com/gleanwork/mcp-server-tester/pull/113) perf(reporter-ui): memoize TrendChart data and stabilize Recharts prop references ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#112](https://github.com/gleanwork/mcp-server-tester/pull/112) fix(reporter-ui): ARIA tab pattern, error boundaries, and data fallback fix in App ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#115](https://github.com/gleanwork/mcp-server-tester/pull/115) fix(reporter-ui): keyboard navigation, ARIA roles, and search performance in ResultsTable ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#116](https://github.com/gleanwork/mcp-server-tester/pull/116) fix(reporter-ui): accessibility and structure fixes for DetailModal ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :memo: Documentation
* [#135](https://github.com/gleanwork/mcp-server-tester/pull/135) docs: extract 22 freehand code blocks into tracked snippets ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#134](https://github.com/gleanwork/mcp-server-tester/pull/134) docs: wire MCPFixtureApi and EvalExpectBlock to source via markdown-code ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#133](https://github.com/gleanwork/mcp-server-tester/pull/133) docs: wire EvalCase and EvalRunnerResult to source via markdown-code ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#128](https://github.com/gleanwork/mcp-server-tester/pull/128) docs: document clientCredentials, baseline regression, and server comparison ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#126](https://github.com/gleanwork/mcp-server-tester/pull/126) docs: fix stale content, add markdown-code for snippet sync ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#123](https://github.com/gleanwork/mcp-server-tester/pull/123) refactor!: rename llm_host eval mode to mcp_host ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 2
- Steve Calvert ([@scalvert](https://github.com/scalvert))
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v1.0.0-beta.3 (2026-03-02)

#### :rocket: Enhancement
* [#103](https://github.com/gleanwork/mcp-server-tester/pull/103) feat: set User-Agent header on all HTTP MCP requests ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix
* [#102](https://github.com/gleanwork/mcp-server-tester/pull/102) fix: add mise.toml and align all Node version references to Node 22 LTS ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#99](https://github.com/gleanwork/mcp-server-tester/pull/99) fix: remove accuracy alias, document snapshot context, complete README matcher table ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :memo: Documentation
* [#100](https://github.com/gleanwork/mcp-server-tester/pull/100) docs: document mcpAuthTest export and when to use it vs test fixture ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v1.0.0-beta.2 (2026-03-02)

#### :bug: Bug Fix
* [#95](https://github.com/gleanwork/mcp-server-tester/pull/95) fix: guard toMatchToolSnapshot against invalid regex + confirm partialMatch key-order safety ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#96](https://github.com/gleanwork/mcp-server-tester/pull/96) fix: warn on low iterations in llm_host mode and poor baseline coverage ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :memo: Documentation
* [#97](https://github.com/gleanwork/mcp-server-tester/pull/97) docs: document missing matchers, add 1.0 migration guide, add troubleshooting guide ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal
* [#98](https://github.com/gleanwork/mcp-server-tester/pull/98) chore: update CLAUDE.md LLMProvider list (remove ollama, add vertex-anthropic) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v1.0.0-beta.1 (2026-03-02)

#### :rocket: Enhancement
* [#93](https://github.com/gleanwork/mcp-server-tester/pull/93) feat: re-export test fixtures from top-level package path ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix
* [#91](https://github.com/gleanwork/mcp-server-tester/pull/91) fix: remove 'claude' judge provider alias, canonicalize on 'anthropic' ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#92](https://github.com/gleanwork/mcp-server-tester/pull/92) fix: add env to StdioMCPConfig, type samplingHandler, replace console.error ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#87](https://github.com/gleanwork/mcp-server-tester/pull/87) fix: classify infrastructure errors by err.code and document concurrency safety ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#86](https://github.com/gleanwork/mcp-server-tester/pull/86) fix: compute tool call precision accurately in non-exclusive mode ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#85](https://github.com/gleanwork/mcp-server-tester/pull/85) fix: remove @ai-sdk/ollama — package does not exist on npm ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal
* [#88](https://github.com/gleanwork/mcp-server-tester/pull/88) test: add comprehensive test suite for setupOAuth ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#89](https://github.com/gleanwork/mcp-server-tester/pull/89) test: add unit tests for toMatchToolSnapshot sanitizer logic ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#90](https://github.com/gleanwork/mcp-server-tester/pull/90) test: add CLI init and generate command tests ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#94](https://github.com/gleanwork/mcp-server-tester/pull/94) chore: remove internal QA review documents from docs/ ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#84](https://github.com/gleanwork/mcp-server-tester/pull/84) test: add bintastic integration tests for CLI commands ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v1.0.0-beta.0 (2026-03-01)

#### :rocket: Enhancement
* [#67](https://github.com/gleanwork/mcp-server-tester/pull/67) fix: change autoOpen reporter default from true to false ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#74](https://github.com/gleanwork/mcp-server-tester/pull/74) feat: add failureAlignment metric to server comparison ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#75](https://github.com/gleanwork/mcp-server-tester/pull/75) feat: add scenario and conversation history to llm_host simulation results ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#76](https://github.com/gleanwork/mcp-server-tester/pull/76) feat: export SnapshotSanitizers constants for IDE discoverability ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#48](https://github.com/gleanwork/mcp-server-tester/pull/48) feat: implement OAuth 2.1 client credentials grant for CI/CD machine-to-machine auth ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#40](https://github.com/gleanwork/mcp-server-tester/pull/40) feat: add TLS configuration (custom CA, client certs, rejectUnauthorized) to HttpMCPConfig ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#39](https://github.com/gleanwork/mcp-server-tester/pull/39) feat: handle 429 rate limit responses with Retry-After-aware backoff ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#27](https://github.com/gleanwork/mcp-server-tester/pull/27) feat: add experiment tracking metadata to eval results ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#26](https://github.com/gleanwork/mcp-server-tester/pull/26) feat: report judge score variance and warn on high stddev ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#41](https://github.com/gleanwork/mcp-server-tester/pull/41) feat: add HTTP proxy support via config or HTTP_PROXY/HTTPS_PROXY env vars ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#43](https://github.com/gleanwork/mcp-server-tester/pull/43) feat: expand built-in judge rubrics to 5-point scale ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#45](https://github.com/gleanwork/mcp-server-tester/pull/45) feat: aggregate tool precision/recall/F1 at dataset level in EvalRunnerResult ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#51](https://github.com/gleanwork/mcp-server-tester/pull/51) feat: warn when serverUrl uses http:// for non-localhost targets ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#42](https://github.com/gleanwork/mcp-server-tester/pull/42) feat: add HTTP-level trace logging via DEBUG=mcp-server-tester:http ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#17](https://github.com/gleanwork/mcp-server-tester/pull/17) feat(evals): EvalV2 parity + API cleanup — judge reps, rubric types, inline config, A/B comparison ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :bug: Bug Fix
* [#82](https://github.com/gleanwork/mcp-server-tester/pull/82) fix: declare all LLM provider peer deps and pin claude-agent-sdk ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#81](https://github.com/gleanwork/mcp-server-tester/pull/81) fix: replace duplicate UI types with re-exports from canonical source ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#80](https://github.com/gleanwork/mcp-server-tester/pull/80) fix: remove unused proxy credentials and sanitize proxy debug log ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#79](https://github.com/gleanwork/mcp-server-tester/pull/79) fix: sync CLI and template version from package.json ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#70](https://github.com/gleanwork/mcp-server-tester/pull/70) fix: move zod to dependencies (runtime requirement) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#72](https://github.com/gleanwork/mcp-server-tester/pull/72) fix: add Zod schema validation for judge responses and preflight cost warning ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#68](https://github.com/gleanwork/mcp-server-tester/pull/68) fix: add HTTPS validation for OAuth discovery endpoints and scope downgrade warning ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#73](https://github.com/gleanwork/mcp-server-tester/pull/73) fix: replace accuracy metric with assertionPassRate + infrastructureErrorRate ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#77](https://github.com/gleanwork/mcp-server-tester/pull/77) fix: add call-level timeouts and HTTP connection pooling ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#31](https://github.com/gleanwork/mcp-server-tester/pull/31) fix: send notifications/cancelled before closing MCP client on test cleanup ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#35](https://github.com/gleanwork/mcp-server-tester/pull/35) fix: remove @ai-sdk/* from peerDependencies to resolve major version conflict ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#30](https://github.com/gleanwork/mcp-server-tester/pull/30) fix: remove sampling capability declaration when no handler is registered ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#28](https://github.com/gleanwork/mcp-server-tester/pull/28) fix: require content array in isCallToolResult type guard per MCP spec ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#29](https://github.com/gleanwork/mcp-server-tester/pull/29) fix: use package.json version in MCP client info instead of hardcoded 0.1.0 ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#33](https://github.com/gleanwork/mcp-server-tester/pull/33) fix: update @modelcontextprotocol/sdk to latest to resolve CVE ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#20](https://github.com/gleanwork/mcp-server-tester/pull/20) fix: write OAuth token files with 0o600 permissions (owner-only) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#18](https://github.com/gleanwork/mcp-server-tester/pull/18) fix: pass authProvider to SSEClientTransport in HTTP fallback path ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#19](https://github.com/gleanwork/mcp-server-tester/pull/19) fix: apply connectTimeoutMs to client.connect() calls ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#23](https://github.com/gleanwork/mcp-server-tester/pull/23) fix: distinguish infrastructure errors from assertion failures in multi-iteration accuracy ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#21](https://github.com/gleanwork/mcp-server-tester/pull/21) fix: clear PKCE code verifier after successful token exchange ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#22](https://github.com/gleanwork/mcp-server-tester/pull/22) fix: redact state and code_challenge from OAuth debug logs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#32](https://github.com/gleanwork/mcp-server-tester/pull/32) fix: export MCPConfig as discriminated union type for compile-time transport validation ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#57](https://github.com/gleanwork/mcp-server-tester/pull/57) fix: replace non-exported extractTextFromResponse with extractText in examples and docs ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#59](https://github.com/gleanwork/mcp-server-tester/pull/59) docs: update quickstart.md to remove deprecated v0.10 API references ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#46](https://github.com/gleanwork/mcp-server-tester/pull/46) feat: add runtime warnings when eval config violates evals guide recommendations ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#49](https://github.com/gleanwork/mcp-server-tester/pull/49) fix: add XML structural boundaries in judge prompts to prevent prompt injection ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#50](https://github.com/gleanwork/mcp-server-tester/pull/50) docs: replace dangerous console.log token example in JSDoc with safe usage pattern ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :memo: Documentation
* [#83](https://github.com/gleanwork/mcp-server-tester/pull/83) docs: rewrite README for clarity ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#71](https://github.com/gleanwork/mcp-server-tester/pull/71) docs: add Windows storage limitation, Vercel adapter eslint explanations, Node version audit ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#60](https://github.com/gleanwork/mcp-server-tester/pull/60) docs: fix incorrect function names in api-reference.md to match actual exports ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#37](https://github.com/gleanwork/mcp-server-tester/pull/37) docs: update CONTRIBUTING.md to require Node 22+ (was Node 18+) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#64](https://github.com/gleanwork/mcp-server-tester/pull/64) docs: add CODEOWNERS and architecture.md to reduce bus-factor risk ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#58](https://github.com/gleanwork/mcp-server-tester/pull/58) docs: correct false claim about automatic reconnection in transports.md ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal
* [#71](https://github.com/gleanwork/mcp-server-tester/pull/71) docs: add Windows storage limitation, Vercel adapter eslint explanations, Node version audit ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#69](https://github.com/gleanwork/mcp-server-tester/pull/69) chore: delete dead reportTemplate.ts (908 lines of unused HTML/CSS/JS) ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#66](https://github.com/gleanwork/mcp-server-tester/pull/66) chore: remove pnpm-lock.yaml and add to .gitignore ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#36](https://github.com/gleanwork/mcp-server-tester/pull/36) fix: set playwright retries to 0 to surface flaky tests ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#55](https://github.com/gleanwork/mcp-server-tester/pull/55) test: add unit tests for OpenAI and Google judge implementations ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#53](https://github.com/gleanwork/mcp-server-tester/pull/53) test: add unit tests for CLI init and generate commands ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#52](https://github.com/gleanwork/mcp-server-tester/pull/52) test: add comprehensive unit tests for toPassToolJudge matcher ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#54](https://github.com/gleanwork/mcp-server-tester/pull/54) test: add unit tests for mcpReporter buildRunData including all expectation counters ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#56](https://github.com/gleanwork/mcp-server-tester/pull/56) test: add integration tests for Vercel AI SDK MCP tool schema conversion ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#63](https://github.com/gleanwork/mcp-server-tester/pull/63) test: dogfood custom matchers (toContainToolText, toBeToolError) in e2e tests ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v0.12.0 (2025-12-16)

#### :boom: Breaking Change
* [#15](https://github.com/gleanwork/mcp-server-tester/pull/15) chore: rename package from @mcp-testing/server-tester to @gleanwork/mcp-server-tester ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal
* [#16](https://github.com/gleanwork/mcp-server-tester/pull/16) fix: examples and exports after org migration ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v0.11.0 (2025-12-15)

#### :boom: Breaking Change
* [#14](https://github.com/mcp-testing/server-tester/pull/14) feat: unified assertion architecture with Playwright matchers ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

See [Migration Guide (v0.11)](docs/migration-0.11.md) for upgrade instructions.

#### Committers: 1
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v0.10.4 (2025-12-13)


## v0.10.3 (2025-12-13)

#### :rocket: Enhancement
* [#13](https://github.com/mcp-testing/server-tester/pull/13) feat: improve reporter UI with collapsible panels and better layout ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v0.10.2 (2025-12-11)

#### :bug: Bug Fix
* [#12](https://github.com/mcp-testing/server-tester/pull/12) feat: Use Playwright context as single source of truth for reporter metadata ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v0.10.1 (2025-12-10)

#### :bug: Bug Fix
* [#11](https://github.com/mcp-testing/server-tester/pull/11) feat: Improve OAuth token refresh and simplify test fixture auth ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v0.10.0 (2025-12-10)

#### :rocket: Enhancement
* [#10](https://github.com/mcp-testing/server-tester/pull/10) feat: Migrate CLI commands to Ink ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#9](https://github.com/mcp-testing/server-tester/pull/9) feat: Add authType metadata for test result filtering ([@steve-calvert-glean](https://github.com/steve-calvert-glean))
* [#8](https://github.com/mcp-testing/server-tester/pull/8) feat: Add error expectation support for testing error cases ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1
- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))


## v0.9.0 (2025-12-06)

#### :boom: Breaking Change

- [#6](https://github.com/mcp-testing/server-tester/pull/6) refactor!: Simplify token storage API to single clear path ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### :house: Internal

- [#7](https://github.com/mcp-testing/server-tester/pull/7) chore: Apply Prettier formatting across codebase ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1

- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

## v0.8.0 (2025-12-05)

#### :rocket: Enhancement

- [#5](https://github.com/mcp-testing/server-tester/pull/5) feat: Add snapshot testing, token export command, and OAuth improvements ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

#### Committers: 1

- Steve Calvert ([@steve-calvert-glean](https://github.com/steve-calvert-glean))

## v0.7.0 (2025-12-04)

#### :rocket: Enhancement

- [#4](https://github.com/mcp-testing/server-tester/pull/4) fix: Hardens file permissions for token storage ([@scalvert](https://github.com/scalvert))
- [#3](https://github.com/mcp-testing/server-tester/pull/3) feat: Adds login CLI command for OAuth flows ([@scalvert](https://github.com/scalvert))

#### Committers: 1

- Steve Calvert ([@scalvert](https://github.com/scalvert))

## v0.6.1 (2025-12-01)

## v0.6.0 (2025-11-29)

## v0.5.1 (2025-11-27)

## v0.5.0 (2025-11-27)

# Changelog
