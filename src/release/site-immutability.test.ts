import {
  type StoredRelease,
  assertImmutable,
  diffAgainstPublished,
  fileManifest,
  isResolvable
} from './site-immutability';

const hasher = (contents: string): string => `h:${contents.length}`;

describe('site immutability', () => {
  it('builds a sorted path-to-hash manifest', () => {
    const manifest = fileManifest(
      { 'b.js': 'xx', 'a.html': 'yyyyyyy' },
      hasher
    );
    expect(Object.keys(manifest)).toEqual(['a.html', 'b.js']);
    expect(manifest['b.js']).toBe('h:2');
  });

  it('allows brand-new paths but flags changed and missing existing ones', () => {
    const published = fileManifest(
      { 'index.html': 'same', 'app.js': 'one', 'old.js': 'gone' },
      hasher
    );
    const candidate = fileManifest(
      { 'index.html': 'same', 'app.js': 'TWO-changed', 'new.js': 'added' },
      hasher
    );
    const diff = diffAgainstPublished(candidate, published);
    expect(diff.missing).toEqual(['old.js']);
    expect(diff.changed).toEqual(['app.js']);
  });

  it('passes an identical re-run, including an additive repair', () => {
    const published = fileManifest({ 'index.html': 'same' }, hasher);
    expect(
      diffAgainstPublished(
        fileManifest({ 'index.html': 'same' }, hasher),
        published
      )
    ).toEqual({ missing: [], changed: [] });
    // An added path is not a violation.
    expect(
      diffAgainstPublished(
        fileManifest({ 'index.html': 'same', 'extra.js': 'x' }, hasher),
        published
      )
    ).toEqual({ missing: [], changed: [] });
  });

  it('assertImmutable names every path a re-run would damage', () => {
    const published = fileManifest({ 'a.js': '1', 'b.js': '2' }, hasher);
    expect(() =>
      assertImmutable(
        fileManifest({ 'a.js': 'changed-bytes', 'b.js': '2' }, hasher),
        published
      )
    ).toThrow(/a\.js/);
  });

  it('assertImmutable reports a path that disappeared from a re-run', () => {
    const published = fileManifest({ 'keep.js': '1', 'gone.js': '2' }, hasher);
    expect(() =>
      assertImmutable(fileManifest({ 'keep.js': '1' }, hasher), published)
    ).toThrow(/missing previously published paths: gone\.js/);
  });

  it('assertImmutable returns normally when nothing changed', () => {
    const published = fileManifest({ 'a.js': 'same' }, hasher);
    expect(() =>
      assertImmutable(fileManifest({ 'a.js': 'same' }, hasher), published)
    ).not.toThrow();
  });

  it('considers a release resolvable only when confirmed with stored maps', () => {
    const good: StoredRelease = {
      releaseId: 'r',
      version: '1',
      shortCommit: 'abcdef0',
      mapPaths: ['assets/app.js.map'],
      confirmed: true
    };
    expect(isResolvable(good, 'r')).toBe(true);
    expect(isResolvable({ ...good, confirmed: false }, 'r')).toBe(false);
    expect(isResolvable({ ...good, mapPaths: [] }, 'r')).toBe(false);
    expect(isResolvable(good, 'different')).toBe(false);
    expect(isResolvable(undefined, 'r')).toBe(false);
  });
});
