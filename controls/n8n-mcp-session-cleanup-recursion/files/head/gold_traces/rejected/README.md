# Recordings that could not become gold traces

The file next to this note is the sanitized recording of the test "closes a
session on DELETE and refuses later requests for it" from
tests/integration/http-server/session-lifecycle.test.ts, as recorded on this
commit. The test passes. The recording is 1.9 MB and 6,992 events because
SingleSessionHTTPServer#removeSession appears nested 3,430 times inside itself
under one HTTP DELETE /mcp: removeSession closes the transport, the transport's
close handler calls removeSession again, and the chain only ends when the call
stack is exhausted. The other three lifecycle tests in the same file (create and
reuse a session, expire a session, shut down with several sessions open) record
the same shape at 6,400 to 34,000 events, and on this commit the recorded run ends
with six unhandled "Maximum call stack size exceeded" rejections that vitest
reports after the tests pass.

The gold-traces engine flags these recordings as too large and dominated by one
repeated call, one of them differs in size from run to run, and the AppMap CLI
cannot build a sequence diagram from any of them (its diagram builder overflows
its own stack, and with a larger stack the diagram exceeds the JSON string
limit). So they cannot be blessed, and the lifecycle paths stay uncovered by the
gold set until the cleanup stops calling itself. This file is kept as the
evidence for that decision. It is not read by the engine.
