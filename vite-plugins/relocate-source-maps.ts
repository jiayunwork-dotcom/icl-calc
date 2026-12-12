import { rmSync } from 'node:fs';
import { copyFile, mkdir, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

import type { Plugin, ResolvedConfig } from 'vite';

// Suffix check kept local on purpose: this plugin is Node-only build
// tooling and must not import the browser-oriented src/release modules. The
// identical predicate (and its regression tests) lives in
// src/release/publish-policy.ts; both match on the suffix so a future chunk
// kind cannot slip a map past either guard.
function isSourceMapFileName(path: string): boolean {
  return path.endsWith('.map');
}

// Maps are still generated (Sentry needs them to symbolicate production
// stack traces - see src/index.tsx and issue #95), but they must never be
// reachable from the directory GitHub Pages serves. `sourcemap: 'hidden'`
// in vite.config.ts already removes every sourceMappingURL directive; this
// plugin is the second, mechanical half: it moves every emitted map out of
// the publish tree into a sibling directory the publish step uploads
// out-of-band instead.
//
// Two independent guards, deliberately. A future Vite/Rollup change or a
// well-meaning config edit cannot reintroduce a public map without defeating
// both the directive policy (src/release/publish-policy.ts, asserted by the
// regression suite and again by the publish client) and this relocation.
export interface RelocateMapsOptions {
  // Defaults to ./sourcemaps next to ./build. Overridable only for the
  // release drill, which keeps each build's maps in its own directory.
  mapDir?: string;
}

export function relocateSourceMaps(options: RelocateMapsOptions = {}): Plugin {
  let config: ResolvedConfig;
  let outDir: string;
  let mapDir: string;

  return {
    name: 'relocate-source-maps-away-from-pages',
    apply: 'build',
    configResolved(resolved) {
      config = resolved;
      outDir = resolve(config.root, config.build.outDir);
      // DRILL_MAP_DIR lets the release drill keep each build's maps in its
      // own directory; normal builds and CI use the ./sourcemaps default.
      mapDir = resolve(
        config.root,
        process.env.DRILL_MAP_DIR ?? options.mapDir ?? 'sourcemaps'
      );
    },
    async closeBundle() {
      await mkdir(mapDir, { recursive: true });
      const moved: string[] = [];
      for await (const path of walk(outDir)) {
        if (!isSourceMapFileName(path)) {
          continue;
        }
        const destination = join(mapDir, relative(outDir, path));
        await mkdir(dirname(destination), { recursive: true });
        await moveAcrossDevices(path, destination);
        moved.push(relative(outDir, path));
      }
      if (moved.length === 0) {
        config.logger.warn(
          '[relocate-source-maps] no .map files were emitted to move; ' +
            'if source maps were expected, check build.sourcemap'
        );
      } else {
        config.logger.info(
          `[relocate-source-maps] moved ${moved.length} map file(s) out of ` +
            `${relative(config.root, outDir)}/ into ${relative(config.root, mapDir)}/`
        );
      }
    }
  };
}

// rename(2) is atomic but fails with EXDEV when source and destination sit on
// different filesystems, which happens whenever DRILL_MAP_DIR (or a CI cache
// mount) is not on the same volume as the build tree. Fall back to copy +
// unlink so relocation works regardless of mount layout; the source is only
// removed once the copy has resolved, so a failure leaves the map in place and
// the publish policy fails closed rather than silently losing it.
async function moveAcrossDevices(source: string, destination: string): Promise<void> {
  try {
    await rename(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
      throw error;
    }
    await copyFile(source, destination);
    await unlink(source);
  }
}

async function* walk(directory: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walk(path);
    } else {
      yield path;
    }
  }
}

// Used by the publish client's cleanup path. The map directory is a scratch
// area for one upload, so a stale file from a previous attempt cannot be
// mistaken for this build's output.
export function clearMapDirectory(mapDir: string): void {
  rmSync(mapDir, { recursive: true, force: true });
}
