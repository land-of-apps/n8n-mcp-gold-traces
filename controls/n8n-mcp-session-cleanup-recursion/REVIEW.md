# AppMap Behavioral Review - session persistence (n8n-mcp PR 312)

**Revisions:** `appmap-head` (e11a885, merge of PR 312) vs `appmap-base` (e11a885^1,
4566253) · **Date:** 2026-09-16 · **Commits under review:** `1d34ad8` feat: implement
session persistence for v2.19.0, `085f6db` feat: session lifecycle events and retry
policy, plus the small follow-up fixes squashed into the merge (session id validation, a
test-mode database skip).

> ⚠️ **How this review works.** Gold traces are recorded test runs that show which
> functions, queries, and requests each test actually executed at runtime. Two tests that
> refuse a request (no token or a wrong token, and a request for a session the server does
> not know) were recorded on both revisions. Six more tests that drive the new session
> restoration paths were recorded on the head revision. The review reads what changed in
> those runs and reconciles it against the source diff. It is written as the review the
> pull request would have received before merge.
>
> Three caveats apply throughout. First, this is the first gold-trace baseline for this
> repository, so there is no prior history beyond these two revisions. Second, the diff is
> about 11,800 lines because the feature landed as one merge, far above the usual review
> budget, so the recordings and this review focus on the session lifecycle in
> `src/http-server-single-session.ts`. Third, the central defect, a cleanup that calls
> itself, is present on both revisions, so the before-and-after comparison does not flag
> it as a change. It is read directly from a recording, not from the compare. See Setup
> notes.

## What the change does

The pull request lets a connected assistant keep working after the server restarts.
Before the change a session lived only in the server's memory, so a restart threw every
session away. After the change the server can be handed a lookup function
(`onSessionNotFound`) that finds a session in a backing store and returns its
configuration, so the server rebuilds the session on the next request. It also adds events
that fire as sessions are created, restored, used, expired, and deleted, a public
programming interface to list, restore, and delete sessions from outside, and a retry
policy for the lookup. None of the existing single-session request handling was meant to
change.

## Summary

| Severity | Findings | Action required |
| --- | --- | --- |
| 🔴 High | 1 | Merge-blocking. The server destroys itself when many sessions close at once, which is exactly what a restart causes. |
| 🟡 Medium | 1 | A rebuilt session cannot actually answer a request, and the test that claims it can hides this. |
| 🟢 Low | 1 | A production safeguard is now skipped whenever the environment is set to test. |

The one action that matters: do not merge until session cleanup stops calling itself. The
feature the pull request adds is what makes the existing latent defect reachable in
production, because a restart rebuilds many sessions and then closes them all together.

## Findings

### 1 · 🔴 HIGH - a restart disconnects every connected assistant and crashes the server

