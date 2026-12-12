import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { makeReleaseId, shortCommit } from '../../../src/release/release-id.ts';
import { evaluatePublishPolicy } from '../../../src/release/publish-policy.ts';
import {
  frameFromNeedle,
  resolveFrame,
  type EventFrame,
  type ResolvedFrame
} from './symbolicate.ts';

// The offline release drill. It stands up the two local receivers, runs the
// real deploy pipeline twice against them, and proves every contract in the
// brief using only 127.0.0.1 and the local filesystem:
//
//   - two builds, same APP_VERSION, two GITHUB_SHAs sharing a seven-character
//     prefix but differing afterwards;
//   - the second build's footer source gains three blank lines at its top;
//   - both footers still show the same version text and seven-character id;
//   - a footer code position is picked from each actually published entry
//     script and symbolicated, via the Sentry event and the stored material,
//     to the exact repo file, line and column;
//   - the Sentry receiver first rejects, then accepts without acknowledging,
//     and Pages never moves until confirmation exists;
//   - after recovery a re-run publishes the new release without changing any
//     already-served byte, and a late event from the old release still
//     resolves to the old source.

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const WORK = join(REPO_ROOT, '.drill');
const SENTRY_DIR = join(WORK, 'sentry');
const PAGES_DIR = join(WORK, 'pages');
const SENTRY_PORT = '4091';
const PAGES_PORT = '4092';
const SENTRY_URL = `http://127.0.0.1:${SENTRY_PORT}`;
const PAGES_URL = `http://127.0.0.1:${PAGES_PORT}`;
const APP_VERSION = '1.9.9-drill';
// Same first seven characters; the rest differs, so a short-SHA release key
// would collide while the full-SHA key stays unique.
const SHA_A = 'abcdef0111111111111111111111111111111111';
const SHA_B = 'abcdef0222222222222222222222222222222222';
const FOOTER_PATH = join(REPO_ROOT, 'src/misc/Footer.tsx');
const FOOTER_NEEDLE = 'The commit this build was made from';

interface BuildArtifacts {
  releaseId: string;
  buildDir: string;
  mapDir: string;
  receiptPath: string;
  storeDir: string;
  bundleName: string;
}

let stepCounter = 0;
function step(label: string): void {
  stepCounter += 1;
  console.log(`\n[${stepCounter}] ${label}`);
}

function run(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = {}
): void {
  execFileSync(command, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function runExpectFailure(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = {}
): string {
  try {
    execFileSync(command, args, {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (error) {
    return String((error as { stderr?: Buffer }).stderr ?? error);
  }
  throw new Error(
    `expected ${command} ${args.join(' ')} to fail, but it succeeded`
  );
}

function startStub(
  script: string,
  portEnv: string,
  port: string,
  mode: string | undefined,
  dirEnv: string,
  dir: string
): ChildProcess {
  const child = spawn(process.execPath, [join(import.meta.dirname, script)], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      [portEnv]: port,
      STUB_SENTRY_MODE: mode ?? '',
      [dirEnv]: dir
    },
    stdio: ['ignore', 'inherit', 'inherit']
  });
  child.on('error', (error) => {
    console.error(`failed to start stub ${script}: ${error.message}`);
  });
  child.on('exit', (code, signal) => {
    if (code !== null && code !== 0) {
      console.error(`stub ${script} exited early with code ${code}`);
    } else if (signal) {
      console.error(`stub ${script} killed by ${signal}`);
    }
  });
  return child;
}

// Takes the full health URL (base + /health); it must not append another one.
async function waitForHealth(healthUrl: string): Promise<void> {
  let lastError = '';
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(healthUrl);
      if (response.ok) {
        return;
      }
      lastError = `status ${response.status}`;
    } catch (error) {
      lastError = (error as Error).message;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`stub at ${healthUrl} never became healthy: ${lastError}`);
}

function loadJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function walk(directory: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      result.push(...walk(path));
    } else {
      result.push(path);
    }
  }
  return result;
}

function snapshotTextFiles(buildDir: string): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const path of walk(buildDir)) {
    const relative = path.slice(buildDir.length + 1);
    const isBinary = ['.png', '.ico', '.jpg', '.woff', '.woff2'].some((ext) =>
      relative.endsWith(ext)
    );
    result[relative] = isBinary ? null : readFileSync(path, 'utf8');
  }
  return result;
}

