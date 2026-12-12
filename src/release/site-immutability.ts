// Byte-level immutability is what the Pages contract actually promises: once a
// release has been published, re-running the same release may never change or
// remove a path it already served, because a Sentry event from a still-open
// old tab points at those exact assets (and, out of band, their maps).
//
// Hashing stays behind an injected function so this module has no Node import:
// the same comparison runs in the regression suite under jsdom and in the
// Node publish client, each supplying its own hash implementation.

export type SiteFiles = Record<string, string>;
export type Hasher = (contents: string) => string;

export interface ImmutabilityDiff {
  missing: string[];
  changed: string[];
}

export function fileManifest(
  files: SiteFiles,
  hasher: Hasher
): Record<string, string> {
  const manifest: Record<string, string> = {};
  for (const path of Object.keys(files).sort()) {
    manifest[path] = hasher(files[path]);
  }
  return manifest;
}

// Compares a candidate re-publish against what the receiver already holds for
// the same release. New paths are allowed (a re-run that adds a previously
// missing asset must be able to repair); existing paths must be byte-identical.
export function diffAgainstPublished(
  candidate: Record<string, string>,
  published: Record<string, string>
): ImmutabilityDiff {
  const missing: string[] = [];
  const changed: string[] = [];

  for (const path of Object.keys(published).sort()) {
    if (!(path in candidate)) {
      missing.push(path);
    } else if (candidate[path] !== published[path]) {
      changed.push(path);
    }
  }

  return { missing, changed };
}

export function assertImmutable(
  candidate: Record<string, string>,
  published: Record<string, string>
): void {
  const { missing, changed } = diffAgainstPublished(candidate, published);
  const problems: string[] = [];
  if (missing.length > 0) {
    problems.push(`missing previously published paths: ${missing.join(', ')}`);
  }
  if (changed.length > 0) {
    problems.push(
      `bytes changed on already published paths: ${changed.join(', ')}`
    );
  }
  if (problems.length > 0) {
    throw new Error(
      `Re-run would alter a published release. ${problems.join('; ')}`
    );
  }
}

// The event-resolution record kept per release. A late event is resolvable as
// long as its release's diagnostic bundle (map + the bytes that were served)
// is still present, so the registry never deletes a release it has accepted.
export interface StoredRelease {
  releaseId: string;
  version: string;
  shortCommit: string;
  mapPaths: string[];
  confirmed: boolean;
}

export function isResolvable(
  stored: StoredRelease | undefined,
  releaseId: string
): boolean {
  return (
    stored !== undefined &&
    stored.releaseId === releaseId &&
    stored.confirmed &&
    stored.mapPaths.length > 0
  );
}
