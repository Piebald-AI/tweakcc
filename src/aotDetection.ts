/**
 * Ahead-of-time compiled Claude Code builds.
 *
 * Some native Claude Code builds are compiled ahead of time (observed on
 * Linux x64 2.1.349, 2.1.351 and 2.1.352). Their Bun module table is still readable, but every JavaScript
 * record in it is empty, the entry point included, so there is no source to
 * read or patch. Without this check such a build fails with a generic
 * "could not extract JS" error, which reads like a corrupt or unsupported
 * container rather than a build that has no JavaScript at all.
 */

/** The fields of an extracted module this check reads. */
export interface AotCheckModule {
  contents: { length: number };
  isEntrypoint: boolean;
  isJavaScript: boolean;
}

/**
 * True when the module table holds JavaScript records and every one of them is
 * empty, the entry point included. A table with no JavaScript records at all,
 * or with any non-empty one, is not classified as ahead-of-time compiled.
 */
export function isAotCompiledCorpus(corpus: {
  modules: readonly AotCheckModule[];
}): boolean {
  const js = corpus.modules.filter(module => module.isJavaScript);
  if (js.length === 0) return false;
  if (!js.some(module => module.isEntrypoint)) return false;
  return js.every(module => module.contents.length === 0);
}

export class AotCompiledBinaryError extends Error {
  readonly binaryPath: string;
  readonly javaScriptModuleCount: number;

  constructor(binaryPath: string, javaScriptModuleCount: number) {
    super(
      `${binaryPath} is an ahead-of-time compiled Claude Code build: its ` +
        `${javaScriptModuleCount} JavaScript module records are all empty, so ` +
        `there is no JavaScript for tweakcc to read or patch. Patching needs a ` +
        `build that embeds its JavaScript source.`
    );
    this.name = 'AotCompiledBinaryError';
    this.binaryPath = binaryPath;
    this.javaScriptModuleCount = javaScriptModuleCount;
  }
}