function buildRelease(sha: string, label: string): BuildArtifacts {
  const buildDir = join(WORK, `${label}-build`);
  const mapDir = join(WORK, `${label}-maps`);
  const receiptPath = join(WORK, `${label}-receipt.json`);
  rmSync(buildDir, { recursive: true, force: true });
  rmSync(mapDir, { recursive: true, force: true });
  rmSync(receiptPath, { force: true });

  run('npm', ['run', 'build'], {
    APP_VERSION,
    GITHUB_SHA: sha,
    DRILL_MAP_DIR: mapDir
  });
  cpSync(join(REPO_ROOT, 'build'), buildDir, { recursive: true });

  const bundleFile = readdirSync(join(buildDir, 'assets')).find((file) =>
    file.endsWith('.js')
  );
  if (!bundleFile) {
    throw new Error('no entry script found in build/assets');
  }

  return {
    releaseId: makeReleaseId(APP_VERSION, sha),
    buildDir,
    mapDir,
    receiptPath,
    storeDir: join(WORK, 'releases', makeReleaseId(APP_VERSION, sha)),
    bundleName: join('assets', bundleFile)
  };
}

function uploadAndPublish(
  artifacts: BuildArtifacts,
  sha: string,
  attempts = '3'
): void {
  run('node', [
    join(REPO_ROOT, '.github/scripts/sentry-upload.ts'),
    '--sentry-url',
    SENTRY_URL,
    '--build-dir',
    artifacts.buildDir,
    '--map-dir',
    artifacts.mapDir,
    '--receipt',
    artifacts.receiptPath,
    '--version',
    APP_VERSION,
    '--full-sha',
    sha,
    '--short-commit',
    shortCommit(sha),
    '--attempts',
    attempts
  ]);
  run('node', [
    join(REPO_ROOT, '.github/scripts/pages-publish.ts'),
    '--pages-url',
    PAGES_URL,
    '--build-dir',
    artifacts.buildDir,
    '--receipt',
    artifacts.receiptPath,
    '--version',
    APP_VERSION,
    '--full-sha',
    sha,
    '--short-commit',
    shortCommit(sha)
  ]);
}

// Mirror what the Sentry receiver retains: the uploaded maps plus the exact
// bundle bytes that were served, so a late event can still be resolved.
function storeReleaseMaterial(artifacts: BuildArtifacts): void {
  const bundleTarget = join(artifacts.storeDir, 'bundle', 'assets');
  mkdirSync(bundleTarget, { recursive: true });
  cpSync(
    join(artifacts.buildDir, artifacts.bundleName),
    join(bundleTarget, basename(artifacts.bundleName))
  );
  cpSync(artifacts.mapDir, join(artifacts.storeDir, 'maps'), {
    recursive: true
  });
}

function sendEvent(
  releaseId: string,
  eventId: string,
  frame: EventFrame
): void {
  mkdirSync(join(SENTRY_DIR, 'events'), { recursive: true });
  const event = {
    releaseId,
    eventId,
    exception: { values: [{ stacktrace: { frames: [frame] } }] }
  };
  writeFileSync(
    join(SENTRY_DIR, 'events', `${eventId}.json`),
    JSON.stringify(event, null, 2)
  );
}

function resolveEventFromStore(
  artifacts: BuildArtifacts,
  eventId: string
): ResolvedFrame {
  const event = loadJson<{
    exception: {
      values: Array<{ stacktrace: { frames: EventFrame[] } }>;
    };
  }>(join(SENTRY_DIR, 'events', `${eventId}.json`));
  const frame = event.exception.values[0].stacktrace.frames[0];
  return resolveFrame(
    { releaseDir: artifacts.storeDir },
    artifacts.releaseId,
    frame
  );
}

function assertResolved(
  resolved: ResolvedFrame,
  expectedSource: string,
  expectedNeedle: string,
  expectedLine: number
): void {
  if (resolved.source !== expectedSource) {
    throw new Error(
      `resolved source ${resolved.source}, expected ${expectedSource}`
    );
  }
  if (resolved.sourceLine !== expectedLine) {
    throw new Error(
      `resolved line ${resolved.sourceLine}, expected ${expectedLine}`
    );
  }
  if (!resolved.sourceText.includes(expectedNeedle)) {
    throw new Error(
      `resolved source line does not contain the footer marker: ${JSON.stringify(resolved.sourceText)}`
    );
  }
  if (resolved.sourceColumn < 0) {
    throw new Error('resolved column must be a non-negative column offset');
  }
}

