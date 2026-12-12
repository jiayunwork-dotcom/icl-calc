import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { requestJson } from './release-drill/http-util.ts';
import { makeReleaseId } from '../../src/release/release-id.ts';
import { parseSourceMap } from '../../src/release/source-map.ts';

// Uploads the diagnostic material (the maps Vite relocated out of ./build) to
// the Sentry receiver and refuses success until the receiver CONFIRMS the
// release. Two failure shapes have to be treated identically:
//
//   - the receiver rejects the write (5xx/connection error), and
//   - it accepts the bytes but answers without confirming (the stub's
//     accept-no-ack mode models a half-finished ingest).
//
// In both cases this exits non-zero and writes no receipt. The publish client
// only publishes when a receipt for exactly this release exists, so Pages
// cannot receive a build whose diagnostics are not known to be usable.
interface UploadOptions {
  sentryBaseUrl: string;
  buildDir: string;
  mapDir: string;
  receiptPath: string;
  version: string;
  fullSha: string;
  shortCommit: string;
  maxAttempts: number;
}

interface Receipt {
  releaseId: string;
  version: string;
  fullSha: string;
  shortCommit: string;
  files: Array<{ path: string; sha256: string; bytes: number }>;
  confirmedAt: string;
}

function walkFiles(directory: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      result.push(...walkFiles(path));
    } else {
      result.push(path);
    }
  }
  return result;
}

function hash(contents: string): string {
  return createHash('sha256').update(contents).digest('hex');
}

async function post(
  url: string,
  payload: unknown
): Promise<{ status: number; body: any }> {
  try {
    return await requestJson('POST', url, payload);
  } catch (error) {
    // A dead connection is the same class of failure as an explicit reject:
    // nothing was confirmed, so the caller must keep gating Pages.
    return { status: 0, body: { error: (error as Error).message } };
  }
}

export async function uploadDiagnostics(
  options: UploadOptions
): Promise<Receipt> {
  const releaseId = makeReleaseId(options.version, options.fullSha);
  const files: Receipt['files'] = [];
  const mapPaths = walkFiles(options.mapDir).filter((path) =>
    path.endsWith('.map')
  );
  if (mapPaths.length === 0) {
    throw new Error(
      `No source maps found under ${options.mapDir}; nothing to upload`
    );
  }

  // Every map must be a real v3 map carrying sourcesContent - otherwise an
  // event could be stored but never symbolicated, which is the same as having
  // no diagnostics. Failing here is cheaper than discovering it from Sentry.
  for (const path of mapPaths) {
    const contents = readFileSync(path, 'utf8');
    parseSourceMap(contents);
  }

  let attempt = 0;
  let confirmed = false;
  let lastError = 'not attempted';

  while (attempt < options.maxAttempts && !confirmed) {
    attempt += 1;

    const create = await post(`${options.sentryBaseUrl}/releases/`, {
      releaseId,
      version: options.version,
      shortCommit: options.shortCommit,
      fullSha: options.fullSha
    });
    if (create.status !== 200 || create.body.confirmed !== true) {
      lastError = `create release unconfirmed (status ${create.status}): ${JSON.stringify(create.body)}`;
      continue;
    }

    let allFilesConfirmed = true;
    for (const path of mapPaths) {
      const contents = readFileSync(path, 'utf8');
      const siteRelative = relative(options.mapDir, path);
      const upload = await post(
        `${options.sentryBaseUrl}/releases/${encodeURIComponent(releaseId)}/files/`,
        {
          path: siteRelative,
          contents,
          sha256: hash(contents)
        }
      );
      if (upload.status !== 200 || upload.body.confirmed !== true) {
        allFilesConfirmed = false;
        lastError = `file ${siteRelative} unconfirmed (status ${upload.status}): ${JSON.stringify(upload.body)}`;
        break;
      }
      files.push({
        path: siteRelative,
        sha256: hash(contents),
        bytes: contents.length
      });
    }

    if (allFilesConfirmed) {
      const verify = await post(
        `${options.sentryBaseUrl}/releases/${encodeURIComponent(releaseId)}/verify/`,
        {
          releaseId
        }
      );
      confirmed = verify.status === 200 && verify.body.confirmed === true;
      if (!confirmed) {
        lastError = `verify unconfirmed (status ${verify.status}): ${JSON.stringify(verify.body)}`;
      }
    }
  }

  if (!confirmed) {
    throw new Error(
      `Sentry diagnostics for ${releaseId} were NOT confirmed after ${attempt} attempt(s): ${lastError}. ` +
        'Pages stays gated; re-run the deploy when the receiver recovers.'
    );
  }

  const receipt: Receipt = {
    releaseId,
    version: options.version,
    fullSha: options.fullSha,
    shortCommit: options.shortCommit,
    files,
    confirmedAt: new Date().toISOString()
  };
  writeFileSync(options.receiptPath, JSON.stringify(receipt, null, 2));
  return receipt;
}

function parseArgs(argv: string[]): UploadOptions {
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    args.set(argv[index], argv[index + 1]);
  }
  const requireArg = (name: string): string => {
    const value = args.get(name);
    if (!value) {
      throw new Error(`missing argument ${name}`);
    }
    return value;
  };
  return {
    sentryBaseUrl: requireArg('--sentry-url'),
    buildDir: requireArg('--build-dir'),
    mapDir: requireArg('--map-dir'),
    receiptPath: requireArg('--receipt'),
    version: requireArg('--version'),
    fullSha: requireArg('--full-sha'),
    shortCommit: requireArg('--short-commit'),
    maxAttempts: Number(args.get('--attempts') ?? '3')
  };
}

// Only runs when executed directly, so the regression suite can import
// uploadDiagnostics without triggering CLI parsing.
if (import.meta.url === `file://${process.argv[1]}`) {
  uploadDiagnostics(parseArgs(process.argv.slice(2)))
    .then((receipt) => {
      // eslint-disable-next-line no-console
      console.log(
        `diagnostics confirmed for ${receipt.releaseId} (${receipt.files.length} map file(s))`
      );
    })
    .catch((error: Error) => {
      // eslint-disable-next-line no-console
      console.error(error.message);
      process.exitCode = 1;
    });
}
