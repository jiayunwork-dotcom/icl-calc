// The publish policy for anything that leaves for GitHub Pages. The contract
// is stricter than "do not emit .map files": a site is publishable only when
// no file in it is a source map and no public text references one. Keeping
// these checks pure (string in, verdict out) means the regression suite can
// pin the exact failure messages a broken build must produce, instead of only
// testing the filesystem wrapper in the Vite plugin.

export interface PolicyViolation {
  path: string;
  reason: string;
}

const SOURCE_MAPPING_URL = /\/\/[#@]\s*sourceMappingURL=/g;
const SOURCE_MAPPING_URL_CSS = /\/\*#\s*sourceMappingURL=[\s\S]*?\*\//g;

// Vite/Rollup emit maps with a .map suffix (js, css and any future asset
// kind). Checking the suffix rather than an allow-list of extensions means a
// new chunk kind cannot slip a map through without touching this function.
export function isSourceMapFileName(path: string): boolean {
  return path.endsWith('.map');
}

// The public text formats browsers actually read a mapping directive from:
// JS uses a //# line comment, CSS a /*# block comment. Both forms are checked
// in both kinds defensively, so an asset mislabeled with the wrong extension
// still fails closed.
export function containsMappingReference(contents: string): boolean {
  SOURCE_MAPPING_URL.lastIndex = 0;
  SOURCE_MAPPING_URL_CSS.lastIndex = 0;
  return (
    SOURCE_MAPPING_URL.test(contents) || SOURCE_MAPPING_URL_CSS.test(contents)
  );
}

// Reads are done by the caller (the Vite plugin, the publish client); this
// decides on the already-loaded payload so it stays testable without a disk.
// `files` maps site-relative path to UTF-8 contents for text files. Binary
// files need only be present, so they pass contents: null.
export function evaluatePublishPolicy(
  files: Record<string, string | null>
): PolicyViolation[] {
  const violations: PolicyViolation[] = [];

  for (const [path, contents] of Object.entries(files)) {
    if (isSourceMapFileName(path)) {
      violations.push({
        path,
        reason: 'source map file must not be published to Pages'
      });
      continue;
    }
    if (contents !== null && containsMappingReference(contents)) {
      violations.push({
        path,
        reason: 'public file embeds a sourceMappingURL reference'
      });
    }
  }

  return violations;
}

export function assertPublishable(files: Record<string, string | null>): void {
  const violations = evaluatePublishPolicy(files);
  if (violations.length > 0) {
    const detail = violations.map((v) => `${v.path}: ${v.reason}`).join('; ');
    throw new Error(`Refusing to publish: ${detail}`);
  }
}
