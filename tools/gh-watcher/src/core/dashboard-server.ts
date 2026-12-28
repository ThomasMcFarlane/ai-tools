import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { DashboardStream } from './dashboard.js';
import type { DashboardMessage } from './types.js';

export const DEFAULT_DASHBOARD_HOST = '127.0.0.1';
export const DEFAULT_DASHBOARD_PORT = 7788;
export const DEFAULT_DASHBOARD_TOKEN_ENV = 'GH_WATCHER_DASHBOARD_TOKEN';
export const DEFAULT_MAX_SSE_CLIENTS = 32;
export const DEFAULT_KEEPALIVE_MS = 15_000;
export const DEFAULT_MAX_CLIENT_BUFFER_BYTES = 256 * 1024;

export interface DashboardServerOptions {
  host?: string;
  port?: number;
  authToken?: string;
  corsOrigin?: string;
  maxClients?: number;
  keepaliveMs?: number;
  maxClientBufferBytes?: number;
}

export interface RunningDashboardServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    normalized === 'localhost'
  );
}

export function isAllowedLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined) {
    return false;
  }
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.length === 0) {
    return false;
  }
  let hostname: string;
  let portPart: string | undefined;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) {
      return false;
    }
    hostname = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) {
        return false;
      }
      portPart = rest.slice(1);
    }
  } else {
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx !== -1) {
      if (trimmed.indexOf(':', colonIdx + 1) !== -1) {
        return false;
      }
      hostname = trimmed.slice(0, colonIdx);
      portPart = trimmed.slice(colonIdx + 1);
    } else {
      hostname = trimmed;
    }
  }
  if (portPart !== undefined) {
    if (!/^\d{1,5}$/.test(portPart)) {
      return false;
    }
    const portNum = Number.parseInt(portPart, 10);
    if (portNum < 0 || portNum > 65535) {
      return false;
    }
  }
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function verifyBearerToken(header: string | undefined, expectedToken: string): boolean {
  if (header === undefined || !header.startsWith('Bearer ')) {
    return false;
  }
  const supplied = header.slice('Bearer '.length);
  if (supplied.length === 0) {
    return false;
  }
  return timingSafeEqual(sha256(supplied), sha256(expectedToken));
}

export function formatSseEvent(message: DashboardMessage): string {
  const id = `${message.generation}:${message.sequence}`;
  return `event: ${message.type}\nid: ${id}\ndata: ${JSON.stringify(message)}\n\n`;
}

export async function startDashboardServer(
  stream: DashboardStream,
  options: DashboardServerOptions = {},
): Promise<RunningDashboardServer> {
  const host = options.host ?? DEFAULT_DASHBOARD_HOST;
  const port = options.port ?? DEFAULT_DASHBOARD_PORT;
  const authToken =
    options.authToken !== undefined && options.authToken.length > 0 ? options.authToken : undefined;
  const corsOrigin =
    options.corsOrigin !== undefined && options.corsOrigin.length > 0
      ? options.corsOrigin
      : undefined;
  const maxClients = options.maxClients ?? DEFAULT_MAX_SSE_CLIENTS;
  const keepaliveMs = options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
  const maxClientBufferBytes = options.maxClientBufferBytes ?? DEFAULT_MAX_CLIENT_BUFFER_BYTES;

  if (!isLoopbackHost(host) && authToken === undefined) {
    throw new Error(
      `Refusing to bind dashboard SSE server to non-loopback host "${host}" without an auth token`,
    );
  }
  if (corsOrigin === '*' && authToken !== undefined) {
    throw new Error('Refusing wildcard CORS origin "*" when Bearer authentication is enabled');
  }

  await stream.start();

  const clients = new Set<ServerResponse>();
  const evictClient = (res: ServerResponse): void => {
    clients.delete(res);
    try {
      res.destroy();
    } catch {
      // Ignore destroy errors.
    }
  };
  const writeToClient = (res: ServerResponse, chunk: string): void => {
    if (
      res.destroyed ||
      res.writableEnded ||
      res.writableLength + Buffer.byteLength(chunk, 'utf8') > maxClientBufferBytes
    ) {
      evictClient(res);
      return;
    }
    try {
      const ok = res.write(chunk);
      if (!ok && res.writableLength > maxClientBufferBytes) {
        evictClient(res);
      }
    } catch {
      evictClient(res);
    }
  };

  const unsubscribe = stream.subscribe((message) => {
    const frame = formatSseEvent(message);
    for (const res of clients) {
      writeToClient(res, frame);
    }
  });

  const keepaliveTimer =
    keepaliveMs > 0
      ? setInterval(() => {
          for (const res of clients) {
            writeToClient(res, ': keepalive\n\n');
          }
        }, keepaliveMs)
      : undefined;
  keepaliveTimer?.unref?.();

  const applyCommonHeaders = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    if (corsOrigin !== undefined) {
      res.setHeader('Vary', 'Origin');
      if (req.headers.origin === corsOrigin) {
        res.setHeader('Access-Control-Allow-Origin', corsOrigin);
        if (authToken !== undefined) {
          res.setHeader('Access-Control-Allow-Headers', 'Authorization, Last-Event-ID');
        } else {
          res.setHeader('Access-Control-Allow-Headers', 'Last-Event-ID');
        }
      }
    }
  };

  const server = createServer((req, res) => {
    applyCommonHeaders(req, res);

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad_request' }));
      return;
    }

    if (authToken === undefined && !isAllowedLoopbackHostHeader(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden' }));
      return;
    }

    const pathname = url.pathname;

    if (req.method === 'OPTIONS' && corsOrigin !== undefined && req.headers.origin === corsOrigin) {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === '/healthz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'method_not_allowed' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true }));
      return;
    }

    if (pathname !== '/events' && pathname !== '/api/dashboard/events') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }

    if (req.method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'method_not_allowed' }));
      return;
    }

    if (authToken !== undefined && !verifyBearerToken(req.headers.authorization, authToken)) {
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer',
      });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (clients.size >= maxClients) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'too_many_clients' }));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
    });
    res.flushHeaders?.();

    // Always send a full snapshot on initial connect and on any reconnect (including Last-Event-ID).
    const snapshot = stream.snapshot();
    clients.add(res);
    const cleanup = (): void => {
      clients.delete(res);
    };
    const onError = (): void => {
      evictClient(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', onError);
    writeToClient(res, formatSseEvent(snapshot));
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  } catch (error) {
    unsubscribe();
    if (keepaliveTimer !== undefined) {
      clearInterval(keepaliveTimer);
    }
    await stream.stop().catch(() => {});
    throw error;
  }

  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const serverUrl = `http://${formattedHost}:${actualPort}`;

  const close = async (): Promise<void> => {
    unsubscribe();
    if (keepaliveTimer !== undefined) {
      clearInterval(keepaliveTimer);
    }
    for (const res of clients) {
      try {
        res.destroy();
      } catch {
        // Ignore close errors.
      }
    }
    clients.clear();
    await new Promise<void>((resolve) => {
      server.closeIdleConnections?.();
      const forceTimer = setTimeout(() => {
        server.closeAllConnections?.();
      }, 250);
      forceTimer.unref?.();
      server.close(() => {
        clearTimeout(forceTimer);
        resolve();
      });
    });
    await stream.stop();
  };

  return {
    server,
    host,
    port: actualPort,
    url: serverUrl,
    close,
  };
}
