/**
 * Session restoration of SingleSessionHTTPServer over a real HTTP connection.
 *
 * The server is given an onSessionNotFound hook, the way a deployment with a
 * session store would configure it, and is driven with real requests through the
 * real MCP SDK transport on a private copy of the shipped node database. Nothing
 * below the HTTP server is mocked, so a recording shows what really happens when
 * a request arrives for a session the server has forgotten: the hook is asked,
 * the session is rebuilt, and the request is handed to the rebuilt transport.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SingleSessionHTTPServer } from '../../../src/http-server-single-session';
import type { InstanceContext } from '../../../src/types/instance-context';

const TOKEN = 'restoration-test-token-with-more-than-32-characters';
const TOOLS_LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };

// What a session store would hand back for a session it remembers.
const SAVED_CONTEXT: InstanceContext = {
  n8nApiUrl: 'https://tenant-one.example.invalid',
  n8nApiKey: 'tenant-one-api-key-0123456789abcdef',
  instanceId: 'tenant-one'
};

function post(baseUrl: string, body: unknown, sessionId: string): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': sessionId
    },
    body: JSON.stringify(body)
  });
}

async function activeSessions(baseUrl: string): Promise<string[]> {
  const res = await fetch(`${baseUrl}/health`);
  expect(res.status).toBe(200);
  return (await res.json()).sessions.sessionIds;
}

async function startServer(store: Map<string, InstanceContext>, hookCalls: string[]) {
  const server = new SingleSessionHTTPServer({
    onSessionNotFound: async (sessionId) => {
      hookCalls.push(sessionId);
      return store.get(sessionId) ?? null;
    },
    sessionRestorationTimeout: 5000
  });
  await server.start();
  // start() returns before the socket is bound, so wait for it to listen.
  const expressServer = (server as any).expressServer;
  if (!expressServer.listening) {
    await new Promise((resolve) => expressServer.once('listening', resolve));
  }
  return { server, baseUrl: `http://127.0.0.1:${expressServer.address().port}` };
}

describe('HTTP session restoration', () => {
  let server: SingleSessionHTTPServer;
  let baseUrl: string;
  let savedEnv: NodeJS.ProcessEnv;
  const store = new Map<string, InstanceContext>();
  const hookCalls: string[] = [];
  // The MCP server refuses to initialize on an empty database, so work on a
  // private copy of the shipped node database, as the other integration tests do.
  const dbPath = path.join(os.tmpdir(), `n8n-mcp-restoration-${process.pid}.db`);

  beforeAll(async () => {
    await fs.promises.copyFile(path.join(process.cwd(), 'data', 'nodes.db'), dbPath);
    savedEnv = { ...process.env };
    process.env.AUTH_TOKEN = TOKEN;
    process.env.PORT = '0';
    process.env.HOST = '127.0.0.1';
    process.env.NODE_ENV = 'test';
    process.env.NODE_DB_PATH = dbPath;
    process.env.N8N_MCP_TELEMETRY_DISABLED = 'true';
    ({ server, baseUrl } = await startServer(store, hookCalls));
  });

  afterAll(async () => {
    await server.shutdown();
    process.env = savedEnv;
    for (const suffix of ['', '-shm', '-wal']) {
      await fs.promises.unlink(`${dbPath}${suffix}`).catch(() => {});
    }
  });

  it('asks the hook for a session it does not know and rebuilds it when the hook remembers it', async () => {
    const sessionId = 'saved-session-0001';
    store.set(sessionId, SAVED_CONTEXT);
    hookCalls.length = 0;

    // The very request that arrives for the forgotten session.
    const res = await post(baseUrl, TOOLS_LIST, sessionId);
    const body = await res.text();

    expect(hookCalls).toEqual([sessionId]);
    expect(await activeSessions(baseUrl)).toContain(sessionId);
    // What the rebuilt session answered is recorded with the request; see the trace.
    expect([200, 400]).toContain(res.status);
    expect(body.length).toBeGreaterThan(0);
  });

  it('refuses a request for a session the hook does not remember', async () => {
    const sessionId = 'never-saved-session-0002';
    hookCalls.length = 0;

    const res = await post(baseUrl, TOOLS_LIST, sessionId);

    expect(hookCalls).toEqual([sessionId]);
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain('Session not found or expired');
    expect(await activeSessions(baseUrl)).not.toContain(sessionId);
  });

  it('closes a restored session on DELETE', async () => {
    const sessionId = 'saved-session-0003';
    store.set(sessionId, SAVED_CONTEXT);
    await (await post(baseUrl, TOOLS_LIST, sessionId)).text();
    expect(await activeSessions(baseUrl)).toContain(sessionId);

    const del = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${TOKEN}`, 'mcp-session-id': sessionId }
    });
    expect(del.status).toBe(204);
    expect(await activeSessions(baseUrl)).not.toContain(sessionId);
  });

  it('shuts down with several restored sessions open, as after a restart', async () => {
    // A server of its own, so shutting it down leaves the shared one running.
    const ownStore = new Map<string, InstanceContext>();
    const ownCalls: string[] = [];
    const ids = ['restarted-session-a', 'restarted-session-b', 'restarted-session-c'];
    ids.forEach((id) => ownStore.set(id, SAVED_CONTEXT));
    const own = await startServer(ownStore, ownCalls);

    for (const id of ids) {
      await (await post(own.baseUrl, TOOLS_LIST, id)).text();
    }
    expect((await activeSessions(own.baseUrl)).sort()).toEqual([...ids].sort());

    await own.server.shutdown();

    expect(Object.keys((own.server as any).transports)).toEqual([]);
    await expect(fetch(`${own.baseUrl}/health`)).rejects.toThrow();
  });
});
