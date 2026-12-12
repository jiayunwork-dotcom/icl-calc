import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  sendJson,
  sha256Hex,
  startStub,
  type JsonRequest,
  type StubResponse
} from './http-util.ts';
import { assertImmutable } from '../../../src/release/site-immutability.ts';

// Local stand-in for the gh-pages receiver. The property it exists to prove
// is byte immutability: once a release has been published, every path it
// served stays present and identical forever. New releases take over the
// "current" pointer (the old site is replaced), but the old release's files
// remain stored, so a late Sentry event still has both the old bundle bytes
// and the old maps to resolve against.
const port = Number(process.env.STUB_PAGES_PORT ?? 4092);
const dataDir = process.env.STUB_PAGES_DIR ?? './.drill/pages';
mkdirSync(dataDir, { recursive: true });
mkdirSync(join(dataDir, 'releases'), { recursive: true });

interface PublishedManifest {
  releaseId: string;
  version: string;
  shortCommit: string;
  publishedAt: string;
  files: Record<string, string>;
}

function manifestPath(releaseId: string): string {
  return join(dataDir, 'releases', `${releaseId}.json`);
}

function loadManifest(releaseId: string): PublishedManifest | undefined {
  const path = manifestPath(releaseId);
  if (!existsSync(path)) {
    return undefined;
  }
  return JSON.parse(readFileSync(path, 'utf8')) as PublishedManifest;
}

function handlePublish(
  request: JsonRequest,
  res: StubResponse
): void {
  const body = request.body as {
    releaseId?: string;
    version?: string;
    shortCommit?: string;
    files?: Record<string, string>;
  };
  if (!body.releaseId || !body.files) {
    sendJson(res, 400, { error: 'releaseId and files required' });
    return;
  }

  const candidateHashes: Record<string, string> = {};
  for (const [path, contents] of Object.entries(body.files)) {
    candidateHashes[path] = sha256Hex(contents);
  }

  const existing = loadManifest(body.releaseId);
  if (existing) {
    // Same-release re-runs are the dangerous case. The client must not be
    // able to overwrite or delete what is already served; the shared
    // immutability module throws with the exact offending paths.
    assertImmutable(candidateHashes, existing.files);
  }

  const manifest: PublishedManifest = {
    releaseId: body.releaseId,
    version: body.version ?? '',
    shortCommit: body.shortCommit ?? '',
    publishedAt: new Date().toISOString(),
    // Union, not replacement: an additive re-run can fill missing paths but
    // nothing already stored changes.
    files: existing
      ? { ...existing.files, ...candidateHashes }
      : candidateHashes
  };
  writeFileSync(
    manifestPath(body.releaseId),
    JSON.stringify(manifest, null, 2)
  );

  // Moving the current pointer is how the new release replaces the old site.
  // The old release's manifest is deliberately left in place.
  writeFileSync(
    join(dataDir, 'current.json'),
    JSON.stringify(
      { releaseId: body.releaseId, switchedAt: new Date().toISOString() },
      null,
      2
    )
  );

  sendJson(res, 200, {
    releaseId: body.releaseId,
    published: true,
    rerun: existing !== undefined,
    paths: Object.keys(manifest.files).length
  });
}

function handleCurrent(res: StubResponse): void {
  const currentPath = join(dataDir, 'current.json');
  if (!existsSync(currentPath)) {
    sendJson(res, 404, { error: 'nothing published yet' });
    return;
  }
  sendJson(res, 200, JSON.parse(readFileSync(currentPath, 'utf8')));
}

function handleRelease(
  releaseId: string,
  res: StubResponse
): void {
  const manifest = loadManifest(releaseId);
  if (!manifest) {
    sendJson(res, 404, { error: `unknown release ${releaseId}` });
    return;
  }
  sendJson(res, 200, manifest);
}

const server = startStub(port, (request, res) => {
  const url = new URL(request.req.url ?? '/', 'http://127.0.0.1');
  const method = request.req.method ?? 'GET';
  const releaseMatch = url.pathname.match(/\/releases\/([^/]+)\/?$/);

  if (method === 'POST' && url.pathname === '/publish/') {
    handlePublish(request, res);
  } else if (method === 'GET' && url.pathname === '/current/') {
    handleCurrent(res);
  } else if (method === 'GET' && releaseMatch) {
    handleRelease(decodeURIComponent(releaseMatch[1]), res);
  } else if (method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, { ok: true });
  } else {
    sendJson(res, 404, {
      error: `no stub route for ${method} ${url.pathname}`
    });
  }
});

server.on('listening', () => {
  // eslint-disable-next-line no-console
  console.log(`pages stub listening on 127.0.0.1:${port} dir=${dataDir}`);
});
