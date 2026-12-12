import {
  decodeMappings,
  findOriginalPosition,
  locateInBundle,
  normalizeSourcePath,
  parseSourceMap,
  sourceLineAt
} from './source-map';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { containsMappingReference } from './publish-policy';
import { join } from 'node:path';

// A hand-built, fully understood map. One generated line, three segments:
//   generated col 0 -> src/foo.ts line 1 col 0
//   generated col 5 -> src/foo.ts line 1 col 8
//   generated col 9 -> src/bar.ts line 2 col 11 (delta +3 from column 8)
// Encoded with standard Base64 VLQ; the assertions pin each numeric field so
// a regression in the VLQ decoder cannot hide behind a real Vite map.
const HAND_MAP = {
  version: 3,
  sources: ['../src/foo.ts', '../src/bar.ts'],
  sourcesContent: [
    'first line of foo\nsecond line',
    'bar line one\nbar line two'
  ],
  names: [],
  // genCol 0, src 0, origLine 0, origCol 0 ; genCol +5, origCol +8 ;
  // genCol +4, src +1, origLine +1, origCol +3
  mappings: 'AAAA,KAAQ,ICCG'
};

describe('hand-built source map', () => {
  const map = parseSourceMap(JSON.stringify(HAND_MAP));

  it('decodes the three segments with absolute generated columns', () => {
    const lines = decodeMappings(map.mappings);
    expect(lines).toHaveLength(1);
    expect(lines[0].map((segment) => segment[0])).toEqual([0, 5, 9]);
    expect(lines[0][2].slice(1, 4)).toEqual([1, 1, 11]);
  });

  it('maps a column to the last segment start it does not exceed', () => {
    expect(findOriginalPosition(map, 1, 0)).toMatchObject({
      source: 'src/foo.ts',
      line: 1,
      column: 0
    });
    // Columns 5..8 all belong to the second segment.
    expect(findOriginalPosition(map, 1, 7)).toMatchObject({
      source: 'src/foo.ts',
      line: 1,
      column: 8
    });
    expect(findOriginalPosition(map, 1, 9)).toMatchObject({
      source: 'src/bar.ts',
      line: 2,
      column: 11
    });
  });

  it('normalises vite-style relative source paths to repo-relative ones', () => {
    expect(normalizeSourcePath('../../src/misc/Footer.tsx')).toBe(
      'src/misc/Footer.tsx'
    );
    expect(normalizeSourcePath('foo/bar.ts')).toBe('foo/bar.ts');
  });

  it('returns the embedded source line for the mapped position', () => {
    const position = findOriginalPosition(map, 1, 9);
    expect(sourceLineAt(map, position)).toBe('bar line two');
  });

  it('fails loudly for a generated line that has no mappings', () => {
    expect(() => findOriginalPosition(map, 2, 0)).toThrow(/No mappings/);
  });
});

describe('multi-line generated output', () => {
  // Two generated lines. Field 0 must reset at the ';': line two's first
  // generated column is 0 again, not a continuation of line one's columns.
  // Original-line deltas persist across the line boundary.
  const multi = parseSourceMap(
    JSON.stringify({
      version: 3,
      sources: ['src/x.ts'],
      sourcesContent: ['a\nb\nc'],
      names: [],
      // line1: col0->(line1,col0); line2: col0->(line2,col0), col2->(line2,col2)
      mappings: 'AAAA;AACA,EAAE'
    })
  );

  it('resets the generated column accumulator on every line', () => {
    const lines = decodeMappings(multi.mappings);
    expect(lines[0].map((s) => s[0])).toEqual([0]);
    expect(lines[1].map((s) => s[0])).toEqual([0, 2]);
    expect(findOriginalPosition(multi, 2, 2)).toMatchObject({
      line: 2,
      column: 2
    });
  });
});

describe('locateInBundle', () => {
  it('returns 1-based line and 0-based column for a unique needle', () => {
    const located = locateInBundle('aaaa\nMARKER-tail\nzzz', 'MARKER');
    expect(located).toMatchObject({ line: 2, column: 0 });
  });

  it('throws when the needle is absent', () => {
    expect(() => locateInBundle('abc', 'missing')).toThrow(/not found/);
  });
});

