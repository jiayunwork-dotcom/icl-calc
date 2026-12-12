import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync
} from 'node:fs';
import { join } from 'node:path';

import {
  sendJson,
  startStub,
  type JsonRequest,
  type StubResponse
} from './http-util.ts';

// Local stand-in for the Sentry ingest the real deploy workflow uploads
// diagnostic material to. It models exactly the behaviour the release drill
// has to survive:
//
//   mode=reject        every write is refused (503) - an outage.
//   mode=accept-no-ack writes are stored but the response never confirms the
//                      release is usable, so the client must treat it as not
//                      confirmed and keep Pages gated.
//   mode=ok            writes are stored and confirmed (the recovered state).
//
// Whatever the mode, accepted material is never deleted: a release that was
// once confirmed stays resolvable, so an event arriving after the site has
// moved on can still be symbolicated against its original maps.
type Mode = 'reject' | 'accept-no-ack' | 'ok';

interface StoredRelease {
  releaseId: string;
  version: string;
  shortCommit: string;
  fullSha: string;
  confirmed: boolean;
  files: Array<{ path: string; sha256: string; bytes: number }>;
  eventIds: string[];
}

const port = Number(process.env.STUB_SENTRY_PORT ?? 4091);
const mode = (process.env.STUB_SENTRY_MODE ?? 'ok') as Mode;
const dataDir = process.env.STUB_SENTRY_DIR ?? './.drill/sentry';
mkdirSync(dataDir, { recursive: true });
mkdirSync(join(dataDir, 'releases'), { recursive: true });
mkdirSync(join(dataDir, 'events'), { recursive: true });

function releasePath(releaseId: string): string {
  return join(dataDir, 'releases', `${releaseId}.json`);
}

function loadRelease(releaseId: string): StoredRelease | undefined {
  const path = releasePath(releaseId);
  if (!existsSync(path)) {
    return undefined;
  }
  return JSON.parse(readFileSync(path, 'utf8')) as StoredRelease;
}

function saveRelease(release: StoredRelease): void {
  writeFileSync(
    releasePath(release.releaseId),
    JSON.stringify(release, null, 2)
  );
}

function refusing(res: StubResponse): void {
  sendJson(res, 503, {
    error: 'sentry stub: ingest unavailable (mode=reject)'
  });
}

function handleCreateRelease(
  request: JsonRequest,
  res: StubResponse
): void {
  const body = request.body as {
    releaseId?: string;
    version?: string;
    shortCommit?: string;
    fullSha?: string;
  };
  if (mode === 'reject') {
    refusing(res);
    return;
  }
  if (!body.releaseId) {
    sendJson(res, 400, { error: 'releaseId required' });
    return;
  }
  const existing = loadRelease(body.releaseId);
  const release: StoredRelease = existing ?? {
    releaseId: body.releaseId,
    version: body.version ?? '',
    shortCommit: body.shortCommit ?? '',
    fullSha: body.fullSha ?? '',
    confirmed: false,
    files: [],
    eventIds: []
  };
  // A re-run never flips a confirmed release back to unconfirmed.
  release.confirmed = release.confirmed || mode === 'ok';
  saveRelease(release);
  sendJson(res, mode === 'ok' ? 200 : 202, {
    releaseId: release.releaseId,
    acknowledged: mode === 'ok',
    confirmed: release.confirmed
  });
}

function handleUploadFile(
  releaseId: string,
  request: JsonRequest,
  res: StubResponse
): void {
  if (mode === 'reject') {
    refusing(res);
    return;
  }
  const release = loadRelease(releaseId);
  if (!release) {
    sendJson(res, 404, { error: `unknown release ${releaseId}` });
    return;
  }
  const body = request.body as {
    path?: string;
    contents?: string;
    sha256?: string;
  };
  if (!body.path || body.contents === undefined) {
    sendJson(res, 400, { error: 'path and contents required' });
    return;
  }
  const fileDir = join(dataDir, 'releases', releaseId);
  mkdirSync(fileDir, { recursive: true });
  const safeName = body.path.replace(/[^a-zA-Z0-9._-]/g, '_');
  writeFileSync(join(fileDir, safeName), body.contents);

  const record = {
    path: body.path,
    sha256: body.sha256 ?? '',
    bytes: body.contents.length
  };
  const otherFiles = release.files.filter((file) => file.path !== body.path);
  release.files = [...otherFiles, record];
  release.confirmed = release.confirmed || mode === 'ok';
  saveRelease(release);
  sendJson(res, mode === 'ok' ? 200 : 202, {
    releaseId,
    path: body.path,
    acknowledged: mode === 'ok',
    confirmed: release.confirmed
  });
}

