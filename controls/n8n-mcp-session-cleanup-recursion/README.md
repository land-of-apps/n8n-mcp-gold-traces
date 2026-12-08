# n8n-mcp: The cleanup that cleaned itself up, forever

<!-- cover:start -->
## At a glance

n8n-mcp is an MCP server that lets AI assistants work with n8n automation workflows. Closing a session closes its network transport, and the transport's close handler closes the session again, so the two call each other until the program runs out of stack. One ordinary DELETE of a session nests `removeSession` 3,430 times; a container restart, where every connection closes at once, crashes the server. **Resiliency, other I/O.** Control case: introduced by the merge under review (HEAD e11a885b0).

![What goes wrong](diagrams/issue-flow.svg)

## What the recordings show

Every call, query and exception below is from the AppMap recordings committed in this folder. The boxes quote the source line behind each step. Drawn with the `appmap-diagram` skill from getappmap/skills; the notes behind them are in [`diagrams/`](diagrams/), so they can be drawn again.

**One DELETE, recorded** (first 6 of 3,430 nested calls): `removeSession` calls itself through the transport's close handler, and nothing stops it. The full 1.9 MB recording is in `files/base/gold_traces/rejected/`.

![sequence-recursion](diagrams/sequence-recursion.png)

## Reproduce it

```sh
./reproduce.sh            # rebuild both commits and compare the committed recordings
RECORD=1 ./reproduce.sh   # also re-run the tests and re-record
```