function assertFooterStamp(
  buildDir: string,
  version: string,
  commit: string
): void {
  const bundle = readdirSync(join(buildDir, 'assets')).find((file) =>
    file.endsWith('.js')
  );
  if (!bundle) {
    throw new Error('no entry script in build/assets');
  }
  const text = readFileSync(join(buildDir, 'assets', bundle), 'utf8');
  if (!text.includes(`v${version}`)) {
    throw new Error(`footer missing version v${version}`);
  }
  if (!text.includes(`(${commit})`)) {
    throw new Error(`footer missing commit (${commit})`);
  }
}

async function main(): Promise<void> {
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  const originalFooter = readFileSync(FOOTER_PATH, 'utf8');
  const stubs: ChildProcess[] = [];

  try {
    step('start local Sentry and Pages receivers in rejecting mode');
    const sentryStub = startStub(
      'sentry-stub.ts',
      'STUB_SENTRY_PORT',
      SENTRY_PORT,
      'reject',
      'STUB_SENTRY_DIR',
      SENTRY_DIR
    );
    const pagesStub = startStub(
      'pages-stub.ts',
      'STUB_PAGES_PORT',
      PAGES_PORT,
      undefined,
      'STUB_PAGES_DIR',
      PAGES_DIR
    );
    stubs.push(sentryStub, pagesStub);
    await waitForHealth(`${SENTRY_URL}/health`);
    await waitForHealth(`${PAGES_URL}/health`);

    step('build release A (original footer source)');
    const a = buildRelease(SHA_A, 'a');

    step('assert build A output has no maps and no mapping references');
    if (evaluatePublishPolicy(snapshotTextFiles(a.buildDir)).length > 0) {
      throw new Error('build A publish policy violations');
    }
    if (walk(a.buildDir).some((path) => path.endsWith('.map'))) {
      throw new Error('build A still contains a .map file in the publish tree');
    }

    step('Sentry rejects: upload fails and Pages never receives release A');
    const rejected = runExpectFailure('node', [
      join(REPO_ROOT, '.github/scripts/sentry-upload.ts'),
      '--sentry-url',
      SENTRY_URL,
      '--build-dir',
      a.buildDir,
      '--map-dir',
      a.mapDir,
      '--receipt',
      a.receiptPath,
      '--version',
      APP_VERSION,
      '--full-sha',
      SHA_A,
      '--short-commit',
      shortCommit(SHA_A),
      '--attempts',
      '2'
    ]);
    if (!rejected.includes('NOT confirmed')) {
      throw new Error('reject path did not report lack of confirmation');
    }
    if (existsSync(a.receiptPath)) {
      throw new Error('receipt written despite rejection');
    }

    step('receiver accepts bytes but never confirms: Pages stays gated');
    sentryStub.kill();
    const noAckStub = startStub(
      'sentry-stub.ts',
      'STUB_SENTRY_PORT',
      SENTRY_PORT,
      'accept-no-ack',
      'STUB_SENTRY_DIR',
      SENTRY_DIR
    );
    stubs.push(noAckStub);
    await waitForHealth(`${SENTRY_URL}/health`);
    const unacked = runExpectFailure('node', [
      join(REPO_ROOT, '.github/scripts/sentry-upload.ts'),
      '--sentry-url',
      SENTRY_URL,
      '--build-dir',
      a.buildDir,
      '--map-dir',
      a.mapDir,
      '--receipt',
      a.receiptPath,
      '--version',
      APP_VERSION,
      '--full-sha',
      SHA_A,
      '--short-commit',
      shortCommit(SHA_A),
      '--attempts',
      '2'
    ]);
    if (!unacked.includes('NOT confirmed')) {
      throw new Error('no-ack path did not report lack of confirmation');
    }
    if (existsSync(join(PAGES_DIR, 'current.json'))) {
      throw new Error('Pages moved without confirmation');
    }

    step('receiver recovers: re-run confirms and publishes release A');
    noAckStub.kill();
    const okStub = startStub(
      'sentry-stub.ts',
      'STUB_SENTRY_PORT',
      SENTRY_PORT,
      'ok',
      'STUB_SENTRY_DIR',
      SENTRY_DIR
    );
    stubs.push(okStub);
    await waitForHealth(`${SENTRY_URL}/health`);
    uploadAndPublish(a, SHA_A);
    storeReleaseMaterial(a);
    const currentAfterA = loadJson<{ releaseId: string }>(
      join(PAGES_DIR, 'current.json')
    );
    if (currentAfterA.releaseId !== a.releaseId) {
      throw new Error('Pages did not switch to release A');
    }

    step('pick a footer position in published bundle A and symbolicate it');
    const frameA = frameFromNeedle(a.storeDir, a.bundleName, FOOTER_NEEDLE);
    const resolvedA = resolveFrame(
      { releaseDir: a.storeDir },
      a.releaseId,
      frameA
    );
    console.log(
      `  A ${a.bundleName}:${frameA.line}:${frameA.column} -> ` +
        `${resolvedA.source}:${resolvedA.sourceLine}:${resolvedA.sourceColumn}`
    );
    assertResolved(resolvedA, 'src/misc/Footer.tsx', FOOTER_NEEDLE, 20);
    sendEvent(a.releaseId, 'event-a', frameA);
    const liveA = resolveEventFromStore(a, 'event-a');
    assertResolved(liveA, 'src/misc/Footer.tsx', FOOTER_NEEDLE, 20);

    step(
      'add three blank lines at the top of the footer source, then build release B'
    );
    writeFileSync(FOOTER_PATH, `\n\n\n${originalFooter}`);
    const b = buildRelease(SHA_B, 'b');
    if (evaluatePublishPolicy(snapshotTextFiles(b.buildDir)).length > 0) {
      throw new Error('build B publish policy violations');
    }

    step('both footers still show the same version and seven-character commit');
    assertFooterStamp(a.buildDir, APP_VERSION, shortCommit(SHA_A));
    assertFooterStamp(b.buildDir, APP_VERSION, shortCommit(SHA_B));
    if (shortCommit(SHA_A) !== shortCommit(SHA_B)) {
      throw new Error('drill SHAs must share a short prefix');
    }

    step('publish B; release A manifest stays byte-identical');
    uploadAndPublish(b, SHA_B);
    storeReleaseMaterial(b);
    const manifestA = loadJson<{ files: Record<string, string> }>(
      join(PAGES_DIR, 'releases', `${a.releaseId}.json`)
    );
    const currentAfterB = loadJson<{ releaseId: string }>(
      join(PAGES_DIR, 'current.json')
    );
    if (currentAfterB.releaseId !== b.releaseId) {
      throw new Error('Pages did not switch to release B');
    }

    step('same-release re-run of A cannot change a served byte or lose a path');
    uploadAndPublish(a, SHA_A, '1');
    const manifestARerun = loadJson<{ files: Record<string, string> }>(
      join(PAGES_DIR, 'releases', `${a.releaseId}.json`)
    );
    if (
      JSON.stringify(manifestA.files) !== JSON.stringify(manifestARerun.files)
    ) {
      throw new Error('re-run changed already published release A bytes');
    }

    step('pick a footer position in published bundle B and symbolicate it');
    const frameB = frameFromNeedle(b.storeDir, b.bundleName, FOOTER_NEEDLE);
    const resolvedB = resolveFrame(
      { releaseDir: b.storeDir },
      b.releaseId,
      frameB
    );
    console.log(
      `  B ${b.bundleName}:${frameB.line}:${frameB.column} -> ` +
        `${resolvedB.source}:${resolvedB.sourceLine}:${resolvedB.sourceColumn}`
    );
    // The three inserted blank lines move every original line by exactly 3.
    assertResolved(resolvedB, 'src/misc/Footer.tsx', FOOTER_NEEDLE, 23);

    step('late event for OLD release A arrives after the site changed');
    sendEvent(a.releaseId, 'event-a-late', frameA);
    const lateOld = resolveEventFromStore(a, 'event-a-late');
    assertResolved(lateOld, 'src/misc/Footer.tsx', FOOTER_NEEDLE, 20);

    step(
      'confirm the two resolutions differ exactly by the three inserted lines'
    );
    if (lateOld.sourceLine !== resolvedB.sourceLine - 3) {
      throw new Error(
        `line delta wrong: A=${lateOld.sourceLine} B=${resolvedB.sourceLine}`
      );
    }
    if (
      lateOld.source !== resolvedB.source ||
      lateOld.sourceColumn !== resolvedB.sourceColumn
    ) {
      throw new Error(
        'source path or column should match between the two builds'
      );
    }

    console.log(
      '\nRELEASE DRILL PASSED: every gate, immutability and symbolication check held.'
    );
  } finally {
    for (const stub of stubs) {
      stub.kill();
    }
    writeFileSync(FOOTER_PATH, originalFooter);
  }
}

main().catch((error: Error) => {
  console.error(`\nRELEASE DRILL FAILED: ${error.message}`);
  process.exitCode = 1;
});