describe('defensive error paths', () => {
  it('rejects a malformed map instead of returning nonsense', () => {
    expect(() =>
      parseSourceMap('{"version":2,"sources":[],"mappings":""}')
    ).toThrow(/version 3/);
    expect(() => parseSourceMap('not json')).toThrow();
  });

  it('decodes a negative VLQ delta (the sign-bit branch)', () => {
    // Original column delta of -2, encoded 'AAAF'; col accumulates 0 + (-2).
    const map = parseSourceMap(
      JSON.stringify({
        version: 3,
        sources: ['a.ts'],
        sourcesContent: ['x\ny'],
        names: [],
        mappings: 'AAAF'
      })
    );
    expect(decodeMappings(map.mappings)[0][0][3]).toBe(-2);
  });

  it('produces an empty segment array for a blank generated line in the map', () => {
    // Two semicolons => three generated lines, the middle one unmapped.
    const map = parseSourceMap(
      JSON.stringify({
        version: 3,
        sources: ['a.ts'],
        names: [],
        mappings: 'AAAA;;AAAA'
      })
    );
    const lines = decodeMappings(map.mappings);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toEqual([]);
  });

  it('rejects an invalid Base64 VLQ character', () => {
    const bad = parseSourceMap(
      JSON.stringify({ version: 3, sources: ['a.ts'], mappings: '!' })
    );
    expect(() => decodeMappings(bad.mappings)).toThrow(/Invalid Base64 VLQ/);
  });

  it('decodes a multi-character continuation VLQ (continuation bit set then clear)', () => {
    // A value needing two VLQ chars exercises the continuation-true branch.
    // genCol delta 16 is encoded as the two-character group 'gB'.
    const map = parseSourceMap(
      JSON.stringify({
        version: 3,
        sources: ['a.ts'],
        sourcesContent: ['x'],
        names: ['namedThing'],
        mappings: 'AAAA,gBAAA'
      })
    );
    const segments = decodeMappings(map.mappings)[0];
    expect(segments[1][0]).toBe(16);
    // A names-bearing segment returns the mapped name rather than null.
    const named = parseSourceMap(
      JSON.stringify({
        version: 3,
        sources: ['a.ts'],
        sourcesContent: ['x'],
        names: ['namedThing'],
        // genCol 0, src 0, line 0, col 0, name index 0.
        mappings: 'AAAAA'
      })
    );
    const withName = findOriginalPosition(named, 1, 0);
    expect(withName.name).toBe('namedThing');
    // Without a names array the same position yields null, not a lookup.
    const unnamed = parseSourceMap(
      JSON.stringify({
        version: 3,
        sources: ['a.ts'],
        sourcesContent: ['x'],
        mappings: 'AAAAA'
      })
    );
    expect(findOriginalPosition(unnamed, 1, 0).name).toBeNull();
  });

  it('walks back over a generated-only segment to find an original position', () => {
    // Second segment has a single field (generated column only); resolution
    // must fall back to the preceding segment that carries source fields.
    const map = parseSourceMap(
      JSON.stringify({
        version: 3,
        sources: ['src/only.ts'],
        sourcesContent: ['the only source line'],
        names: [],
        mappings: 'AAAA,A'
      })
    );
    expect(findOriginalPosition(map, 1, 3)).toMatchObject({
      source: 'src/only.ts',
      line: 1,
      column: 0
    });
  });

  it('throws when a line has no segment carrying an original position', () => {
    const map = parseSourceMap(
      JSON.stringify({
        version: 3,
        sources: ['a.ts'],
        names: [],
        mappings: 'A'
      })
    );
    expect(() => findOriginalPosition(map, 1, 0)).toThrow(/no segment/);
  });

  it('falls back to the first segment when the column precedes all of them', () => {
    // First segment starts at generated column 5; a frame at column 0 still
    // resolves to it rather than failing.
    const map = parseSourceMap(
      JSON.stringify({
        version: 3,
        sources: ['src/early.ts'],
        sourcesContent: ['early source'],
        names: [],
        mappings: 'KAAA'
      })
    );
    expect(findOriginalPosition(map, 1, 0)).toMatchObject({
      source: 'src/early.ts',
      line: 1,
      column: 0
    });
  });

  it('throws when sourcesContent is missing for the mapped source', () => {
    const map = parseSourceMap(
      JSON.stringify({
        version: 3,
        sources: ['a.ts'],
        names: [],
        mappings: 'AAAA'
      })
    );
    const position = findOriginalPosition(map, 1, 0);
    expect(() => sourceLineAt(map, position)).toThrow(/no sourcesContent/);
  });

  it('throws when the mapped original line does not exist in the content', () => {
    // Segment maps to original line 5 (delta +4 from line 1), but the
    // embedded source only has one line.
    const map = parseSourceMap(
      JSON.stringify({
        version: 3,
        sources: ['a.ts'],
        sourcesContent: ['only one line'],
        names: [],
        mappings: 'AAAA,IAIA'
      })
    );
    const position = findOriginalPosition(map, 1, 4);
    expect(() => sourceLineAt(map, position)).toThrow(/does not exist/);
  });
});

// Cross-check against a real Vite map if a build output happens to be present
// (the release drill produces one). Skipped cleanly otherwise, so a normal
// `npm test` without a build stays green.
describe('real emitted map (when a build exists)', () => {
  const repoRoot = process.cwd();
  const mapDir = join(repoRoot, 'sourcemaps');

  it('round-trips a footer frame through the decoder', () => {
    const assetsMapDir = join(mapDir, 'assets');
    if (!existsSync(assetsMapDir)) {
      return;
    }
    const mapFile = readdirSync(assetsMapDir).find((name) =>
      name.endsWith('.js.map')
    );
    if (!mapFile) {
      return;
    }
    const map = parseSourceMap(
      readFileSync(join(assetsMapDir, mapFile), 'utf8')
    );
    const bundlePath = join(
      repoRoot,
      'build',
      'assets',
      mapFile.replace('.map', '')
    );
    if (!existsSync(bundlePath)) {
      return;
    }
    const bundle = readFileSync(bundlePath, 'utf8');
    // The map must not be referenced by the published bundle.
    expect(containsMappingReference(bundle)).toBe(false);
    const frame = locateInBundle(bundle, 'The commit this build was made from');
    const position = findOriginalPosition(map, frame.line, frame.column);
    expect(position.source).toBe('src/misc/Footer.tsx');
    expect(sourceLineAt(map, position)).toContain(
      'The commit this build was made from'
    );
  });
});
