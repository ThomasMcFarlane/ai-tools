import { request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { run as runCli } from '../src/cli/index.js';
import { DashboardStream } from '../src/core/dashboard.js';
import {
  isAllowedLoopbackHostHeader,
  isLoopbackHost,
  startDashboardServer,
  type RunningDashboardServer,
} from '../src/core/dashboard-server.js';
import type { GhWatcherState } from '../src/core/types.js';

const NOW_MS = Date.parse('2026-12-28T10:00:00.000Z');

async function readFirstSseEvent(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; contentType: string | undefined; body: string }> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
        if (body.includes('\n\n')) {
          req.destroy();
          resolve({
            status: res.statusCode ?? 0,
            contentType: res.headers['content-type'],
            body,
          });
        }
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          contentType: res.headers['content-type'],
          body,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function fetchText(
  url: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('dashboard SSE server', () => {
  const servers: RunningDashboardServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('refuses non-loopback binding without an auth token', async () => {
    const stream = new DashboardStream({
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => ({ watchers: [], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
    });
    await expect(startDashboardServer(stream, { host: '0.0.0.0', port: 0 })).rejects.toThrow(
      /non-loopback/,
    );
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
  });

  it('refuses wildcard CORS when auth is enabled', async () => {
    const stream = new DashboardStream({
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => ({ watchers: [], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
    });
    await expect(
      startDashboardServer(stream, {
        host: '127.0.0.1',
        port: 0,
        authToken: 'secret-token',
        corsOrigin: '*',
      }),
    ).rejects.toThrow(/wildcard CORS/);
  });

  it('serves /healthz, enforces Bearer auth, and emits snapshot SSE events on connect and Last-Event-ID reconnect', async () => {
    const state: GhWatcherState = {
      watchers: [
        {
          name: 'ci-pr-17',
          repo: 'octo-org/hello-world',
          target: { kind: 'pr', number: 17 },
          triggers: { failure: true, success: true },
          hook: { kind: 'exec', command: 'echo never-expose-this' },
          intervalSeconds: 30,
          createdAt: '2026-12-28T09:00:00.000Z',
        },
      ],
      lastFired: {},
    };
    const stream = new DashboardStream({
      generation: 'sse-gen-1',
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => state,
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
    });

    const running = await startDashboardServer(stream, {
      host: '127.0.0.1',
      port: 0,
      authToken: 'test-token-value',
      keepaliveMs: 0,
    });
    servers.push(running);

    const health = await fetchText(`${running.url}/healthz`);
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ ok: true });
    expect(health.headers['x-content-type-options']).toBe('nosniff');

    const unauth = await fetchText(`${running.url}/events`);
    expect(unauth.status).toBe(401);

    const wrongToken = await fetchText(`${running.url}/events`, {
      Authorization: 'Bearer wrong-token',
    });
    expect(wrongToken.status).toBe(401);

    const first = await readFirstSseEvent(`${running.url}/events`, {
      Authorization: 'Bearer test-token-value',
    });
    expect(first.status).toBe(200);
    expect(first.contentType).toContain('text/event-stream');
    expect(first.body).toContain('event: snapshot\n');
    expect(first.body).toContain('id: sse-gen-1:1\n');
    expect(first.body).not.toContain('never-expose-this');
    expect(first.body).not.toContain('test-token-value');

    const reconnect = await readFirstSseEvent(`${running.url}/api/dashboard/events`, {
      Authorization: 'Bearer test-token-value',
      'Last-Event-ID': 'sse-gen-1:1',
    });
    expect(reconnect.status).toBe(200);
    expect(reconnect.body).toContain('event: snapshot\n');
    expect(reconnect.body).toContain('id: sse-gen-1:1\n');

    const missing = await fetchText(`${running.url}/nope`);
    expect(missing.status).toBe(404);
  });

  it('returns 400 for malformed URL GET // without token and stays alive', async () => {
    const stream = new DashboardStream({
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => ({ watchers: [], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
    });
    const running = await startDashboardServer(stream, {
      host: '127.0.0.1',
      port: 0,
      keepaliveMs: 0,
    });
    servers.push(running);

    const rawResponse = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: running.port }, () => {
        socket.write(
          `GET // HTTP/1.1\r\nHost: 127.0.0.1:${running.port}\r\nConnection: close\r\n\r\n`,
        );
      });
      let data = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        data += chunk;
      });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
    expect(rawResponse).toContain('HTTP/1.1 400');
    expect(rawResponse).toContain('{"error":"bad_request"}');

    const health = await fetchText(`${running.url}/healthz`);
    expect(health.status).toBe(200);
  });

  it('rejects DNS rebinding Host headers on loopback without token and allows valid loopback hosts', async () => {
    expect(isAllowedLoopbackHostHeader('127.0.0.1:7788')).toBe(true);
    expect(isAllowedLoopbackHostHeader('localhost')).toBe(true);
    expect(isAllowedLoopbackHostHeader('[::1]:7788')).toBe(true);
    expect(isAllowedLoopbackHostHeader('evil.example.com')).toBe(false);
    expect(isAllowedLoopbackHostHeader(undefined)).toBe(false);

    const stream = new DashboardStream({
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => ({ watchers: [], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
    });
    const running = await startDashboardServer(stream, {
      host: '127.0.0.1',
      port: 0,
      keepaliveMs: 0,
    });
    servers.push(running);

    const bad = await fetchText(`${running.url}/healthz`, { Host: 'evil.example.com' });
    expect(bad.status).toBe(403);
    expect(JSON.parse(bad.body)).toEqual({ error: 'forbidden' });

    const ok = await fetchText(`${running.url}/healthz`, { Host: `127.0.0.1:${running.port}` });
    expect(ok.status).toBe(200);
  });

  it('emits Vary: Origin even when request Origin does not match corsOrigin', async () => {
    const stream = new DashboardStream({
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => ({ watchers: [], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
    });
    const running = await startDashboardServer(stream, {
      host: '127.0.0.1',
      port: 0,
      corsOrigin: 'https://allowed.example.com',
      keepaliveMs: 0,
    });
    servers.push(running);

    const res = await fetchText(`${running.url}/healthz`, {
      Origin: 'https://other.example.com',
    });
    expect(res.status).toBe(200);
    expect(res.headers['vary']).toBe('Origin');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('delivers a >300 KiB initial snapshot to a healthy client without disconnecting', async () => {
    const bigWatchers = Array.from({ length: 1200 }, (_, i) => ({
      name: `watcher-${String(i).padStart(4, '0')}-with-a-reasonably-long-name-for-size`,
      repo: 'octo-org/hello-world',
      target: { kind: 'pr' as const, number: i + 1 },
      triggers: { failure: true, success: true },
      hook: { kind: 'exec' as const, command: 'echo hidden' },
      intervalSeconds: 30,
      createdAt: '2026-12-28T09:00:00.000Z',
    }));
    const stream = new DashboardStream({
      generation: 'gen-big',
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => ({ watchers: bigWatchers, lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
    });
    const running = await startDashboardServer(stream, {
      host: '127.0.0.1',
      port: 0,
      keepaliveMs: 0,
      maxClientBufferBytes: 256 * 1024,
    });
    servers.push(running);

    const frame = await readFirstSseEvent(`${running.url}/events`);
    expect(frame.status).toBe(200);
    expect(Buffer.byteLength(frame.body, 'utf8')).toBeGreaterThan(300 * 1024);
    expect(frame.body).toContain('event: snapshot\n');
    expect(frame.body).toContain('id: gen-big:1\n');
    const dataLine = frame.body.split('\n').find((line) => line.startsWith('data: '));
    expect(dataLine).toBeDefined();
    const parsed = JSON.parse(dataLine!.slice('data: '.length)) as { rows: unknown[] };
    expect(parsed.rows).toHaveLength(1200);
  });

  it('disconnects a stalled SSE client whose buffer exceeds maxClientBufferBytes', async () => {
    let watcherCount = 0;
    const stream = new DashboardStream({
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => ({
        watchers: Array.from({ length: watcherCount }, (_, i) => ({
          name: `w-${i}`,
          repo: 'octo-org/hello-world',
          target: { kind: 'pr' as const, number: i + 1 },
          triggers: { failure: true, success: true },
          hook: { kind: 'exec' as const, command: 'echo ok' },
          intervalSeconds: 30,
          createdAt: '2026-12-28T09:00:00.000Z',
        })),
        lastFired: {},
      }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
    });
    const running = await startDashboardServer(stream, {
      host: '127.0.0.1',
      port: 0,
      keepaliveMs: 0,
      maxClientBufferBytes: 1024,
    });
    servers.push(running);

    let backlog = 0;
    running.server.on('request', (_req, res) => {
      Object.defineProperty(res, 'writableLength', {
        get: () => backlog,
        configurable: true,
      });
    });

    const closed = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port: running.port }, () => {
        socket.write(`GET /events HTTP/1.1\r\nHost: 127.0.0.1:${running.port}\r\n\r\n`);
      });
      socket.resume();
      const timeout = setTimeout(() => {
        socket.destroy();
        resolve(false);
      }, 1500);
      socket.once('close', () => {
        clearTimeout(timeout);
        resolve(true);
      });
      socket.once('error', () => {
        clearTimeout(timeout);
        resolve(true);
      });
      setTimeout(() => {
        backlog = 2048;
        watcherCount = 1;
        void stream.syncNow();
      }, 30);
    });
    expect(closed).toBe(true);
  });

  it('does not hang close() when a client leaves request headers unfinished', async () => {
    const stream = new DashboardStream({
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => ({ watchers: [], lastFired: {} }),
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
    });
    const running = await startDashboardServer(stream, {
      host: '127.0.0.1',
      port: 0,
      keepaliveMs: 0,
    });

    const socket = createConnection({ host: '127.0.0.1', port: running.port }, () => {
      socket.write('GET /events HTTP/1.1\r\nHost: 127.0.0.1\r\n');
    });
    socket.on('error', () => {});
    await new Promise((resolve) => setTimeout(resolve, 30));

    const start = Date.now();
    await running.close();
    socket.destroy();
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('stops DashboardStream cleanly if server bind fails with EADDRINUSE', async () => {
    const makeStream = () =>
      new DashboardStream({
        now: () => NOW_MS,
        reconcileIntervalMs: 0,
        loadState: async () => ({ watchers: [], lastFired: {} }),
        readWaits: async () => [],
        watchDir: () => ({ close: () => {} }),
      });

    const first = await startDashboardServer(makeStream(), {
      host: '127.0.0.1',
      port: 0,
      keepaliveMs: 0,
    });
    servers.push(first);

    const secondStream = makeStream();
    const stopSpy = vi.spyOn(secondStream, 'stop');
    await expect(
      startDashboardServer(secondStream, {
        host: '127.0.0.1',
        port: first.port,
        keepaliveMs: 0,
      }),
    ).rejects.toThrow();
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it('does not cause a sequence gap for the first SSE client when a second client connects', async () => {
    let state: GhWatcherState = { watchers: [], lastFired: {} };
    const stream = new DashboardStream({
      generation: 'gen-no-gap',
      now: () => NOW_MS,
      reconcileIntervalMs: 0,
      loadState: async () => state,
      readWaits: async () => [],
      watchDir: () => ({ close: () => {} }),
    });
    const running = await startDashboardServer(stream, {
      host: '127.0.0.1',
      port: 0,
      keepaliveMs: 0,
    });
    servers.push(running);

    const received: string[] = [];
    const req1 = httpRequest(`${running.url}/events`, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        received.push(chunk);
      });
    });
    req1.end();
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Second client connects and receives a snapshot at sequence 1 without incrementing sequence.
    const second = await readFirstSseEvent(`${running.url}/events`);
    expect(second.body).toContain('id: gen-no-gap:1\n');

    state = {
      watchers: [
        {
          name: 'w1',
          repo: 'octo-org/hello-world',
          target: { kind: 'pr', number: 42 },
          triggers: { failure: true, success: true },
          hook: { kind: 'exec', command: 'echo ok' },
          intervalSeconds: 30,
          createdAt: '2026-12-28T09:00:00.000Z',
        },
      ],
      lastFired: {},
    };
    await stream.syncNow();
    await new Promise((resolve) => setTimeout(resolve, 40));
    req1.destroy();

    const joined = received.join('');
    expect(joined).toContain('id: gen-no-gap:1\n');
    expect(joined).toContain('id: gen-no-gap:2\n');
  });

  it('fails with exit code 2 when explicit --token-env variable is unset', async () => {
    const prevExitCode = process.exitCode;
    const varName = 'GH_WATCHER_TEST_UNSET_TOKEN_XYZ';
    delete process.env[varName];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      process.exitCode = undefined;
      await runCli(['node', 'gh-watcher', 'dashboard', 'serve', '--token-env', varName]);
      expect(process.exitCode).toBe(2);
    } finally {
      stderrSpy.mockRestore();
      process.exitCode = prevExitCode;
    }
  });
});
