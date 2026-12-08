# n8n-mcp gold trace examples

<!-- cover:start -->
## The issues in this repository

Each issue has its own folder with its own README and `reproduce.sh`. Pick one, open its folder, and follow "Reproduce it". The pictures are drawn from the recordings in that folder.

### [n8n-mcp: The cleanup that cleaned itself up, forever](controls/n8n-mcp-session-cleanup-recursion/)

n8n-mcp is an MCP server that lets AI assistants work with n8n automation workflows. Closing a session closes its network transport, and the transport's close handler closes the session again, so the two call each other until the program runs out of stack. One ordinary DELETE of a session nests `removeSession` 3,430 times; a container restart, where every connection closes at once, crashes the server. **Resiliency, other I/O.** Control case: introduced by the merge under review (HEAD e11a885b0).

[![What goes wrong](controls/n8n-mcp-session-cleanup-recursion/diagrams/issue-flow.svg)](controls/n8n-mcp-session-cleanup-recursion/)

<details><summary>Show the before and after traces</summary>

**One DELETE, recorded** (first 6 of 3,430 nested calls): `removeSession` calls itself through the transport's close handler, and nothing stops it. The full 1.9 MB recording is in `files/base/gold_traces/rejected/`.

![sequence-recursion](controls/n8n-mcp-session-cleanup-recursion/diagrams/sequence-recursion.png)

</details>

Reproduce: [controls/n8n-mcp-session-cleanup-recursion/](controls/n8n-mcp-session-cleanup-recursion/) (see its README).
<!-- cover:end -->

AppMap gold trace review cases for n8n-mcp: each case folder holds the setup files Devin wrote (appmap.yml, the gold trace manifest, focused tests, setup scripts), the recordings, the review, and a `reproduce.sh` that rebuilds it.

How every case is built is in [PROTOCOL.md](PROTOCOL.md). Folder layout is the same as the original `evlawler/goldtrace-examples` repository, so relative paths in the scripts still work.

## Cases

- [`controls/n8n-mcp-session-cleanup-recursion`](controls/n8n-mcp-session-cleanup-recursion) — from `main`

Copied from `evlawler/goldtrace-examples` on 2026-11-23. That repository is unchanged and still holds the full history and Devin's original branches.
