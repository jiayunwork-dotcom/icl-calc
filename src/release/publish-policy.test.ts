import {
  assertPublishable,
  containsMappingReference,
  evaluatePublishPolicy,
  isSourceMapFileName
} from './publish-policy';

describe('publish policy', () => {
  it('treats any .map suffix as a source map file', () => {
    expect(isSourceMapFileName('assets/index-abc.js.map')).toBe(true);
    expect(isSourceMapFileName('assets/index-abc.css.map')).toBe(true);
    expect(isSourceMapFileName('index.html')).toBe(false);
    expect(isSourceMapFileName('assets/index-abc.js')).toBe(false);
  });

  it('recognises both JS and CSS sourceMappingURL directive shapes', () => {
    expect(
      containsMappingReference('//# sourceMappingURL=index-abc.js.map')
    ).toBe(true);
    expect(
      containsMappingReference('/*# sourceMappingURL=index.css.map */')
    ).toBe(true);
    // The legacy @ form must also fail closed.
    expect(containsMappingReference('//@ sourceMappingURL=x.js.map')).toBe(
      true
    );
    expect(containsMappingReference('const title = "no map here";')).toBe(
      false
    );
  });

  it('accepts a clean site with html, js, css and a binary asset', () => {
    const violations = evaluatePublishPolicy({
      'index.html': '<html></html>',
      'assets/app.js': 'const app = 1;',
      'assets/app.css': 'footer { color: #000; }',
      'assets/logo.png': null
    });
    expect(violations).toEqual([]);
  });

  it('does not scan binary payloads (null contents) for directives', () => {
    // A map reference could appear coincidentally in compressed bytes; the
    // policy only inspects text, and never on a null payload.
    expect(
      evaluatePublishPolicy({ 'assets/logo.png': null, 'ok.js': 'var a=1;' })
    ).toEqual([]);
  });

  it('detects the CSS directive on its own so both regex branches are live', () => {
    expect(
      containsMappingReference('a{}/*# sourceMappingURL=x.css.map */')
    ).toBe(true);
    expect(containsMappingReference('a{}')).toBe(false);
  });

  it('rejects a map file even when it is nested under assets', () => {
    const violations = evaluatePublishPolicy({
      'assets/app.js.map': '{"version":3}'
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].path).toBe('assets/app.js.map');
  });

  it('rejects public text that embeds a mapping reference', () => {
    const violations = evaluatePublishPolicy({
      'assets/app.js': 'var x=1;\n//# sourceMappingURL=app.js.map'
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].reason).toMatch(/sourceMappingURL/);
  });

  it('reports every offending path rather than stopping at the first', () => {
    const violations = evaluatePublishPolicy({
      'a.js.map': '{}',
      'b.js': '//# sourceMappingURL=b.js.map',
      'ok.css': 'a { color: red; }'
    });
    expect(violations.map((v) => v.path).sort()).toEqual(['a.js.map', 'b.js']);
  });

  it('assertPublishable throws with the offending paths and passes otherwise', () => {
    expect(() =>
      assertPublishable({ 'leak.js': '//# sourceMappingURL=leak.js.map' })
    ).toThrow(/Refusing to publish/);
    expect(() => assertPublishable({ 'index.html': '<html/>' })).not.toThrow();
  });
});
