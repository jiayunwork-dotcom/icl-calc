// Build identity shared by three places that must never disagree, because a
// disagreement means Sentry either cannot symbolicate an event or symbolicates
// it against the wrong source:
//
//   1. the `release` Sentry.init stamps onto every event (src/index.tsx),
//   2. the release name the diagnostic upload creates Sentry-side,
//   3. the bundle the footer says it is running (src/misc/Footer.tsx).
//
// The footer shows the human-readable pair: package version plus the seven
// character commit. The Sentry release must carry the *full* commit: two
// different commits can share a seven-character prefix (the release drill
// builds exactly that case on purpose), and a release keyed on the short SHA
// would then hold two different bundles' maps, so a late event from the older
// build could be symbolicated against the newer source. The full SHA makes
// every build's release unique while the footer keeps its short identifier.

export const TEST_VERSION = '0.0.t';
export const TEST_COMMIT_SHORT = '0000000';
export const TEST_COMMIT_FULL = '0000000000000000000000000000000000000000';
export const DEV_COMMIT = 'dev';
const SHORT_COMMIT_LENGTH = 7;

// Pinned in test mode so snapshots and assertions never churn on the real
// package version or a real SHA. Mirrors the pins in vite.config.ts.
export function resolveVersion(mode: string, pkgVersion: string): string {
  return mode === 'test'
    ? TEST_VERSION
    : (process.env.APP_VERSION ?? pkgVersion);
}

// GITHUB_SHA only, never a local `git rev-parse` (see the comment block in
// vite.config.ts): CI's checkout is clean by construction, a local tree need
// not be. Local builds say 'dev', which is a true claim.
export function resolveCommitSha(mode: string): string {
  if (mode === 'test') {
    return TEST_COMMIT_FULL;
  }
  return process.env.GITHUB_SHA ?? DEV_COMMIT;
}

// The footer renders exactly the first seven characters, so the same short
// identifier can be displayed even though the release below uses the full
// SHA. A 'dev' build has no commit to shorten.
export function shortCommit(sha: string): string {
  return sha === DEV_COMMIT ? DEV_COMMIT : sha.slice(0, SHORT_COMMIT_LENGTH);
}

// The Sentry release string. Kept in one function because the value the
// browser SDK sends and the value the upload step registers Sentry-side have
// to be byte-identical or symbolication silently fails.
export function makeReleaseId(version: string, fullSha: string): string {
  return `${version}+${fullSha}`;
}