**File:** [src/http-server-single-session.ts:220](src/http-server-single-session.ts#L220)
(`removeSession`), [:602](src/http-server-single-session.ts#L602) and
[:922](src/http-server-single-session.ts#L922) (the two close handlers),
[:206](src/http-server-single-session.ts#L206) (the expiry sweep) ·
**Evidence:** the recording of `tests/integration/http-server/session-lifecycle.test.ts`
kept in `gold_traces/rejected/`, and the run of that test file, which overflows the stack.

**Background.** A session owns a transport, the object that holds the network connection to
one assistant. When a session ends, `removeSession` is supposed to close that transport and
forget the session. The server also asks to be told when a transport closes on its own (the
assistant hangs up), so it can clean up then too. That request is the `onclose` handler, and
it calls `removeSession`.

```
removeSession(sid)
  |
  if transports[sid] exists:            <-- still there, not deleted yet
     await transport.close()
        |
        transport.close() calls onclose() at once   (MCP SDK)
           |
           onclose() -> removeSession(sid)
              |
              if transports[sid] exists:  <-- STILL true, delete has not run
                 await transport.close()
                    -> onclose() -> removeSession(sid) -> ...
     delete transports[sid]              <-- only reached after close() returns,
                                             which never happens
```

**What is right.** The intent is correct. Closing a transport and reacting to a transport
that closes itself are both things the server should do, and wiring `onclose` to cleanup is
a reasonable idea.

**What is off.** `removeSession` deletes the session from its table only after
`await transport.close()` returns. But `close()` calls the `onclose` handler before it
returns, and `onclose` calls `removeSession` again. On re-entry the session is still in the
table, so it closes the same transport again, which fires `onclose` again. The two call each
other until the call stack overflows and the process dies. In the recording kept under
`gold_traces/rejected/`, one DELETE drives `removeSession` nested 3,430 times inside itself.
Running the test file on either revision prints a wall of "Maximum call stack size exceeded"
rejections. The expiry sweep at line 206 makes it worse: it calls `removeSession` for each
idle session without waiting for one to finish before starting the next, so several of these
self-recursions run at once. `shutdown` closes every open session in turn, and each recurses.

To a person: when the container restarts, every assistant's connection closes at once. The
server tries to clean them all up, each cleanup restarts itself thousands of times, the
stack overflows, and the server crashes. Every connected assistant is disconnected, and the
ones that reconnect hit a server that keeps falling over. A single quiet session closing does
not reveal it, which is why it passed testing. The session persistence feature is what turns
this from latent into fatal, because persistence is why a restart now rebuilds many sessions
and then tears them all down together.

Note for accuracy: the same re-entrant close exists on the base revision. The feature adds a
second copy of the wiring in `createSession` (line 602, used when a session is rebuilt) and,
by making restarts rebuild many sessions, supplies the condition that triggers it. So this is
a defect the pull request makes reachable, not one it invents. Either way it must be fixed
before merge.

**Fix.** Break the cycle before closing. Detach the handlers and remove the session from the
table first, then close the transport, and guard against a second cleanup of the same
session.

```ts
private cleanupInProgress = new Set<string>();

private async removeSession(sessionId: string, reason: string): Promise<void> {
  if (this.cleanupInProgress.has(sessionId)) return;   // already cleaning this one
  this.cleanupInProgress.add(sessionId);
  const transport = this.transports[sessionId];
  delete this.transports[sessionId];                    // forget it BEFORE closing
  delete this.servers[sessionId];
  delete this.sessionMetadata[sessionId];
  delete this.sessionContexts[sessionId];
  try {
    if (transport) {
      transport.onclose = undefined;                    // stop the handler re-entering
      transport.onerror = undefined;
      await transport.close();
    }
  } finally {
    this.cleanupInProgress.delete(sessionId);
  }
}
```

Also `await` each `removeSession` in the expiry sweep so cleanups run one at a time, and set
a shutting-down flag the close handlers check so they do not fire cleanup while `shutdown` is
already doing it. Add a regression test that drives the real close path without a cap and
asserts it terminates:

```ts
it('cleans up without re-entering when a transport closes', async () => {
  const sid = await createSession(baseUrl);        // real transport, no close cap
  await fetch(`${baseUrl}/mcp`, { method: 'DELETE',
    headers: { authorization: `Bearer ${TOKEN}`, 'mcp-session-id': sid } });
  expect(await activeSessions(baseUrl)).not.toContain(sid);   // no overflow, no crash
});
```

### 2 · 🟡 MEDIUM - a rebuilt session cannot serve the request that rebuilt it

**File:** [src/http-server-single-session.ts:996](src/http-server-single-session.ts#L996)
(the restoration branch in `handleRequest`) · **Evidence:** gold trace
`asks the hook for a session it does not know and rebuilds it when the hook remembers it`.

**Background.** When a request arrives for a session the server does not know, the new code
asks the lookup function for its configuration, rebuilds the session with `createSession`,
and hands the request to the rebuilt session's transport.

```
POST /mcp  (forgotten session id, valid token)
  restoreSessionWithRetry -> hook returns saved config
  validateInstanceContext -> ok
  createSession           -> new server + transport, never handshaked
  hand request to transport
    -> 400 "Server not initialized"     <-- the recorded response
```

**What is right.** The lookup and rebuild work. The hook is called, the configuration comes
back, the session is recreated, and it appears in the active-session list.

**What is off.** The rebuilt transport has never been through the client initialize
handshake, and the MCP SDK refuses any request on a transport that has not been initialized.
Driven over a real connection, the follow-up request comes back `400 Bad Request: Server not
initialized`, not a real answer. The gold trace records exactly that response on the rebuilt
session. To a person: after a restart the assistant is told its session is back, but the very
request it sent is rejected, so restoration does not actually restore anything.

The change's own test does not catch this because it drives the server with a stand-in
request and response object and only checks that the status is not 400 or 404. It never
asserts that a real answer comes back. The test added here drives the same path over a real
socket, and the recording shows the `400 Server not initialized`.

**Fix.** Decide the intended behavior and test it end to end. Either mark the rebuilt
transport as initialized when the stored session was already initialized, or have the server
replay an initialize step before serving the first rebuilt request. Assert the follow-up
request returns a result, not `Server not initialized`.

### 🟢 Low

- **3** · Database health check is now skipped whenever the environment is test.
  [src/mcp/server.ts:272](src/mcp/server.ts#L272). The change adds an early `return` from
  `validateDatabaseHealth` when `NODE_ENV === 'test'`. In the gold trace
  `asks the hook ...`, `validateDatabaseHealth` runs during the rebuild and executes no SQL,
  which is the early return. It is there so the lifecycle tests can run against a stand-in
  database, but it disables a real production safeguard through an environment variable, and
  anything that sets `NODE_ENV=test` in a real deployment would silently lose the check.
  Prefer gating on an explicit test-only flag, or seed a minimal database so the check can
  run.

## Checks performed

| Check | Result | Note |
| --- | --- | --- |
| Recorded behavior compared | ⚠️ 1 changed, 6 new, 0 removed → #2 | Run-to-run noise such as timings and generated values is excluded, so each reported change is real. A CLI limitation hid the change under the default compare; see Setup notes. |
| Behavior changed in code the PR did not touch | ✅ none | The drift is confined to the session subsystem the diff changes. |
| Places that should have the check but do not | 🔴 → #1 | Cleanup has no guard against re-entering itself, and the expiry sweep does not wait for one cleanup before starting the next. |
| Tests and recordings for the new behavior | ❌ 1 gap → #2 | The change's restoration test uses a stand-in request and response and never drives a real request on the rebuilt session, so it passes while the real path fails. |
| Database queries | ✅ clean | No new or changed SQL across the gold set. |
| HTTP responses | ⚠️ → #2 | A rebuilt session answers `400 Server not initialized` instead of a result. |
| Intended changes confirmed by a recording | ✅ | Session rebuild through the hook, the hook declining, DELETE and shutdown on rebuilt sessions, the engine session API, and a retried restoration all run as the feature intends, shown by the six new traces. |

<details>
<summary><b>Review detail</b> - features, coverage, labels, drift</summary>

### Feature List

1. **Session restoration hook** - an unknown session id is looked up through
   `onSessionNotFound` and rebuilt with `createSession`. Produced runtime drift (new traces).
2. **Restore retry policy** - the hook is retried with a timeout (`restoreSessionWithRetry`).
   Covered by a gold trace (a retried restoration).
3. **Public session API** - `restoreSession`, `getSessionState`, `getAllSessionStates`,
   `deleteSession` on the engine. Produced runtime drift (new trace).
4. **Session lifecycle events** - `emitEvent` fires on create, restore, access, expire,
   delete. Runs in the restoration and restart traces.
5. **Test-mode database health skip** - `validateDatabaseHealth` returns early under
   `NODE_ENV=test`. Runs in the restoration trace with no SQL. → #3
6. **Session id validation relaxed** - any non-empty id is accepted, for MCP proxy
   compatibility. Runs in the unknown-session refusal trace.

### Coverage Matrix

| Feature | Covered by | Status |
| --- | --- | --- |
| Request authentication (no token, wrong token) | `refuses a request without a bearer token ...` | ✅ |
| Refuse a request for an unknown session | `refuses a request for a session id the server does not know` | ✅ |
| Session rebuild through the hook | `asks the hook for a session it does not know ...` | ⚠️ passes but surfaces #2 |
| Hook declines an unknown session | `refuses a request for a session the hook does not remember` | ✅ negative branch |
| Close a rebuilt session | `closes a restored session on DELETE` | ✅ |
| Shutdown with several rebuilt sessions | `shuts down with several restored sessions open ...` | ✅ restart scenario |
| Engine session API create/get/delete | `should support session lifecycle workflow` | ✅ |
| Restore retry and timeout | `should retry transient failures and eventually succeed` | ✅ |
| **Re-entrant cleanup guard** | **no blessable trace; read from `gold_traces/rejected/`** | ❌ **uncovered by the gold set** → #1 |
| **A real request served on a rebuilt session** | rebuilt session answers `400 Server not initialized` | ❌ **broken** → #2 |
| Create/reuse/expire/close a normal session | the four lifecycle tests, recordings un-blessable | ❌ run, but no baseline (see Setup notes) |

To close #1's row: the lifecycle tests already drive the path, but their recordings cannot be
blessed. The row is closed by fixing the cleanup and adding a bounded regression test that
asserts termination (shown in #1). To close #2's row: make the rebuilt session answer a real
request and assert it over a real socket.

### Suggested Labels

Already applied in `appmap.yml`, so the review could interpret them:

- **`security.authentication`** - `AuthManager.timingSafeCompare`, the token check on
  POST /mcp.
- **`http.session.clear`** - `SingleSessionHTTPServer.removeSession`, which forgets a
  session and closes its connection.
- **`job.perform`** - `SingleSessionHTTPServer.cleanupExpiredSessions`, the periodic expiry
  sweep. This label also keeps the sweep in the comparison, which otherwise keeps only HTTP
  requests as roots.

### Behavioral Drift

One trace changed: the unknown-session refusal. On the base revision its refusal branch
checks the transport table and refuses; on the head revision the same branch now runs through
the restoration path (the lookup hook is consulted) before refusing, so the recorded call
shape differs by one step. This is the intended reshaping of that branch and is bless-able.
The six new traces are the restoration behaviors, with no base counterpart. No trace moved in
a subsystem the diff did not touch, so there is no unexplained side effect. The one thing the
drift does not flag is the re-entrant cleanup: it is present on both revisions, so the compare
cannot mark it as new. It is read directly from the un-blessable recording, where
`removeSession` appears nested inside itself, which is finding #1.

</details>

## Setup notes

**Commits made** on the two work branches in a local clone (never pushed). The four setup
commits were made on `appmap-base` and cherry-picked onto `appmap-head`, so each has two
SHAs.

| Step | `appmap-base` | `appmap-head` |
| --- | --- | --- |
| config (appmap.yml, labels, .gitignore) | `5bb6e3d` | `23f5f42` |
| exclusions (prune logger) | `f303bc3` | `73bba36` |
| commands (manifest + CLAUDE.md) | `5d50d67` | `069a035` |
| gold baseline | `b9c957e` | `a10b1e6` |
| gold update (HEAD only) | - | `303abff` |

`appmap-base` is at e11a885^1 (4566253), `appmap-head` is at e11a885.

**Recording depth.** `appmap.yml` records everything under `src/` in full, excludes the
logger (a third of all calls in a recording, its behavior unit-tested), and labels the token
check, session removal, and the expiry sweep.

**A new test was written on BASE**, `tests/integration/http-server/session-lifecycle.test.ts`,
because the project's own HTTP server tests replace the transport, Express, and the MCP server
with stand-ins and never drive a real connection. The new test starts the real server, drives
it over a real socket with the real MCP transport on a private copy of the shipped node
database, and covers authentication, session create and reuse, DELETE, expiry, and shutdown.
It is deterministic and passes on both revisions. Two of its tests became gold (the two
refusals). The four that drive a real session close could not be blessed: each records
`removeSession` nested thousands deep (the DELETE recording is 3,430 deep, 1.9 MB), one is a
different size on every run, and the AppMap CLI cannot build a sequence diagram from any of
them. A sanitized DELETE recording is kept in `gold_traces/rejected/`.

**A second test file was added on HEAD**, `tests/integration/http-server/session-restoration.test.ts`,
at stage 5, for the behaviors the drift showed no trace reached: a forgotten session rebuilt
through the hook and served a real request, the hook declining, DELETE on a rebuilt session,
and shutdown with three rebuilt sessions open. It only runs on HEAD, because the restoration
hook does not exist on BASE. Two of the change's own tests were added as gold too, the engine
session API and a retried restoration.

**What did not work, and the workaround.**
- The default compare reported `0 changed, 6 new`. The CLI's archive step could not build a
  sequence diagram for the unknown-session refusal trace: its single HTTP request has a
  `req.on('close')` continuation interleaved with the request's own return, and the builder
  throws `failed trying to compute event stack, call.id: 1`. A trace with no diagram has no
  digest, so the compare treats it as unchanged. Worked around by unpacking each side's
  archive, generating the missing diagrams with the standalone `appmap sequence-diagram`
  command (which succeeds on these non-recursive traces), and running `appmap compare`
  directly. That gave the true result: 1 changed, 6 new, 0 removed.
- The recursive lifecycle recordings defeat the diagram builder entirely (a stack overflow in
  the builder, then a diagram larger than Node's maximum string length). The standalone
  command does not rescue them either, unlike in the previous version of this case. So they
  are kept out of the gold set and read directly as evidence for finding #1.
- The MCP server refuses to start on an empty database. The tests work on a private copy of
  the shipped `data/nodes.db`, the approach the project's other integration tests use.
- `start()` returns before the listening socket is bound, so the tests wait for the server's
  `listening` event before reading its port.

**No container database, no service mocks in scope.** n8n-mcp's database is SQLite, a local
file, so there is nothing to run in a container. The recorded code, the HTTP session
lifecycle and the MCP transport, calls no third-party service. The project mocks the n8n REST
API elsewhere with hand-written MSW handlers under `tests/mocks/n8n-api/`, and there is no
automated check that those mocks match the real API (no contract test or schema comparison);
none of that touches the session lifecycle recorded here.

**Historical outcome, for context.** A hotfix shipped the next day (318986f, PR 316) added
exactly the guard finding #1 recommends: a per-session in-progress set, a shutting-down flag,
handler detachment before close, and awaited cleanups. Two days after the merge the
maintainers reverted the whole feature (8d20c64, PR 322).

Copyright 2026 Elizabeth Lawler. CC BY 4.0.
