import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { requestJson } from './release-drill/http-util.ts';
import { makeReleaseId } from '../../src/release/release-id.ts';
import { assertPublishable } from '../../src/release/publish-policy.ts';

// Publishes ./build to the Pages receiver. Three gates, in order:
//
//   1. A Sentry receipt for exactly this release must exist. No receipt, or a
//      receipt stamped from a different version/sha, means the diagnostics
//      are not confirmed usable and the site does not move. This is what
//      keeps the "receiver rejected / never acknowledged" failure modes from
//      ever reaching Pages.
//   2. The publish policy (src/release/publish-policy.ts) re-scans the actual
//      payload: no .map files and no sourceMappingURL directive in any public
//      text. The Vite plugin is the build-time guard; this is the deploy-time
//      guard, so a hand-assembled or stale build/ cannot be published either.
//   3. The receiver enforces byte immutability for same-release re-runs.
//
// Text files are inlined as UTF-8; binary assets are base64 with an encoding
// marker so the stub stores bytes without depending on any archive tool.
interface PublishOptions {
  pagesBaseUrl: string;
  buildDir: string;
  receiptPath: string;
  version: string;
  fullSha: string;
  shortCommit: string;
  // Dry run performs every local gate (receipt match + map-free policy) but
  // makes no network request. CI uses it as the final in-job verification
  // before the gh-pages action ships the directory; the offline drill omits
  // it to exercise the receiver's immutability enforcement end to end.
  dryRun: boolean;
}

interface Receipt {
  releaseId: string;
  version: string;
  fullSha: string;
  shortCommit: string;
}

const TEXT_EXTENSIONS = new Set([
  '.html',
  '.js',
  '.css',
  '.json',
  '.xml',
  '.txt',
  '.svg'
]);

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

// Loads and validates the Sentry receipt against this exact build, walks the
// build directory, and runs the map-free policy over it. Shared by the dry-run
// verification and the real publish so both enforce identical local gates.
function prepareVerifiedPayload(options: PublishOptions): {
  releaseId: string;
  payload: Record<string, string>;
} {
  const expectedReleaseId = makeReleaseId(options.version, options.fullSha);

  const receipt = JSON.parse(
    readFileSync(options.receiptPath, 'utf8')
  ) as Receipt;
  if (
    receipt.releaseId !== expectedReleaseId ||
    receipt.version !== options.version ||
    receipt.fullSha !== options.fullSha
  ) {
    throw new Error(
      `Sentry receipt ${receipt.releaseId} does not match this build ${expectedReleaseId}; ` +
        'refusing to publish unconfirmed diagnostics'
    );
  }

  const payload: Record<string, string> = {};
  const policyInput: Record<string, string | null> = {};
  for (const absolute of walkFiles(options.buildDir)) {
    const siteRelative = relative(options.buildDir, absolute);
    const isText = TEXT_EXTENSIONS.has(
      siteRelative.slice(siteRelative.lastIndexOf('.'))
    );
    if (isText) {
      const contents = readFileSync(absolute, 'utf8');
      payload[siteRelative] = contents;
      policyInput[siteRelative] = contents;
    } else {
      payload[siteRelative] = readFileSync(absolute).toString('base64');
      policyInput[siteRelative] = null;
    }
  }

  // Fails loudly with every offending path before any network request.
  assertPublishable(policyInput);
  return { releaseId: expectedReleaseId, payload };
}

export async function publishSite(options: PublishOptions): Promise<void> {
  const { releaseId, payload } = prepareVerifiedPayload(options);

  if (options.dryRun) {
    // eslint-disable-next-line no-console
    console.log(
      `dry run: receipt matches ${releaseId} and ${Object.keys(payload).length} ` +
        'files pass the map-free publish policy; nothing was sent'
    );
    return;
  }

  const result = await requestJson('POST', `${options.pagesBaseUrl}/publish/`, {
    releaseId,
    version: options.version,
    shortCommit: options.shortCommit,
    files: payload
  });
  if (result.status !== 200 || result.body.published !== true) {
    throw new Error(
      `Pages receiver refused publish (status ${result.status}): ${JSON.stringify(result.body)}`
    );
  }
}

function parseArgs(argv: string[]): PublishOptions {
  const args = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index].startsWith('--') && !argv[index].includes('=')) {
      // A bare --flag is boolean; anything else is a name/value pair.
      if (argv[index + 1] === undefined || argv[index + 1].startsWith('--')) {
        flags.add(argv[index]);
        continue;
      }
    }
    args.set(argv[index], argv[index + 1]);
    index += 1;
  }
  const requireArg = (name: string): string => {
    const value = args.get(name);
    if (!value) {
      throw new Error(`missing argument ${name}`);
    }
    return value;
  };
  return {
    pagesBaseUrl: args.get('--pages-url') ?? '',
    buildDir: requireArg('--build-dir'),
    receiptPath: requireArg('--receipt'),
    version: requireArg('--version'),
    fullSha: requireArg('--full-sha'),
    shortCommit: requireArg('--short-commit'),
    dryRun: flags.has('--dry-run')
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  publishSite(parseArgs(process.argv.slice(2)))
    .then(() => {
      // eslint-disable-next-line no-console
      console.log('site published');
    })
    .catch((error: Error) => {
      // eslint-disable-next-line no-console
      console.error(error.message);
      process.exitCode = 1;
    });
}