// Events arrive as a minimal envelope-ish document: { releaseId, eventId,
// exception: { values: [ { stacktrace: { frames: [...] } } ] } }. They are
// always accepted even in accept-no-ack mode: real outages that swallow
// acknowledgements can still deliver events later, which is precisely the
// "old event arrives after the site changed" case the drill checks.
function handleEnvelope(
  request: JsonRequest,
  res: StubResponse
): void {
  if (mode === 'reject') {
    refusing(res);
    return;
  }
  const body = request.body as { releaseId?: string; eventId?: string };
  if (!body.releaseId || !body.eventId) {
    sendJson(res, 400, { error: 'releaseId and eventId required' });
    return;
  }
  writeFileSync(
    join(dataDir, 'events', `${body.eventId}.json`),
    JSON.stringify(body, null, 2)
  );
  const release = loadRelease(body.releaseId);
  if (release && !release.eventIds.includes(body.eventId)) {
    release.eventIds.push(body.eventId);
    saveRelease(release);
  }
  sendJson(res, 200, { eventId: body.eventId, stored: true });
}

function handleStatus(
  releaseId: string,
  res: StubResponse
): void {
  const release = loadRelease(releaseId);
  if (!release) {
    sendJson(res, 404, { error: `unknown release ${releaseId}` });
    return;
  }
  sendJson(res, 200, release);
}

// The explicit "are these diagnostics actually usable?" handshake. Even in
// accept-no-ack mode the bytes are stored, so this answers honestly: the
// release exists but is not confirmed. The upload client treats any non-true
// confirmation as a failure and keeps Pages gated.
function handleVerify(
  releaseId: string,
  res: StubResponse
): void {
  if (mode === 'reject') {
    refusing(res);
    return;
  }
  const release = loadRelease(releaseId);
  if (!release) {
    sendJson(res, 404, { error: `unknown release ${releaseId}` });
    return;
  }
  const usable = release.confirmed && release.files.length > 0;
  sendJson(res, usable ? 200 : 202, {
    releaseId,
    confirmed: usable,
    fileCount: release.files.length
  });
}

const server = startStub(port, (request, res) => {
  const url = new URL(request.req.url ?? '/', 'http://127.0.0.1');
  const method = request.req.method ?? 'GET';

  // Checked before the release regex: with a `(/files|/verify)?` tail that
  // regex would otherwise match /health as a release id and 404 it.
  if (method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, {
      mode,
      releases: readdirSync(join(dataDir, 'releases')).length
    });
  } else if (method === 'POST' && url.pathname === '/releases/') {
    handleCreateRelease(request, res);
  } else if (
    method === 'POST' &&
    /\/releases\/[^/]+\/files\/?$/.test(url.pathname)
  ) {
    const releaseId = decodeURIComponent(url.pathname.split('/')[2]);
    handleUploadFile(releaseId, request, res);
  } else if (
    method === 'POST' &&
    /\/releases\/[^/]+\/verify\/?$/.test(url.pathname)
  ) {
    const releaseId = decodeURIComponent(url.pathname.split('/')[2]);
    handleVerify(releaseId, res);
  } else if (method === 'POST' && url.pathname === '/envelope/') {
    handleEnvelope(request, res);
  } else if (method === 'GET' && /\/releases\/[^/]+\/?$/.test(url.pathname)) {
    const releaseId = decodeURIComponent(url.pathname.split('/')[2]);
    handleStatus(releaseId, res);
  } else {
    sendJson(res, 404, {
      error: `no stub route for ${method} ${url.pathname}`
    });
  }
});

server.on('listening', () => {
  // eslint-disable-next-line no-console
  console.log(
    `sentry stub listening on 127.0.0.1:${port} mode=${mode} dir=${dataDir}`
  );
});
