/**
 * HTTP session lifecycle and request authentication of SingleSessionHTTPServer,
 * driven over a real HTTP connection with the real MCP SDK transport and the
 * real MCP server on a private copy of the shipped node database. Nothing
 * below the HTTP server is mocked, so a recording of these tests shows what the
 * server really does when a request is authenticated or refused and when a
 * session is created, reused, closed, expired, and torn down at shutdown.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SingleSessionHTTPServer } from '../../../src/http-server-single-session';

const TOKEN = 'lifecycle-test-token-with-more-than-32-characters';

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'lifecycle-test-client', version: '1.0.0' }
  }
};

const TOOLS_LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };

async function startServer(): Promise<{ server: SingleSessionHTTPServer; baseUrl: string }> {
  const server = new SingleSessionHTTPServer();
  await server.start();
  // start() returns before the socket is bound, so wait for it to listen.
  const expressServer = (server as any).expressServer;
  if (!expressServer.listening) {
    await new Promise((resolve) => expressServer.once('listening', resolve));
  }
  return { server, baseUrl: `http://127.0.0.1:${expressServer.address().port}` };
}

function post(baseUrl: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers
    },
    body: JSON.stringify(body)
  });
}

function authed(sessionId?: string): Record<string, string> {
  return {
    authorization: `Bearer ${TOKEN}`,
    ...(sessionId ? { 'mcp-session-id': sessionId } : {})
  };
}

async function createSession(baseUrl: string): Promise<string> {
  const res = await post(baseUrl, INITIALIZE, authed());
  expect(res.status).toBe(200);
  const sessionId = res.headers.get('mcp-session-id');
  expect(sessionId).toBeTruthy();
  await res.text(); // drain the initialize response stream
  return sessionId as string;
}

async function activeSessions(baseUrl: string): Promise<string[]> {
  const res = await fetch(`${baseUrl}/health`);
  expect(res.status).toBe(200);
  const health = await res.json();
  return health.sessions.sessionIds;
}

describe('HTTP session lifecycle', () => {
  let server: SingleSessionHTTPServer;
  let baseUrl: string;
  let savedEnv: NodeJS.ProcessEnv;
  // The MCP server refuses to initialize on an empty database, so work on a
  // private copy of the shipped node database, as the other integration tests do.
  const dbPath = path.join(os.tmpdir(), `n8n-mcp-lifecycle-${process.pid}.db`);

  beforeAll(async () => {
    await fs.promises.copyFile(path.join(process.cwd(), 'data', 'nodes.db'), dbPath);
    savedEnv = { ...process.env };
    process.env.AUTH_TOKEN = TOKEN;
    process.env.PORT = '0';
    process.env.HOST = '127.0.0.1';
    process.env.NODE_ENV = 'test';
    process.env.NODE_DB_PATH = dbPath;
    process.env.N8N_MCP_TELEMETRY_DISABLED = 'true';
    ({ server, baseUrl } = await startServer());
  });

  afterAll(async () => {
    await server.shutdown();
    process.env = savedEnv;
    for (const suffix of ['', '-shm', '-wal']) {
      await fs.promises.unlink(`${dbPath}${suffix}`).catch(() => {});
    }
  });

  describe('authentication', () => {
    it('refuses a request without a bearer token and one with the wrong token', async () => {
      const missing = await post(baseUrl, INITIALIZE);
      expect(missing.status).toBe(401);
      expect((await missing.json()).error.message).toBe('Unauthorized');

      const wrong = await post(baseUrl, INITIALIZE, { authorization: 'Bearer not-the-configured-token-at-all-1234567' });
      expect(wrong.status).toBe(401);
      expect((await wrong.json()).error.message).toBe('Unauthorized');

      // Neither attempt opened a session.
      expect(await activeSessions(baseUrl)).toEqual([]);
    });
  });

  describe('sessions', () => {
    it('creates a session for an initialize request and serves a follow-up request on it', async () => {
      const sessionId = await createSession(baseUrl);
      expect(await activeSessions(baseUrl)).toContain(sessionId);

      const res = await post(baseUrl, TOOLS_LIST, authed(sessionId));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('"tools"');

      // Leave the shared server clean for the next test.
      await fetch(`${baseUrl}/mcp`, { method: 'DELETE', headers: authed(sessionId) });
    });

    it('refuses a request for a session id the server does not know', async () => {
      const res = await post(baseUrl, TOOLS_LIST, authed('00000000-0000-4000-8000-000000000000'));
      expect(res.status).toBe(400);
      expect((await res.json()).error.message).toContain('Session not found or expired');
    });

    it('closes a session on DELETE and refuses later requests for it', async () => {
      const sessionId = await createSession(baseUrl);

      const del = await fetch(`${baseUrl}/mcp`, { method: 'DELETE', headers: authed(sessionId) });
      expect(del.status).toBe(204);
      expect(await activeSessions(baseUrl)).not.toContain(sessionId);

      const res = await post(baseUrl, TOOLS_LIST, authed(sessionId));
      expect(res.status).toBe(400);

      // A second DELETE for the same id is a 404, and DELETE without an id is a 400.
      const again = await fetch(`${baseUrl}/mcp`, { method: 'DELETE', headers: authed(sessionId) });
      expect(again.status).toBe(404);
      const noId = await fetch(`${baseUrl}/mcp`, { method: 'DELETE', headers: authed() });
      expect(noId.status).toBe(400);
    });

    it('expires a session whose last access is older than the session timeout', async () => {
      const sessionId = await createSession(baseUrl);

      // The cleanup timer runs every five minutes and the timeout is 30 minutes,
      // so backdate the session's last access and run one cleanup pass directly.
      (server as any).sessionMetadata[sessionId].lastAccess = new Date(Date.now() - 31 * 60 * 1000);
      await (server as any).cleanupExpiredSessions();
      await new Promise((resolve) => setImmediate(resolve));

      expect(await activeSessions(baseUrl)).not.toContain(sessionId);
      const res = await post(baseUrl, TOOLS_LIST, authed(sessionId));
      expect(res.status).toBe(400);
    });

    it('closes every open session on shutdown', async () => {
      // A server of its own, so shutting it down leaves the shared one running.
      const own = await startServer();
      const ids = [await createSession(own.baseUrl), await createSession(own.baseUrl), await createSession(own.baseUrl)];
      expect((await activeSessions(own.baseUrl)).sort()).toEqual([...ids].sort());

      await own.server.shutdown();

      expect(Object.keys((own.server as any).transports)).toEqual([]);
      await expect(fetch(`${own.baseUrl}/health`)).rejects.toThrow();
    });
  });
});