Full requirements and steps: [Reproduce the review](#reproduce-the-review).

---
<!-- cover:end -->

track          control, known defect, HEAD introduced it; replayed as if reviewing the PR
    upstream       czlonkowski/n8n-mcp
    what it is     Server that lets AI assistants drive n8n workflow automation
    stack          TypeScript, Node, SQLite (a local file database, no server)
    BASE           4566253bd   the commit before the change
    HEAD           e11a885b0   the merge that introduced it
    bug shipped    12 Oct 2025
    bug fixed      13 Oct 2025 (PR 316), feature withdrawn 14 Oct (PR 322)
    in production  One day, then the whole feature was withdrawn the day after
    taxonomy       AI-G12

This case was rebuilt to follow the repository's six-stage protocol exactly. Each
section below is one stage, in plain English. The review of HEAD against BASE is in
[REVIEW.md](REVIEW.md), written as the review the pull request would have received
before merge.

MCP means Model Context Protocol, the standard an AI assistant uses to talk to a tool
server. A session is one assistant's live connection to the server. A transport is the
object that holds that network connection. A gold trace is a recorded test run that
shows which functions, queries, and requests the test actually executed.

## What the application does

n8n-mcp lets an AI assistant such as Claude operate n8n, a workflow automation tool,
through MCP. In HTTP mode the server keeps a session per connected assistant. When a
connection drops, the server has to tidy the session away. The part this case records is
the HTTP server's session lifecycle: authenticate a request, create a session, reuse it,
close it, let it expire, and shut the server down with sessions open.

## Stage 1: Know where the bug is

The bug is in `src/http-server-single-session.ts`. Closing a session closes its
transport, and the transport's close handler closes the session again, so the two call
each other until the program runs out of stack and crashes. A container restart, where
every connection closes at once, triggers it for real. This knowledge picked the case
(BASE is the commit before the change, HEAD is the merge that added it) and is used only
to judge the result at the end. Nothing from it went into the baseline at stage 2.

## Stage 2: Build the AppMap coverage on BASE

On the BASE commit, `appmap-setup` produced three commits and `appmap-gold-traces`
produced one, in this order:

    config        appmap.yml, recording the application's own code under src/ in full
    exclusions    prune the logger from recordings
    commands      gold_traces/manifest.yaml with the vitest record command
    gold baseline the curated recordings

**Recording depth.** `appmap.yml` records everything under `src/` in full, so the trace
shows the whole call structure of the server's own code. One exclusion: the logger,
which runs at every step of every request and was about a third of all calls in a
recording. Its behavior is covered by `tests/logger.test.ts`. Three functions carry
AppMap labels, so a review can interpret a change to them: the token check
(`security.authentication`), session removal (`http.session.clear`), and the periodic
expiry sweep (`job.perform`). The labels are set in `appmap.yml` and not as source
comments, because vitest's build step strips comments before the recorder sees the code.

**Coverage a diligent team would have on BASE.** The project's own HTTP server tests all
replace the transport, the Express web framework, and the MCP server with stand-ins, so
they never drive a real connection and never record what the server actually does. So a
new test file was written as ordinary coverage,
`tests/integration/http-server/session-lifecycle.test.ts`. It starts the real server and
drives it over a real socket with the real MCP transport on a private copy of the shipped
node database, and it covers what a team writes as a matter of course for a server that
holds sessions: a request refused without a token and with a wrong token, a session
created and reused, a session closed with DELETE, an idle session expired, and a shutdown
with a session open. None of these tests is aimed at the recursion.

**What the gold set became.** Two of those tests produced clean, small, stable
recordings and became gold traces on BASE:

- `refuses a request without a bearer token and one with the wrong token`
- `refuses a request for a session id the server does not know`

The other four tests pass, but their recordings could not be blessed. Each drives a real
session close, so each shows `removeSession` nested thousands of times inside itself: the
DELETE recording is 1.9 MB and 3,430 levels deep, the shutdown recording is deeper still,
one of them is a different size on every run, and the AppMap CLI cannot build a sequence
diagram from any of them. So the lifecycle paths stay uncovered by the gold set. One
sanitized example is kept in `gold_traces/rejected/` as the evidence for that decision,
with a note. This is the honest gap the protocol asks for: the test exists and runs, but
its recording is not a usable baseline.

## Stage 3: Apply the change

The four setup commits were cherry-picked onto the HEAD commit. The project built, and
the two gold entries re-recorded with the same config. A dry-run update showed one of the
two would change (`refuses a request for a session id the server does not know`), because
the change rewrote the refusal branch around the new restoration path. Nothing was added
yet.

## Stage 4: Review the drift and the coverage

The change is about 11,800 lines because the feature landed as one merge, with the
session code concentrated in `src/http-server-single-session.ts` (+879 lines),
`src/mcp-engine.ts` (+186), `src/mcp/server.ts` (+35), and a new
`src/types/session-restoration.ts`. The compare of the two gold entries showed the
unknown-session refusal changed in one small way and the auth refusal did not. The
`covers` command confirmed the two entries run `SingleSessionHTTPServer` but no baseline
ran `createSession`, `restoreSessionWithRetry`, `emitEvent`, the engine's public session
API, or `validateDatabaseHealth`.

Written down before adding anything, the important behaviors the change touches that no
gold trace reached:

- A session rebuilt from a store when a request arrives for a session the server has
  forgotten (`restoreSessionWithRetry`, `createSession`), and whether it can then serve
  that request over a real connection.
- The negative branches of restoration: the store declines, the restored configuration is
  invalid, the lookup times out.
- Closing and shutting down sessions that were rebuilt this way, which is the restart
  scenario the feature exists for.
- The database health check, which the change makes return early whenever the environment
  is set to test.

These are decided in the server's restoration branch, in `createSession`, in
`removeSession`, and in the MCP transport, which the stage 2 baseline did not reach.

## Stage 5: Go deep on those areas, on both branches

For the behaviors named at stage 4, a second integration test file was added on HEAD,
`tests/integration/http-server/session-restoration.test.ts`. It gives the real server a
lookup hook the way a deployment with a session store would, and drives it over a real
socket. It covers a forgotten session rebuilt through the hook and served a real request,
the hook declining a session it does not remember, a rebuilt session closed with DELETE,
and a shutdown with three rebuilt sessions open (the restart scenario). Two of the
change's own tests were added as gold too: the engine's public session API (create, read,
delete) and a restoration that retries a transient failure. Six new entries were seeded on
HEAD.

These restoration tests only run on HEAD, because the restoration hook, the engine session
API, and the retry policy do not exist on BASE. That is stated in the manifest and here.
The stage 2 tests run on both branches.

## Stage 6: Compare and review

The final compare of the committed gold traces is 1 changed, 6 new, 0 removed. The
changed trace is the unknown-session refusal: on HEAD its refusal branch now runs through
the restoration path before refusing. The six new traces are the restoration behaviors,
and they run as the feature intends: the hook is asked, the session is rebuilt, the
negative branches refuse, DELETE and shutdown clean rebuilt sessions up.

**Was the bug caught, and by which stage?** Not by the gold-trace compare, at either
stage. The recursion is a latent defect present on both BASE and HEAD, so a before-and-
after comparison cannot flag it as new, because it is not a change. The gold traces that
can be blessed never trigger it: a rebuilt session's transport is never put through the
initialize handshake, so its close handler has no session id and does not re-enter
`removeSession`. The recursion needs an initialized transport, which only the stage 2
lifecycle tests produce, and those recordings cannot be blessed.

Where the bug does show is the moment stage 2 runs its ordinary close test. Running
`tests/integration/http-server/session-lifecycle.test.ts` on BASE overflows the stack:
the run prints sixteen "Maximum call stack size exceeded" lines while the tests still
report as passed, because the overflow escapes as an asynchronous rejection rather than a
test failure. The recording of that run is `removeSession` nested 3,430 deep. So the bug
is caught by writing and running the stage 2 close test, and read directly from the
recording kept in `gold_traces/rejected/`, not from the compare. No stage 5 test was
needed for the recursion. Stage 5 was needed for the restoration behavior, and it earned
its own finding: a rebuilt session, driven over a real socket, answers its first request
with `400 Server not initialized`, while the change's own test hides that behind a
stand-in response object.

## Tooling limitations met, and how they were handled

Three limitations shaped the result. All three are documented here because each is a fact
about the review tooling, not only about this case.

- **The compare counts only test recordings as changed.** The CLI's compare marks a
  recording changed only when its `metadata.recorder.type` is `tests`. The vitest recorder
  already sets that type, so this did not bite here, but it is why the recordings are made
  through a test runner and not by driving the server as a bare process.

- **The compare digest keeps only HTTP requests and a few labeled roots.** When it turns a
  recording into the shape it compares, the CLI keeps only the parts of the trace that sit
  under an HTTP request or under a function labeled `cli.command`, `job.perform`, or
  `message.handle`. The expiry sweep and the shutdown path are driven by direct calls, not
  by an HTTP request, so their events would drop out of the comparison entirely. Labeling
  the expiry sweep `job.perform` keeps it in. This is why that label is applied in
  `appmap.yml` and not only for description.

- **The archive step cannot diagram these traces, and the standalone workaround no longer
  works either.** Building the comparison first turns each recording into a sequence
  diagram. On the deeply recursive lifecycle recordings this overflows the diagram
  builder's own stack, and with a larger stack the diagram exceeds Node's maximum string
  length, so it cannot be written at all. The previous version of this case worked around
  the same failure with the standalone `appmap sequence-diagram` command, but with the CLI
  build used here (3.201.3) that command fails the same way, so it is no longer a
  workaround. This is why the recursive lifecycle recordings are kept out of the gold set
  rather than blessed. The same diagram step also fails on a much smaller trace, the
  unknown-session refusal, for a different reason: its single HTTP request has a
  `req.on('close')` continuation interleaved with the request's own return, and the
  builder reports "failed trying to compute event stack, call.id: 1". A trace with no
  diagram has no digest, so the compare treats it as unchanged and drops it. To get the
  true result the archives were unpacked by hand, the missing diagrams were generated one
  at a time with `appmap sequence-diagram` (which succeeds on these non-recursive traces),
  and `appmap compare` was run directly. That produced the reported 1 changed, 6 new, 0
  removed. `reproduce.sh` runs both: the plain helper compare, then this workaround.

## Where the tests run, and mocks

The protocol asks integration tests to use a real database in a container, with remote
services mocked and a check that the mocks have not drifted. For this case most of that
does not apply, for two reasons. First, n8n-mcp's database is SQLite, a local file, not a
database server, so there is nothing to run in a container. The tests work on a private
copy of the shipped `data/nodes.db`, the way the project's own integration tests do,
because the MCP server refuses to start on an empty database. Second, the code recorded
here, the HTTP server's session lifecycle and the MCP transport, talks to no third-party
service at all. The transport is in-process over a local socket.

The project does mock the one remote service it has elsewhere, the n8n REST API, with
hand-written request handlers in `tests/mocks/n8n-api/`, enabled by `MSW_ENABLED` in
`.env.test`. There is no automated check that these mocks match the real n8n API: no
contract test, no schema comparison, no recorded fixture refreshed on a schedule. The
only coverage against a live n8n is a separate set of tests under
`tests/integration/n8n-api/` that a developer runs against a real instance when they
supply its URL and key. None of that touches the session lifecycle this case records.

## Deviations from the previous version of this case

- The previous version installed the AppMap CLI from npm because it had no IDE. Here the
  CLI is already at `~/.appmap/bin/appmap` (3.201.3), and that copy was used.
- The previous version capped how many times a transport could be closed in the test, so
  the lifecycle recordings finished a few levels deep and were committed as gold, and
  reported the compare as 4 changed, 2 new. This version does not cap the close, so the
  recordings are thousands of levels deep and cannot be diagrammed or blessed. Instead the
  gold set is the two clean stage 2 refusals plus the six stage 5 restoration traces, and
  the recursive recordings are kept as evidence in `gold_traces/rejected/`. The result is
  1 changed, 6 new.
- Because the recursive traces are not blessed, the recursion is not visible in the
  compare at all. This version says so plainly, and points instead at the stack overflow
  the stage 2 test produces when it runs and at the rejected recording, where the shape is
  read directly.
- The standalone `appmap sequence-diagram` workaround that the previous version used to
  force the recursive traces through the compare no longer works with this CLI build. The
  workaround here is narrower: it only rescues the small non-recursive traces the archive
  step happens to choke on.

## What is in this folder

    README.md          this file, one section per protocol stage
    REVIEW.md          the AppMap behavioral review, findings first, setup notes at the end
    files/base/        every file the setup added on top of BASE
    files/head/        the same on top of HEAD, baselines re-recorded, restoration tests added
    reproduce.sh       rebuilds both branches in ./repo and runs the comparison

Nothing here is sent to the upstream project. The files only add recording configuration
and gold traces on top of two of its existing commits, in a local clone.

## Reproduce the review

Needs git, Node 22 or newer and npm, and the AppMap CLI at `~/.appmap/bin/appmap`
(3.201 or newer) or `appmap` on PATH, plus the skills from getappmap/skills (the script
clones them next to this folder if absent). No database service and no container: the
tests copy the shipped SQLite node database.

    ./reproduce.sh              rebuild the branches and compare the committed gold traces
    RECORD=1 ./reproduce.sh     also install, re-record every gold trace on both branches,
                                bless, and then compare

Re-recording needs `FEATURE_TEST_COVERAGE=false` and `TEST_RETRY_ATTEMPTS=0`, which the
manifest sets. To change what is recorded, edit `files/head/appmap.yml` (and the same file
under `files/base/`) or the manifest under `gold_traces`, and run the script again with
`RECORD=1`. The engine's commands are documented in
`skills/appmap-gold-traces/SKILL.md`.

## The commits the setup made

On `appmap-base`:

    5bb6e3d config: AppMap recording with appmap-node
    f303bc3 exclusions: prune the logger from AppMap recordings
    5d50d67 commands: gold-traces manifest with the vitest record command
    b9c957e gold baseline: HTTP authentication and unknown-session refusals

On `appmap-head`, the four above cherry-picked, then:

    303abff gold update: session restoration over HTTP, engine session API, retry

The commit SHAs are from one run of the setup and change if the branches are rebuilt.

Repositories, commits and pull request numbers are named. The people who wrote them are
not.

Copyright 2026 Elizabeth Lawler. CC BY 4.0.
