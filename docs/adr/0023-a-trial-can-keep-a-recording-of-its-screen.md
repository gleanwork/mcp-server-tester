---
status: accepted
---

# A trial can keep a recording of its screen

People who label or debug a desktop client's trials want to see what the app showed: an inline HTML answer, an artifact the agent made, a question it asked, the app stuck on a dialog. A run keeps the transcript, the agent's files (ADR 0022) and, when a trial fails, one screenshot (`mst-diagnosis/`). Rendering those again elsewhere often doesn't match what the app showed, and the pairwise labeler can't render many of them. Keeping the trial's machine to look at later would keep the eval account's sign-in on a disk, costs money for as long as it's kept, and for first-party Cowork wouldn't hold the session at all: that lives on claude.ai.

The Linux desktop clients run their app on an X display in the client's container (`Xvfb`, 1440x900 in MST's images; the first-party runtime names its own display), so MST can record that screen while the trial runs.

## Decision

- **Recording is a mode a run asks for.** `"run": { "record": "screen" }` in the eval config, or `mst run --record screen`. It is off by default. A run that redacts stored responses (`redactStoredResponses`) can't record: a video can't be redacted, so the config fails to load.
- **A client says whether it can record**, as a property of its definition, not an `if` on a product in core. The Linux desktop clients can: `cowork` (both modes), `chatgpt` and `codex-app`, on whichever runner starts their container. MST records the display the client's driver uses. Other clients, and the macOS ones, keep no recording; the run warns once per variant at load and goes on.
- **A trial keeps its recording in `mst-recording/`** in its artifacts: `screen.mp4`, and `recording.json` with `"status": "recorded"`, `"truncated"` or `"unavailable"` with a `reason`, the frame rate, the size and the `segments` (`turn`, `walkthrough`) with their start times. Like `mst-diagnosis/`, it is evidence for whoever reads the run, not the task's output: judges don't see it. A reader must not take an unavailable recording for a blank screen.
- **The recording covers the trial.** It starts after the app is reset for the trial, before the prompt is sent, and stops after the answer is captured and the walkthrough ends: questions the agent asks and their answers are on it. A trial that fails or times out keeps what was recorded. A recording that fails never fails the trial; `recording.json` says why.
- **After the turn, a client can walk through what the trial made**, on the recording, as a client property beside recording. Cowork on Linux opens each file its answer presents in Claude's file viewer, widens the viewer when it can, and pages through the file: at most 5 files and 15 pages each. It only views: it presses a file's card and the viewer's own controls and brings the file's next lines into view, never clicks into a file, types, sends or answers. The walkthrough runs after the answer and the files are captured, and only after a trial that ended without an error, so it can't change what is graded; it has its own time limit (90 s), and one that fails never fails the trial. `recording.json` says what it showed (`walkthrough`: `files` and `pages`, or a `reason`).
- **MST records with `ffmpeg`** (`x11grab`) in the client's container: H.264 in a fragmented MP4 that stays playable if the recording is cut off, at 5 frames a second, which browsers play as is. The run report plays it beside the trial.
- **A recording has its own limit**, 256 MiB, outside the trial artifacts' 64 MiB. At the limit MST stops recording and keeps what it has (`"truncated"`).

## Considered

- **Keep the trial's machine, and restore it to look at later.** The disk holds the eval account's sign-in and connector tokens, so whoever restores it can act as the account. It costs money for as long as it's kept, and needs inbound access to the project for a browser desktop. A first-party Cowork session is on claude.ai, not on the machine.
- **A screenshot every few seconds.** Not much smaller than a low-frame-rate video of a mostly still screen, and it loses scrolling and what the app showed in between.
- **The browser's own video (Playwright, the DevTools screencast).** It records one browser page, not a desktop app. A plugin's browser client can use it to record its trials the same way, under the same `mst-recording/` contract.
- **A live view of the trial (VNC) instead of a recording.** Someone would have to watch while it runs; labeling happens later.
- **Recording on by default.** Every trial would store tens of MB, and the screen shows everything the eval account can see.

## Consequences

- The Linux images get `ffmpeg`, so they grow.
- A recorded trial stores roughly 1–3 MB a minute, and the recording takes some of the machine's CPU while the trial runs. A shard's limits are unchanged.
- A recording shows everything on the screen, including the connectors' data the agent opened. It is kept wherever the run is: the run's result store needs the same access control as its transcripts.
- A trial with a walkthrough takes up to its limit longer.
