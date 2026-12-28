import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { DashboardStream } from '../src/core/dashboard.js';
import {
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
    expect(first.body).toContain('id: sse-gen-1:2\n');
    expect(first.body).not.toContain('never-expose-this');
    expect(first.body).not.toContain('test-token-value');

    const reconnect = await readFirstSseEvent(`${running.url}/api/dashboard/events`, {
      Authorization: 'Bearer test-token-value',
      'Last-Event-ID': 'sse-gen-1:2',
    });
    expect(reconnect.status).toBe(200);
    expect(reconnect.body).toContain('event: snapshot\n');
    expect(reconnect.body).toContain('id: sse-gen-1:3\n');

    const missing = await fetchText(`${running.url}/nope`);
    expect(missing.status).toBe(404);
  });
});
