import { readFileSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';

import {
  findOriginalPosition,
  locateInBundle,
  parseSourceMap,
  sourceLineAt,
  type OriginalPosition,
  type SourceMapV3
} from '../../../src/release/source-map.ts';

// Resolves a captured Sentry event against the diagnostic material actually
// received for its release. This is the offline equivalent of Sentry's
// symbolicator: given the event's generated bundle, line and column, return
// the repository file, 1-based line and 0-based column, and prove it against
// the source the map embeds. It works for events that arrive after their site
// has been replaced, because it reads the release's stored maps and bundles,
// never the current build.
export interface EventFrame {
  // Bundle file name as served, e.g. assets/index-D36Qzims.js.
  bundle: string;
  // 1-based generated line; 0-based generated column (browser coordinates).
  line: number;
  column: number;
}

export interface ResolvedFrame extends EventFrame {
  releaseId: string;
  source: string;
  sourceLine: number;
  sourceColumn: number;
  name: string | null;
  sourceText: string;
}

// The drill stores one directory per release containing the maps and a copy
// of the published bundle, mirroring what Sentry would hold after an upload.
interface ReleaseStore {
  releaseDir: string;
}

function loadMapForBundle(
  store: ReleaseStore,
  bundleName: string
): SourceMapV3 {
  const mapName = `${basename(bundleName)}.map`;
  const matches: string[] = [];
  for (const entry of readdirSync(store.releaseDir, {
    recursive: true
  }) as string[]) {
    if (entry.endsWith(mapName)) {
      matches.push(join(store.releaseDir, entry));
    }
  }
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one map ${mapName} in ${store.releaseDir}, found ${matches.length}`
    );
  }
  return parseSourceMap(readFileSync(matches[0], 'utf8'));
}

export function resolveFrame(
  store: ReleaseStore,
  releaseId: string,
  frame: EventFrame
): ResolvedFrame {
  const map = loadMapForBundle(store, frame.bundle);
  const position: OriginalPosition = findOriginalPosition(
    map,
    frame.line,
    frame.column
  );
  const sourceText = sourceLineAt(map, position);
  return {
    ...frame,
    releaseId,
    source: position.source,
    sourceLine: position.line,
    sourceColumn: position.column,
    name: position.name,
    sourceText
  };
}

// Used by the drill to pick the frame in the first place: locate an
// identifiable footer token in an actual published entry script, then map
// that exact generated position back.
export function frameFromNeedle(
  releaseDir: string,
  bundleSitePath: string,
  needle: string
): EventFrame {
  const bundle = readFileSync(
    join(releaseDir, 'bundle', bundleSitePath),
    'utf8'
  );
  const located = locateInBundle(bundle, needle);
  return { bundle: bundleSitePath, line: located.line, column: located.column };
}
