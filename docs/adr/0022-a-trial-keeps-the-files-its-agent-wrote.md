---
status: proposed
---

# A trial keeps the files its agent wrote

Judges read a trial's client artifacts (`trial.artifactsDir`). For a Cowork task, those hold the files the agent wrote (`outputs/`) and its audit log. For `codex-cli`, `chatgpt` and `codex-app` they held only the rollout trace: Codex's working directory and the ChatGPT app's task folder were removed with the trial or the batch, and the matched native session stayed on the trial machine. A judge comparing two clients' answers (a pairwise judge in a sandbox, say, as ACE runs it) couldn't see what one of them made.

ACE keeps a ChatGPT Work turn's files this way: a hash of each file in the workspace before Send, and after the turn a copy of each file whose hash changed. When it took no baseline, it records that the files are unknown, and its pairwise eval skips the query rather than judge an empty sandbox.

## Decision

- **A trial keeps what its agent created or changed in its working folder** under `outputs/`, at its path in the folder, and `outputs.json` lists the files. MST hashes the folder before the prompt is sent and compares after the turn. A file the agent deleted is not recorded.
- **`outputs.json` says whether the files are known.** `"enumeration": "workspace_snapshot"`, or `"unavailable"` with a `reason`; then no file is kept. They are unknown when the client has no folder MST can read, when the trial wasn't attributed a unique native session or that session ran in another folder (`turn_context.cwd`), or when the folder or its changes are over the limits. A reader must not take an unavailable enumeration for an empty folder.
- **Trials that run at once never share a folder.** `codex-cli` with a `cwd` and `concurrency` over 1 runs each trial in its own copy-on-write copy of the folder the `cwd` names; one trial at a time, or a `read-only` sandbox, in which Codex writes nothing, runs in the `cwd` itself. The ChatGPT app opens each task in MST's folder, ChatGPT Work in Work mode as ACE does (`codex://threads/new?mode=work&path=`).
- **A client's native session log is `native-session.jsonl`**: Codex's rollout file for `codex-cli`, the matched native session for `chatgpt` and `codex-app`.
- **The agent owns the folder.** MST never follows a link in it, reads only regular files, leaves out hidden names, and replaces known credentials in each copy, as in the transcript.

## Considered

- **Copy the whole folder.** A shared folder holds earlier trials' files, and a judge would credit this trial with them.
- **Fail the trial over a limit.** Its answer is still worth grading; only its files are unknown, and `outputs.json` says so.
- **Attribute a shared folder's changes from the native session.** Codex's session records the edits its patch tool made, not a file a shell command wrote.
- **Keep files the agent deleted as deleted entries.** No judge reads them, and ACE doesn't record them.

## Consequences

- A trial's artifacts hold up to 32 MiB more, inside the copy's 64 MiB; the rollout trace gets what's left.
- `codex-cli` trials with a `cwd` start from different states: one at a time, each sees the earlier trials' edits; at once, each starts from the `cwd` as it was. Copying a large `cwd` costs time and disk where the filesystem can't clone.
- A `cwd` with more than 2,000 files to hash, 1,024 directories, or directories more than 15 deep keeps no files: under `outputs/`, its deepest file must still fit the copy's 16 directories.
- A ChatGPT turn whose session names no folder keeps no files.
