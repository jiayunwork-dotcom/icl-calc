// The smallest source-map-v3 reader needed to resolve a Sentry event frame
// back to the original repository file, line and column using only the
// diagnostic bundle uploaded out-of-band. No third-party dependency: this is
// exercised by the regression suite on every change, and a dependency here
// would itself be part of the trust chain for "the late old event really does
// point at the old source".
//
// Conventions, deliberately matching what a browser/Sentry frame carries:
//   - generated lines are 1-based, generated columns 0-based,
//   - returned original lines are 1-based, original columns 0-based
//     (source maps store 0-based lines internally; the conversion happens at
//     the boundary in findOriginalPosition).

export interface SourceMapV3 {
  version: number;
  sources: string[];
  sourcesContent?: Array<string | null>;
  mappings: string;
  names?: string[];
}

export interface OriginalPosition {
  source: string;
  sourceIndex: number;
  // 1-based, matching an exception frame's lineno.
  line: number;
  // 0-based, matching an exception frame's colno.
  column: number;
  name: string | null;
}

const BASE64_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const CONTINUATION_BIT = 32;
const VALUE_BITS = 31;
const SIGN_BIT = 1;

const charToValue = new Map<string, number>();
BASE64_CHARS.split('').forEach((char, index) => charToValue.set(char, index));

// Decodes one Base64-VLQ integer (the variable-length quantity a single
// segment field is encoded as), starting at offset in the segment string.
function decodeVlqInt(segment: string, start: number): [number, number] {
  let result = 0;
  let shift = 0;
  let offset = start;

  for (;;) {
    const value = charToValue.get(segment[offset]);
    if (value === undefined) {
      throw new Error(`Invalid Base64 VLQ character '${segment[offset]}'`);
    }
    offset += 1;
    const continuation = (value & CONTINUATION_BIT) !== 0;
    result |= (value & VALUE_BITS) << shift;
    if (!continuation) {
      break;
    }
    shift += 5;
  }

  const isNegative = (result & SIGN_BIT) !== 0;
  const magnitude = result >> 1;
  return [isNegative ? -magnitude : magnitude, offset];
}

// One decoded segment: [generatedColumn, sourceIndex, originalLine,
// originalColumn, nameIndex?]. Fields after the first are deltas against the
// previous segment on the same generated line.
type Segment = number[];

export function decodeMappings(mappings: string): Segment[][] {
  const lines: Segment[][] = [];
  const encodedLines = mappings.split(';');
  // Fields 1..4 are deltas carried across the whole map. Field 0 (the
  // generated column) is also a delta, but only within one generated line:
  // it resets to zero at every ';'. Both accumulators live here and field 0
  // is reset between lines below.
  const previous = [0, 0, 0, 0, 0];

  encodedLines.forEach((encodedLine) => {
    const segments: Segment[] = [];
    previous[0] = 0;
    if (encodedLine.length > 0) {
      encodedLine.split(',').forEach((encodedSegment) => {
        const segment = decodeSegment(encodedSegment, previous);
        segments.push(segment);
      });
    }
    lines.push(segments);
  });

  return lines;
}

function decodeSegment(encodedSegment: string, previous: number[]): Segment {
  const fields: number[] = [];
  let offset = 0;
  while (offset < encodedSegment.length) {
    const [value, next] = decodeVlqInt(encodedSegment, offset);
    fields.push(value);
    offset = next;
  }

  // Every field, including field 0, arrives as a delta against the running
  // accumulator. Field 0's accumulator is reset per generated line; the
  // others persist for the whole mappings string.
  const segment: Segment = [];
  for (let field = 0; field < fields.length; field += 1) {
    previous[field] += fields[field];
    segment.push(previous[field]);
  }
  return segment;
}

export function parseSourceMap(text: string): SourceMapV3 {
  const parsed = JSON.parse(text) as SourceMapV3;
  if (
    parsed.version !== 3 ||
    !Array.isArray(parsed.sources) ||
    typeof parsed.mappings !== 'string'
  ) {
    throw new Error('Not a version 3 source map');
  }
  return parsed;
}

// Vite emits sources relative to the bundle directory, e.g.
// '../../src/misc/Footer.tsx'. Normalise to the repository-relative path the
// rest of the toolchain reasons about ('src/misc/Footer.tsx').
export function normalizeSourcePath(source: string): string {
  const parts = source.split('/');
  const srcIndex = parts.indexOf('src');
  if (srcIndex >= 0) {
    return parts.slice(srcIndex).join('/');
  }
  return parts.filter((part) => part !== '.' && part !== '..').join('/');
}

// Resolves a generated position. Source maps only record segment start
// columns, so the position a frame points at is described by the last
// segment on its generated line whose column does not exceed the frame's.
export function findOriginalPosition(
  map: SourceMapV3,
  generatedLine: number,
  generatedColumn: number
): OriginalPosition {
  const lines = decodeMappings(map.mappings);
  const lineIndex = generatedLine - 1;
  const segments = lines[lineIndex];
  if (!segments || segments.length === 0) {
    throw new Error(`No mappings for generated line ${generatedLine}`);
  }

  const match = pickSegment(segments, generatedColumn);
  // A one-field segment carries no original position (it is generated-only
  // code, e.g. a runtime helper boundary); keep walking back to one that does.
  let candidate = match;
  while (candidate.length < 4) {
    const index = segments.indexOf(candidate);
    if (index === 0) {
      throw new Error(
        `Line ${generatedLine} has no segment with an original position`
      );
    }
    candidate = segments[index - 1];
  }

  const [, sourceIndex, originalLine, originalColumn, nameIndex] = candidate;
  return {
    source: normalizeSourcePath(map.sources[sourceIndex]),
    sourceIndex,
    line: originalLine + 1,
    column: originalColumn,
    name: nameIndex === undefined || !map.names ? null : map.names[nameIndex]
  };
}

function pickSegment(segments: Segment[], generatedColumn: number): Segment {
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    if (segments[index][0] <= generatedColumn) {
      return segments[index];
    }
  }
  return segments[0];
}

// Locates a piece of identifiable code inside a minified bundle and returns
// its generated position in frame coordinates. Used by the drill to pick,
// from each actually published entry script, a spot that genuinely belongs to
// the footer source rather than guessing a column.
export function locateInBundle(
  bundle: string,
  needle: string
): { line: number; column: number; lineText: string } {
  const lines = bundle.split('\n');
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const column = lines[lineIndex].indexOf(needle);
    if (column >= 0) {
      return { line: lineIndex + 1, column, lineText: lines[lineIndex] };
    }
  }
  throw new Error(`Needle ${JSON.stringify(needle)} not found in bundle`);
}

// The check Sentry itself performs when resolving a frame against uploaded
// sources: the mapped repository path must be one the map actually carries,
// and (when sourcesContent is present) its embedded source must contain the
// mapped line. Returns the exact source line for evidence.
export function sourceLineAt(
  map: SourceMapV3,
  position: OriginalPosition
): string {
  const content = map.sourcesContent?.[position.sourceIndex];
  if (content === undefined || content === null) {
    throw new Error(`Map carries no sourcesContent for ${position.source}`);
  }
  const lines = content.split('\n');
  const line = lines[position.line - 1];
  if (line === undefined) {
    throw new Error(
      `Line ${position.line} does not exist in ${position.source}`
    );
  }
  return line;
}
