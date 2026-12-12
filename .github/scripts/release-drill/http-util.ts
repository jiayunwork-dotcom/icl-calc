import { createHash } from 'node:crypto';
import * as http from 'node:http';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
  type Server
} from 'node:http';

export interface JsonRequest {
  req: IncomingMessage;
  body: unknown;
}

// Shared alias so the stub handlers name the exact response type sendJson
// takes, instead of indexing Parameters<> (an off-by-one there silently
// picks the numeric status argument).
export type StubResponse = ServerResponse;

export function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body);
}

// Routing is intentionally a tiny prefix table: the two stub receivers model
// just enough of Sentry's releases/envelope API and the Pages receiver to
// exercise the real publish client's gating, idempotency and immutability
// behaviour. No framework, no dependency - this has to run offline.
export function startStub(
  port: number,
  handler: (request: JsonRequest, res: ServerResponse) => Promise<void> | void
): Server {
  const server = createServer((req, res) => {
    readJson(req)
      .then((body) => handler({ req, body }, res))
      .catch((error: Error) => sendJson(res, 500, { error: error.message }));
  });
  server.on('error', (error) => {
    // eslint-disable-next-line no-console
    console.error(`stub failed to listen on 127.0.0.1:${port}:`, error.message);
  });
  server.listen(port, '127.0.0.1');
  return server;
}

export function sha256Hex(contents: string): string {
  return createHash('sha256').update(contents).digest('hex');
}

export interface HttpResult {
  status: number;
  body: any;
}

// Minimal JSON POST/PUT client over node:http. The upload/publish scripts
// speak only to local stub receivers (or, in real CI, endpoints configured
// through the same environment variables), so TLS and auth live elsewhere.
export function requestJson(
  method: 'POST' | 'PUT',
  urlString: string,
  payload: unknown
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const body = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body)
        }
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed: any = {};
          if (raw.length > 0) {
            try {
              parsed = JSON.parse(raw);
            } catch {
              parsed = { raw };
            }
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}
