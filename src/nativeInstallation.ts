/**
 * Utilities for extracting and repacking native installation binaries.
 */

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { execSync } from 'node:child_process';
import LIEF from 'node-lief';
import { isDebug, debug } from './utils';

// ============================================================================
// Nix binary wrapper detection
// ============================================================================

/**
 * Maximum file size for a Nix binary wrapper. These are tiny compiled C
 * programs (~5-20KB). Anything larger is definitely not a wrapper.
 */
const NIX_WRAPPER_MAX_SIZE = 200_000;

/**
 * Detects whether a binary is a Nix `makeBinaryWrapper` output and, if so,
 * extracts the path to the real wrapped executable.
 *
 * Nix's `makeBinaryWrapper` generates a small C program that:
 *   1. Manipulates the environment (setenv/unsetenv/putenv)
 *   2. Calls `execv("/nix/store/.../real-binary", argv)`
 *
 * The wrapper always embeds a DOCSTRING in `.rodata` (ELF) or `__cstring`
 * (Mach-O) containing the literal `makeCWrapper` invocation, whose first
 * argument is the real executable path. This is a contractual part of the
 * wrapper format (used by `makeBinaryWrapper.extractCmd`).
 *
 * Detection strategy:
 *   1. Size gate: wrappers are tiny (<200KB), real Bun binaries are multi-MB
 *   2. Symbol gate: wrappers import `execv`, real Bun apps do not
 *   3. Parse the DOCSTRING: `makeCWrapper '/nix/store/.../real-binary' ...`
 *   4. Fallback: find `/nix/store/` paths with `/bin/` in `.rodata`
 *
 * @returns The path to the real wrapped executable, or null if not a wrapper.
 */
export function resolveNixBinaryWrapper(binaryPath: string): string | null {
  try {
    // Gate 1: file size — wrappers are tiny
    const stat = fs.statSync(binaryPath);
    if (stat.size > NIX_WRAPPER_MAX_SIZE) {
      return null;
    }

    LIEF.logging.disable();
    const binary = LIEF.parse(binaryPath);

    // Gate 2: must import execv — the hallmark of a makeBinaryWrapper
    const symbols = binary.symbols();
    const hasExecv = symbols.some(sym => {
      const name = sym.name;
      return name === 'execv' || name === '_execv';
    });

    if (!hasExecv) {
      debug(
        'resolveNixBinaryWrapper: no execv import found, not a Nix wrapper'
      );
      return null;
    }

    debug(
      'resolveNixBinaryWrapper: execv import found, checking for Nix wrapper DOCSTRING'
    );

    // Extract string data from .rodata (ELF) or __TEXT,__cstring (Mach-O)
    let rawBytes: Buffer | null = null;

    if (binary.format === 'ELF') {
      const rodata = binary.sections().find(s => s.name === '.rodata');
      if (rodata) {
        rawBytes = rodata.content;
      }
    } else if (binary.format === 'MachO') {
      const machoBinary = binary as LIEF.MachO.Binary;
      const textSeg = machoBinary.getSegment('__TEXT');
      if (textSeg) {
        const cstring = textSeg.getSection('__cstring');
        if (cstring) {
          rawBytes = cstring.content;
        }
      }
    }

    if (!rawBytes || rawBytes.length === 0) {
      debug('resolveNixBinaryWrapper: could not read string section');
      return null;
    }

    const text = rawBytes.toString('utf-8');

    // Strategy 1: parse the DOCSTRING
    // makeBinaryWrapper always embeds: makeCWrapper '/nix/store/.../real' ...
    const docstringMatch = text.match(/makeCWrapper\s+'(\/nix\/store\/[^']+)'/);
    if (docstringMatch) {
      const resolvedPath = docstringMatch[1];
      debug(
        `resolveNixBinaryWrapper: found wrapped executable via DOCSTRING: ${resolvedPath}`
      );
      return resolvedPath;
    }

    // Also handle unquoted (shouldn't happen but defensive)
    const unquotedMatch = text.match(/makeCWrapper\s+(\/nix\/store\/\S+)/);
    if (unquotedMatch) {
      const resolvedPath = unquotedMatch[1];
      debug(
        `resolveNixBinaryWrapper: found wrapped executable via unquoted DOCSTRING: ${resolvedPath}`
      );
      return resolvedPath;
    }

    // Strategy 2: find /nix/store/ paths in the string table
    // The execv target is the one that points to an executable (contains /bin/)
    // as opposed to env var values (--prefix PATH) which point to directories.
    const nixPaths = text.match(/\/nix\/store\/[^\0\n\r]+/g);
    if (nixPaths) {
      for (const p of nixPaths) {
        if (p.includes('/bin/')) {
          debug(
            `resolveNixBinaryWrapper: found wrapped executable via /bin/ heuristic: ${p}`
          );
          return p;
        }
      }
    }

    debug('resolveNixBinaryWrapper: has execv but no Nix store paths found');
    return null;
  } catch (error) {
    debug('resolveNixBinaryWrapper: error during detection:', error);
    return null;
  }
}

/**
 * Constants for Bun trailer and serialized layout sizes.
 *
 * Bun data layout (normalized across formats) is:
 * [data...][OFFSETS struct][BUN_TRAILER]
 *
 * Where OFFSETS struct (SIZEOF_OFFSETS bytes) is:
 * - byteCount:   u64  (total size of [data][OFFSETS][BUN_TRAILER])
 * - modulesPtr:  { u32 offset, u32 length } into [data...] for modules table
 * - entryPointId: u32
 * - compileExecArgvPtr: { u32 offset, u32 length }
 * - flags: u32
 */
const BUN_TRAILER = Buffer.from('\n---- Bun! ----\n');

// Size constants for binary structures
const SIZEOF_OFFSETS = 32;
const SIZEOF_STRING_POINTER = 8;
// Module struct sizes vary by Bun version:
// - Old format (pre-ESM bytecode, before Bun ~1.3.7): 4 StringPointers + 4 u8s = 36 bytes
// - New format (ESM bytecode, Bun ~1.3.7+): 6 StringPointers + 4 u8s = 52 bytes
const SIZEOF_MODULE_OLD: NativeBunModuleRecordSize = 36;
const SIZEOF_MODULE_NEW: NativeBunModuleRecordSize = 52;
// Offsets flag 1 << 13 (Bun HAS_LINKED_BYTECODE_PAYLOAD): every module's bytecode
// is a cache entry in one linked payload and runs from that entry to the payload's
// end; entries refer to the ones before them (oven-sh/bun StandaloneModuleGraph).
const LINKED_BYTECODE_PAYLOAD = 1 << 13;

// Types
interface StringPointer {
  offset: number;
  length: number;
}

interface BunOffsets {
  byteCount: bigint | number;
  modulesPtr: StringPointer;
  entryPointId: number;
  compileExecArgvPtr: StringPointer;
  flags: number;
}

interface BunModule {
  name: StringPointer;
  contents: StringPointer;
  sourcemap: StringPointer;
  bytecode: StringPointer;
  moduleInfo: StringPointer;
  bytecodeOriginPath: StringPointer;
  encoding: number;
  loader: number;
  moduleFormat: number;
  side: number;
}

export interface NativeBunModule {
  index: number;
  name: string;
  contents: Buffer;
  sourcemap: Buffer;
  bytecode: Buffer;
  bytecodeOffset?: number;
  moduleInfo: Buffer;
  bytecodeOriginPath: Buffer;
  encoding: number;
  loader: number;
  moduleFormat: number;
  side: number;
  isEntryPoint: boolean;
}

export type NativeBunModuleRecordSize = 36 | 52;

export interface NativeBunGraph {
  modules: NativeBunModule[];
  entryPointIndex: number;
  flags: number;
  compileExecArgv: Buffer;
  moduleRecordSize: NativeBunModuleRecordSize;
  originalPayload?: Buffer;
}

interface BunData {
  bunOffsets: BunOffsets;
  bunData: Buffer;
  /** Header size used in section format: 4 for old format (Bun < 1.3.4), 8 for new format. Only for Mach-O and PE. */
  sectionHeaderSize?: number;
  /** Detected module struct size: SIZEOF_MODULE_OLD (36) or SIZEOF_MODULE_NEW (52). */
  moduleStructSize: number;
}

/** An embedded module's stable table identity and unmodified source bytes. */
export interface ExtractedBunModule {
  index: number;
  name: string;
  contents: Buffer;
  loader: number;
  moduleFormat: number;
  encoding: number;
  side: number;
  isEntrypoint: boolean;
  isJavaScript: boolean;
}

/** Read-only module view; retain the source digest when preparing replacements. */
export interface ExtractedBunCorpus {
  sourceSha256: string;
  moduleStructSize: 36 | 52;
  entryPointId: number;
  modules: ExtractedBunModule[];
}

/**
 * One explicit source replacement. Both index and full embedded name must match;
 * basenames are not unique in a compiled graph. Contents must be UTF-8 JavaScript.
 */
export interface BunModuleReplacement {
  index: number;
  name: string;
  contents: Buffer;
}

/**
 * Replacements prepared against one exact executable. The digest rejects stale
 * work if the installation updated between extraction and repacking.
 */
export interface BunModuleReplacements {
  sourceSha256: string;
  modules: readonly BunModuleReplacement[];
}

/**
 * Read a StringPointer slice from given buffer.
 */
function getStringPointerContent(
  buffer: Buffer,
  stringPointer: StringPointer
): Buffer {
  const { offset, length } = stringPointer;
  const end = offset + length;
  // Buffer.subarray silently truncates invalid pointers. A repacker must reject
  // corruption rather than rebuild a seemingly valid graph from truncated data.
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    end < offset ||
    end > buffer.length
  ) {
    throw new Error(
      `Bun string pointer is out of bounds: offset=${offset}, length=${length}, buffer=${buffer.length}`
    );
  }
  return buffer.subarray(offset, end);
}

function parseStringPointer(buffer: Buffer, offset: number): StringPointer {
  return {
    offset: buffer.readUInt32LE(offset),
    length: buffer.readUInt32LE(offset + 4),
  };
}

/**
 * True if the module represents the native claude entrypoint.
 */
function isClaudeModule(moduleName: string): boolean {
  return (
    moduleName.endsWith('/claude') ||
    moduleName === 'claude' ||
    moduleName.endsWith('/cli') ||
    moduleName === 'cli' ||
    moduleName.endsWith('/claude.exe') ||
    moduleName === 'claude.exe' ||
    moduleName.endsWith('/src/entrypoints/cli.js') ||
    moduleName === 'src/entrypoints/cli.js' ||
    // Claude Code >= 2.1.229 names the entry module `cli` with no extension
    // (`/$bunfs/root/cli` on POSIX, `B:/~BUN/root/cli` on Windows).
    moduleName.endsWith('/cli') ||
    moduleName === 'cli'
  );
}

/**
 * Detects 36- or 52-byte records from a bounded module table. Throws if neither
 * layout is structurally valid or both are valid; never guesses for a writer.
 */
export function detectModuleStructSize(
  bunData: Buffer,
  modulesPtr: StringPointer
): 36 | 52 {
  const records = getStringPointerContent(bunData, modulesPtr);
  // 468 bytes fits both widths. Validate names and every payload pointer so a
  // legacy table cannot be mistaken for the newer format merely by its length.
  const candidates = [SIZEOF_MODULE_NEW, SIZEOF_MODULE_OLD].filter(size => {
    if (!records.length || records.length % size !== 0) return false;
    try {
      for (let offset = 0; offset < records.length; offset += size) {
        const module = parseCompiledModuleGraphFile(records, offset, size);
        const name = getStringPointerContent(bunData, module.name);
        if (!name.length || name.includes(0) || !isUtf8(name)) return false;
        for (const pointer of [
          module.contents,
          module.sourcemap,
          module.bytecode,
          module.moduleInfo,
          module.bytecodeOriginPath,
        ]) {
          getStringPointerContent(bunData, pointer);
        }
      }
      return true;
    } catch {
      return false;
    }
  });
  if (candidates.length !== 1) {
    throw new Error(
      `Invalid or ambiguous Bun module record layout: ${records.length} bytes, ${candidates.length} valid layouts`
    );
  }
  return candidates[0] as 36 | 52;
}

/**
 * Iterates over modules in the Bun data and calls visitor for each.
 * Handles all module parsing and iteration logic in one place.
 */
function mapModules<T>(
  bunData: Buffer,
  bunOffsets: BunOffsets,
  moduleStructSize: number,
  visitor: (
    module: BunModule,
    moduleName: string,
    index: number
  ) => T | undefined
): T | undefined {
  const modulesListBytes = getStringPointerContent(
    bunData,
    bunOffsets.modulesPtr
  );
  const modulesListCount = Math.floor(
    modulesListBytes.length / moduleStructSize
  );

  for (let i = 0; i < modulesListCount; i++) {
    const offset = i * moduleStructSize;
    const module = parseCompiledModuleGraphFile(
      modulesListBytes,
      offset,
      moduleStructSize
    );
    const moduleName = getStringPointerContent(bunData, module.name).toString(
      'utf-8'
    );

    const result = visitor(module, moduleName, i);
    if (result !== undefined) {
      return result;
    }
  }

  return undefined;
}

function parseOffsets(buffer: Buffer): BunOffsets {
  let pos = 0;
  const byteCount = buffer.readBigUInt64LE(pos);
  pos += 8;
  const modulesPtr = parseStringPointer(buffer, pos);
  pos += 8;
  const entryPointId = buffer.readUInt32LE(pos);
  pos += 4;
  const compileExecArgvPtr = parseStringPointer(buffer, pos);
  pos += 8;
  const flags = buffer.readUInt32LE(pos);

  return { byteCount, modulesPtr, entryPointId, compileExecArgvPtr, flags };
}

function parseCompiledModuleGraphFile(
  buffer: Buffer,
  offset: number,
  moduleStructSize: number
): BunModule {
  let pos = offset;
  const name = parseStringPointer(buffer, pos);
  pos += 8;
  const contents = parseStringPointer(buffer, pos);
  pos += 8;
  const sourcemap = parseStringPointer(buffer, pos);
  pos += 8;
  const bytecode = parseStringPointer(buffer, pos);
  pos += 8;

  let moduleInfo: StringPointer;
  let bytecodeOriginPath: StringPointer;
  if (moduleStructSize === SIZEOF_MODULE_NEW) {
    moduleInfo = parseStringPointer(buffer, pos);
    pos += 8;
    bytecodeOriginPath = parseStringPointer(buffer, pos);
    pos += 8;
  } else {
    moduleInfo = { offset: 0, length: 0 };
    bytecodeOriginPath = { offset: 0, length: 0 };
  }

  const encoding = buffer.readUInt8(pos);
  pos += 1;
  const loader = buffer.readUInt8(pos);
  pos += 1;
  const moduleFormat = buffer.readUInt8(pos);
  pos += 1;
  const side = buffer.readUInt8(pos);

  return {
    name,
    contents,
    sourcemap,
    bytecode,
    moduleInfo,
    bytecodeOriginPath,
    encoding,
    loader,
    moduleFormat,
    side,
  };
}

/**
 * Parses Bun data blob that contains: [data][offsets][trailer]
 * This is the common structure across all formats after extraction.
 */
function parseBunDataBlob(bunDataContent: Buffer): {
  bunOffsets: BunOffsets;
  bunData: Buffer;
  moduleStructSize: NativeBunModuleRecordSize;
} {
  if (bunDataContent.length < SIZEOF_OFFSETS + BUN_TRAILER.length) {
    throw new Error('BUN data is too small to contain trailer and offsets');
  }

  // Verify trailer
  const trailerStart = bunDataContent.length - BUN_TRAILER.length;
  const trailerBytes = bunDataContent.subarray(trailerStart);

  debug(`parseBunDataBlob: Expected trailer: ${BUN_TRAILER.toString('hex')}`);
  debug(`parseBunDataBlob: Got trailer: ${trailerBytes.toString('hex')}`);

  if (!trailerBytes.equals(BUN_TRAILER)) {
    debug(`Expected: ${BUN_TRAILER.toString('hex')}`);
    debug(`Got: ${trailerBytes.toString('hex')}`);
    throw new Error('BUN trailer bytes do not match trailer');
  }

  // Parse Offsets structure
  const offsetsStart =
    bunDataContent.length - SIZEOF_OFFSETS - BUN_TRAILER.length;
  const offsetsBytes = bunDataContent.subarray(
    offsetsStart,
    offsetsStart + SIZEOF_OFFSETS
  );
  const bunOffsets = parseOffsets(offsetsBytes);
  const moduleStructSize = detectModuleStructSize(
    bunDataContent,
    bunOffsets.modulesPtr
  );

  return {
    bunOffsets,
    bunData: bunDataContent,
    moduleStructSize,
  };
}

const assertPointerInBounds = (
  pointer: StringPointer,
  payloadLength: number,
  label: string
): void => {
  if (
    pointer.offset < 0 ||
    pointer.length < 0 ||
    pointer.offset > payloadLength ||
    pointer.length > payloadLength - pointer.offset
  ) {
    throw new Error(`${label} pointer is outside the Bun graph payload`);
  }
};

export const parseNativeBunGraphPayload = (payload: Buffer): NativeBunGraph => {
  // Module fields are views into one private copy of the payload. Since Claude
  // Code 2.1.310, every module's bytecode pointer runs to the end of a shared
  // bytecode slab, so copying each field would allocate ~220GB.
  const originalPayload = Buffer.from(payload);
  const { bunOffsets, bunData, moduleStructSize } =
    parseBunDataBlob(originalPayload);
  assertPointerInBounds(bunOffsets.modulesPtr, bunData.length, 'Modules');
  assertPointerInBounds(
    bunOffsets.compileExecArgvPtr,
    bunData.length,
    'compileExecArgv'
  );
  if (bunOffsets.modulesPtr.length % moduleStructSize !== 0) {
    throw new Error('Bun module table length is not record-aligned');
  }
  const table = getStringPointerContent(bunData, bunOffsets.modulesPtr);
  const count = table.length / moduleStructSize;
  if (bunOffsets.entryPointId >= count) {
    throw new Error('Bun entrypoint index is outside the module table');
  }
  const names = new Set<string>();
  const modules: NativeBunModule[] = [];
  for (let index = 0; index < count; index++) {
    const module = parseCompiledModuleGraphFile(
      table,
      index * moduleStructSize,
      moduleStructSize
    );
    for (const [field, pointer] of Object.entries({
      name: module.name,
      contents: module.contents,
      sourcemap: module.sourcemap,
      bytecode: module.bytecode,
      moduleInfo: module.moduleInfo,
      bytecodeOriginPath: module.bytecodeOriginPath,
    })) {
      assertPointerInBounds(
        pointer,
        bunData.length,
        `Module ${index} ${field}`
      );
    }
    const name = getStringPointerContent(bunData, module.name).toString('utf8');
    if (!name || names.has(name)) {
      throw new Error(`Duplicate or empty Bun module name: ${name}`);
    }
    names.add(name);
    modules.push({
      index,
      name,
      contents: getStringPointerContent(bunData, module.contents),
      sourcemap: getStringPointerContent(bunData, module.sourcemap),
      bytecode: getStringPointerContent(bunData, module.bytecode),
      bytecodeOffset: module.bytecode.offset,
      moduleInfo: getStringPointerContent(bunData, module.moduleInfo),
      bytecodeOriginPath: getStringPointerContent(
        bunData,
        module.bytecodeOriginPath
      ),
      encoding: module.encoding,
      loader: module.loader,
      moduleFormat: module.moduleFormat,
      side: module.side,
      isEntryPoint: index === bunOffsets.entryPointId,
    });
  }
  return {
    modules,
    entryPointIndex: bunOffsets.entryPointId,
    flags: bunOffsets.flags,
    moduleRecordSize: moduleStructSize,
    originalPayload,
    compileExecArgv: getStringPointerContent(
      bunData,
      bunOffsets.compileExecArgvPtr
    ),
  };
};

const appendGraphField = (
  chunks: Buffer[],
  currentLength: { value: number },
  value: Buffer,
  options: { bytecode?: boolean } = {}
): StringPointer => {
  if (value.length === 0) return { offset: 0, length: 0 };
  if (options.bytecode) {
    const remainder = currentLength.value % 128;
    const padding = (120 - remainder + 128) % 128;
    if (padding > 0) {
      chunks.push(Buffer.alloc(padding));
      currentLength.value += padding;
    }
  }
  const pointer = { offset: currentLength.value, length: value.length };
  chunks.push(value, Buffer.from([0]));
  currentLength.value += value.length + 1;
  return pointer;
};

/**
 * Returns the bytes covered by `regions` but by none of `excluded`, as sorted,
 * disjoint, merged regions.
 */
const subtractRegions = (
  regions: readonly StringPointer[],
  excluded: readonly StringPointer[]
): StringPointer[] => {
  const merge = (input: readonly StringPointer[]) => {
    const merged: Array<{ start: number; end: number }> = [];
    for (const { offset, length } of [...input]
      .filter(region => region.length > 0)
      .sort((a, b) => a.offset - b.offset)) {
      const last = merged[merged.length - 1];
      if (last && offset <= last.end) {
        last.end = Math.max(last.end, offset + length);
      } else {
        merged.push({ start: offset, end: offset + length });
      }
    }
    return merged;
  };
  const holes = merge(excluded);
  const result: StringPointer[] = [];
  let h = 0;
  for (const { start, end } of merge(regions)) {
    let cursor = start;
    while (h < holes.length && holes[h].end <= cursor) h++;
    for (let i = h; i < holes.length && holes[i].start < end; i++) {
      if (holes[i].start > cursor) {
        result.push({ offset: cursor, length: holes[i].start - cursor });
      }
      cursor = Math.max(cursor, holes[i].end);
    }
    if (cursor < end) result.push({ offset: cursor, length: end - cursor });
  }
  return result;
};

// Offsets flag 1 << 11 (Bun HAS_PRELINKED_MODULE_GRAPH): after the startup
// module count and the module-info string table pointer, a StringPointer to
// the pre-resolved module graph (JSC::PrelinkedModuleGraph, "PLMG" version 2)
// and a u32 count with the file index of every graph module
// (oven-sh/bun StandaloneModuleGraph.rs, Flags::HAS_PRELINKED_MODULE_GRAPH).
// The graph is the JSC module record of those files: has_module_info is true
// for them even with an empty module_info body (has_module_info is
// `!module_info.is_empty() || prelinked_index != u32::MAX`), and the loader
// builds their records from the graph without parsing the source
// (`prelinkedGraphFor` / `Bun__createPrelinkedModuleRecordForPipeline` in
// src/jsc/bindings/ZigGlobalObject.cpp; JSC PrelinkedModuleGraph.h). Clearing a
// rewritten module's module_info therefore leaves its pre-patch export set
// live. Detach instead: drop its graph entry and renumber, so the loader parses
// the new source and every edge into it falls back to resolution by name
// (`ResolutionKind::Unresolved`; AbstractModuleRecord::prelinkedResolution).
// A cached import or re-export resolution that merely passes through the
// rewritten module (A imports x from B, B re-exports x from C, the edge in A
// points at C as a Binding) is dropped too, or the loader keeps using C's
// record and never sees B's new source.
const PRELINKED_MODULE_GRAPH = 1 << 11;
const PRELINKED_GRAPH_MAGIC = 0x474d4c50; // "PLMG"
const PRELINKED_GRAPH_VERSION = 2;
const PRELINKED_NO_MODULE = 0xffffffff;
const PRELINKED_STAR_NAMESPACE = 0xfffffffe; // PrelinkedModuleGraph::starNamespaceSid
const PRELINKED_MODULE_WORDS = 10;
const PRELINKED_EDGE_WORDS = 6;

interface PrelinkedGraphRecord {
  blobOffset: number;
  length: number;
  /**
   * Start of the graph module index -> file index table in the bun data. The
   * table keeps its physical capacity (the u32 count before it); the blob
   * header's module count is the live part and shrinks on every detach.
   */
  tableOffset: number;
}

/** Locates and validates the embedded prelinked module graph record, if any. */
function findPrelinkedGraphRecord(
  bunData: Buffer,
  bunOffsets: BunOffsets,
  moduleStructSize: number
): PrelinkedGraphRecord | null {
  if (!(bunOffsets.flags & PRELINKED_MODULE_GRAPH)) return null;
  const offsetsStart = bunData.length - SIZEOF_OFFSETS - BUN_TRAILER.length;
  const fileCount = bunOffsets.modulesPtr.length / moduleStructSize;
  if (!Number.isInteger(fileCount) || fileCount <= 0) return null;
  let at = bunOffsets.modulesPtr.offset + bunOffsets.modulesPtr.length;
  if (bunOffsets.flags & (1 << 5)) at += fileCount * 4;
  if (bunOffsets.flags & (1 << 6)) {
    if (at + 4 > offsetsStart) return null;
    at += 4 + bunData.readUInt32LE(at) * 3 * 4;
  }
  if (bunOffsets.flags & (1 << 7)) at += 8;
  if (bunOffsets.flags & (1 << 8)) at += 4;
  if (bunOffsets.flags & (1 << 9)) at += 8;
  if (at + 12 > offsetsStart) return null;
  const blobOffset = bunData.readUInt32LE(at);
  const length = bunData.readUInt32LE(at + 4);
  const count = bunData.readUInt32LE(at + 8);
  const tableOffset = at + 12;
  if (length < 16 * 4 || blobOffset + length > offsetsStart) return null;
  if (tableOffset + count * 4 > offsetsStart) return null;
  const blob = bunData.subarray(blobOffset, blobOffset + length);
  if (blob.readUInt32LE(0) !== PRELINKED_GRAPH_MAGIC) return null;
  if (blob.readUInt32LE(4) !== PRELINKED_GRAPH_VERSION) return null;
  // The blob header counts the live graph modules; the table keeps its physical
  // capacity after a detach, so the live count may only be smaller.
  if (blob.readUInt32LE(12) > count) return null;
  const modulesOffset = blob.readUInt32LE(32);
  const requestsOffset = blob.readUInt32LE(36);
  const importsOffset = blob.readUInt32LE(40);
  const exportsOffset = blob.readUInt32LE(44);
  const starExportsOffset = blob.readUInt32LE(48);
  if (
    modulesOffset + count * PRELINKED_MODULE_WORDS * 4 > length ||
    requestsOffset + blob.readUInt32LE(16) * 4 * 4 > length ||
    importsOffset + blob.readUInt32LE(20) * PRELINKED_EDGE_WORDS * 4 > length ||
    exportsOffset + blob.readUInt32LE(24) * PRELINKED_EDGE_WORDS * 4 > length ||
    starExportsOffset + blob.readUInt32LE(28) * 4 > length
  ) {
    return null;
  }
  for (let i = 0; i < count; i++) {
    if (bunData.readUInt32LE(tableOffset + i * 4) >= fileCount) return null;
  }
  return { blobOffset, length, tableOffset };
}

/**
 * Removes the graph entries of `changed` files in place and renumbers every
 * graph module reference either onto the next module (index - 1) or, for an
 * edge into a detached module, onto resolution by name. The blob keeps its
 * length: module records move down one slot, the last slot is cleared, and the
 * index table's freed tail is filled with `spare`, a file no graph module
 * stands for (`prelinked_index >= moduleCount` simply reads as "parse it"), or,
 * when no non-JavaScript file is left for that, with the detached files.
 * Bun reads each file's last table entry, so a detached file at the tail is
 * past the live module count and gets parsed.
 *
 * The blob header's module count is the live count; the table may hold more
 * entries than that (an earlier detach left its tail), so a graph this function
 * already shortened can be detached again.
 *
 * An import or re-export whose lookup runs through a detached module loses its
 * cached resolution too, wherever the binding ends up, and is resolved by name.
 * Returns false when no changed file is a graph module.
 */
function detachPrelinkedGraphModules(
  buffer: Buffer,
  record: PrelinkedGraphRecord,
  changed: ReadonlySet<number>,
  loaders: readonly number[],
  fileCount: number
): boolean {
  const blob = buffer.subarray(
    record.blobOffset,
    record.blobOffset + record.length
  );
  const moduleCount = blob.readUInt32LE(12);
  const requestsOffset = blob.readUInt32LE(36);
  const requestCount = blob.readUInt32LE(16);
  const importsOffset = blob.readUInt32LE(40);
  const importCount = blob.readUInt32LE(20);
  const exportsOffset = blob.readUInt32LE(44);
  const exportCount = blob.readUInt32LE(24);
  const starExportsOffset = blob.readUInt32LE(48);
  const starExportCount = blob.readUInt32LE(28);
  const modulesOffset = blob.readUInt32LE(32);
  const detached: number[] = [];
  for (let i = 0; i < moduleCount; i++) {
    if (changed.has(buffer.readUInt32LE(record.tableOffset + i * 4)))
      detached.push(i);
  }
  if (!detached.length) return false;

  // The tail entry stands for no graph module: pick a non-JavaScript file, so
  // no ESM path ever asks for its record, preferring one the graph does not
  // name.
  const inTable = new Set<number>();
  for (let i = 0; i < moduleCount; i++)
    inTable.add(buffer.readUInt32LE(record.tableOffset + i * 4));
  let spare = -1;
  for (let file = 0; file < fileCount; file++) {
    if (!inTable.has(file) && loaders[file] !== 1) {
      spare = file;
      break;
    }
  }
  if (spare < 0) {
    for (let file = 0; file < fileCount; file++) {
      if (!changed.has(file) && loaders[file] !== 1) {
        spare = file;
        break;
      }
    }
  }
  // The files being detached, in table order, for the tail slots when no spare
  // exists. A file taken from the table would keep a live entry in front of its
  // tail copy; a detached file has none left.
  const detachedFiles = detached.map(at =>
    buffer.readUInt32LE(record.tableOffset + at * 4)
  );

  const moduleBytes = PRELINKED_MODULE_WORDS * 4;
  const edgeBytes = PRELINKED_EDGE_WORDS * 4;
  const renumber = (at: number, moduleIndex: number): number =>
    moduleIndex > at ? moduleIndex - 1 : moduleIndex;

  // Module record words: firstRequest (2), requestCount (3), firstImport (4),
  // importCount (5), firstExport (6), exportCount (7), firstStarExport (8),
  // starExportCount (9).
  const moduleWord = (moduleIndex: number, word: number): number =>
    blob.readUInt32LE(modulesOffset + moduleIndex * moduleBytes + word * 4);
  // The module a module-relative request index names, or no module.
  const requestedModule = (moduleIndex: number, request: number): number => {
    if (request >= moduleWord(moduleIndex, 3)) return PRELINKED_NO_MODULE;
    const at = moduleWord(moduleIndex, 2) + request;
    if (at >= requestCount) return PRELINKED_NO_MODULE;
    return blob.readUInt32LE(requestsOffset + at * 16 + 4);
  };
  const detachedModules = new Set(detached);
  // Whether resolving `name` on `moduleIndex` can reach a detached module: the
  // module itself, or the module an indirect export of that name or a star
  // export forwards to, followed transitively. A Local export ends the walk.
  const reachesDetached = (
    moduleIndex: number,
    name: number,
    seen: Set<string>
  ): boolean => {
    if (moduleIndex === PRELINKED_NO_MODULE || moduleIndex >= moduleCount)
      return false;
    if (detachedModules.has(moduleIndex)) return true;
    const key = `${moduleIndex}:${name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const firstExport = moduleWord(moduleIndex, 6);
    const moduleExportCount = moduleWord(moduleIndex, 7);
    for (let i = firstExport; i < firstExport + moduleExportCount; i++) {
      if (i >= exportCount) break;
      const base = exportsOffset + i * edgeBytes;
      if (blob.readUInt32LE(base) !== name) continue;
      const bits = blob.readUInt32LE(base + 8);
      const kind = bits & 0xff;
      if (kind === 0) return false; // Local
      const target = requestedModule(moduleIndex, bits >>> 16);
      const forwarded = blob.readUInt32LE(base + 4);
      // `export * as ns from` forwards the target's namespace, not a name.
      if (kind === 2 || forwarded === PRELINKED_STAR_NAMESPACE)
        return detachedModules.has(target);
      return reachesDetached(target, forwarded, seen);
    }
    const firstStar = moduleWord(moduleIndex, 8);
    const moduleStarCount = moduleWord(moduleIndex, 9);
    for (let i = firstStar; i < firstStar + moduleStarCount; i++) {
      if (i >= starExportCount) break;
      const request = blob.readUInt32LE(starExportsOffset + i * 4);
      if (reachesDetached(requestedModule(moduleIndex, request), name, seen))
        return true;
    }
    return false;
  };
  // ResolutionKind::Unresolved keeps the kind and request bits and makes the
  // runtime resolve the import name on the target by name.
  const unresolve = (base: number) => {
    const bits = blob.readUInt32LE(base + 8);
    blob.writeUInt32LE((bits & 0xffff00ff) >>> 0, base + 8);
    blob.writeUInt32LE(PRELINKED_NO_MODULE, base + 16);
    blob.writeUInt32LE(0, base + 20);
  };
  // The cached resolution of an edge is only as good as every module the
  // lookup passed through. Walk each live module's single imports and indirect
  // or namespace re-exports (a Local export is never resolved through the
  // cache) before any index moves.
  for (let moduleIndex = 0; moduleIndex < moduleCount; moduleIndex++) {
    if (detachedModules.has(moduleIndex)) continue;
    const firstImport = moduleWord(moduleIndex, 4);
    for (
      let i = firstImport;
      i < firstImport + moduleWord(moduleIndex, 5);
      i++
    ) {
      if (i >= importCount) break;
      const base = importsOffset + i * edgeBytes;
      const bits = blob.readUInt32LE(base + 8);
      const target = requestedModule(moduleIndex, bits >>> 16);
      const stale =
        (bits & 0xff) >= 2 // namespace import: only the requested module counts
          ? detachedModules.has(target)
          : reachesDetached(target, blob.readUInt32LE(base + 4), new Set());
      if (stale) unresolve(base);
    }
    const firstExport = moduleWord(moduleIndex, 6);
    for (
      let i = firstExport;
      i < firstExport + moduleWord(moduleIndex, 7);
      i++
    ) {
      if (i >= exportCount) break;
      const base = exportsOffset + i * edgeBytes;
      const bits = blob.readUInt32LE(base + 8);
      const kind = bits & 0xff;
      if (kind === 0) continue;
      const target = requestedModule(moduleIndex, bits >>> 16);
      const forwarded = blob.readUInt32LE(base + 4);
      const stale =
        kind === 2 || forwarded === PRELINKED_STAR_NAMESPACE
          ? detachedModules.has(target)
          : reachesDetached(target, forwarded, new Set());
      if (stale) unresolve(base);
    }
  }

  for (const at of [...detached].reverse()) {
    for (let i = 0; i < requestCount; i++) {
      const field = requestsOffset + i * 16 + 4;
      const moduleIndex = blob.readUInt32LE(field);
      if (moduleIndex === PRELINKED_NO_MODULE) continue;
      blob.writeUInt32LE(
        moduleIndex === at ? PRELINKED_NO_MODULE : renumber(at, moduleIndex),
        field
      );
    }
    for (let i = 0; i < importCount + exportCount; i++) {
      const base =
        i < importCount
          ? importsOffset + i * edgeBytes
          : exportsOffset + (i - importCount) * edgeBytes;
      const field = base + 16;
      const moduleIndex = blob.readUInt32LE(field);
      if (moduleIndex === PRELINKED_NO_MODULE) continue;
      if (moduleIndex === at) {
        unresolve(base);
      } else {
        blob.writeUInt32LE(renumber(at, moduleIndex), field);
      }
    }
    blob.copyWithin(
      modulesOffset + at * moduleBytes,
      modulesOffset + (at + 1) * moduleBytes,
      modulesOffset + moduleCount * moduleBytes
    );
    blob.fill(
      0,
      modulesOffset + (moduleCount - 1) * moduleBytes,
      modulesOffset + moduleCount * moduleBytes
    );
    buffer.copyWithin(
      record.tableOffset + at * 4,
      record.tableOffset + (at + 1) * 4,
      record.tableOffset + moduleCount * 4
    );
  }

  const remaining = moduleCount - detached.length;
  buffer.writeUInt32LE(remaining, record.blobOffset + 12);
  for (let i = 0; i < detached.length; i++)
    buffer.writeUInt32LE(
      spare >= 0 ? spare : detachedFiles[i],
      record.tableOffset + (remaining + i) * 4
    );

  // Every remaining reference has to fit the shortened module list.
  for (let i = 0; i < requestCount; i++) {
    const moduleIndex = blob.readUInt32LE(requestsOffset + i * 16 + 4);
    if (moduleIndex !== PRELINKED_NO_MODULE && moduleIndex >= remaining)
      throw new Error('Bun prelinked request index survived detachment');
  }
  for (let i = 0; i < importCount + exportCount; i++) {
    const field =
      (i < importCount
        ? importsOffset + i * edgeBytes
        : exportsOffset + (i - importCount) * edgeBytes) + 16;
    const moduleIndex = blob.readUInt32LE(field);
    if (moduleIndex !== PRELINKED_NO_MODULE && moduleIndex >= remaining)
      throw new Error('Bun prelinked edge index survived detachment');
  }
  return true;
}

function serializePreservingNativeBunGraphPayload(
  graph: NativeBunGraph,
  replacements: ReadonlyMap<string, Buffer>
): Buffer {
  const originalPayload = graph.originalPayload!;
  const { bunOffsets, bunData, moduleStructSize } =
    parseBunDataBlob(originalPayload);
  let output = Buffer.from(originalPayload);
  const tableOffset = bunOffsets.modulesPtr.offset;
  // A rewritten module must leave the pre-resolved graph, or the loader keeps
  // building its record, and its imports and exports, from the patch-before
  // graph (see findPrelinkedGraphRecord).
  const graphChanged = new Set<number>();
  graph.modules.forEach((module, index) => {
    if (replacements.has(module.name)) graphChanged.add(index);
  });
  const prelinkedRecord = findPrelinkedGraphRecord(
    output,
    bunOffsets,
    moduleStructSize
  );
  if (prelinkedRecord) {
    detachPrelinkedGraphModules(
      output,
      prelinkedRecord,
      graphChanged,
      graph.modules.map(module => module.loader),
      bunOffsets.modulesPtr.length / moduleStructSize
    );
  }
  // Flag bit 4: module sources form one contiguous run (Bun may drop those
  // pages once bytecode is loaded). Bit 5: a u32 source-hash table follows
  // the module table (oven-sh/bun StandaloneModuleGraph).
  const CONTIGUOUS_SOURCES = 1 << 4;
  const SOURCE_HASHES = 1 << 5;
  let flags = bunOffsets.flags;
  const overflow: Array<{ index: number; replacement: Buffer }> = [];

  // Invalidate everything derived from the old source: sourcemap, bytecode,
  // moduleInfo, bytecodeOriginPath and the cached source hash. Bun's module
  // loader otherwise reuses stale imports/exports even after a cache miss.
  const invalidateDerived = (buffer: Buffer, index: number) => {
    const record = tableOffset + index * moduleStructSize;
    buffer.fill(
      0,
      record + 16,
      record + (moduleStructSize === SIZEOF_MODULE_NEW ? 48 : 32)
    );
    // Replacement sources are UTF-8; tag 0 reads as UTF-8 in old and new Bun
    // runtimes (tag 1 is Latin-1, tag 2 UTF-16 since Bun 1.4.1).
    buffer.writeUInt8(0, record + moduleStructSize - 4);
    if (flags & SOURCE_HASHES) {
      const hash =
        bunOffsets.modulesPtr.offset + bunOffsets.modulesPtr.length + index * 4;
      if (hash + 4 <= buffer.length) buffer.writeUInt32LE(0, hash);
    }
  };

  // Every region a replaced module owned (old source, sourcemap, bytecode,
  // moduleInfo, bytecodeOriginPath) is dead once its derived data is
  // invalidated, so pool them and best-fit the new sources into the pool,
  // largest first. This keeps the payload size (and so the section layout)
  // unchanged even when one module grows past every region it owned, as long
  // as the modules being replaced freed enough space between them.
  //
  // Regions may overlap: since Claude Code 2.1.310 each bytecode pointer runs
  // to the end of a shared slab that holds later modules' bytecode too. Only
  // bytes no retained module (or name) points into are free.
  const freed: StringPointer[] = [];
  const live: StringPointer[] = [];
  const pending: Array<{ index: number; replacement: Buffer }> = [];
  graph.modules.forEach((module, index) => {
    const replacement = replacements.get(module.name);
    const record = parseCompiledModuleGraphFile(
      bunData,
      tableOffset + index * moduleStructSize,
      moduleStructSize
    );
    const payloads = [
      record.contents,
      record.sourcemap,
      record.bytecode,
      record.moduleInfo,
      record.bytecodeOriginPath,
    ];
    live.push(record.name);
    // A linked payload's cache entries refer to the entries before them, so
    // none of its bytes are free, whatever retained pointers cover.
    if (bunOffsets.flags & LINKED_BYTECODE_PAYLOAD) live.push(record.bytecode);
    if (!replacement) {
      live.push(...payloads);
      return;
    }
    freed.push(...payloads);
    pending.push({ index, replacement });
  });
  const free = subtractRegions(freed, live);
  pending.sort((a, b) => b.replacement.length - a.replacement.length);

  for (const { index, replacement } of pending) {
    const tableRecordOffset = tableOffset + index * moduleStructSize;
    const originalContents = parseCompiledModuleGraphFile(
      bunData,
      tableRecordOffset,
      moduleStructSize
    ).contents;
    // Prefer the module's own source offset when it still fits (keeps the
    // contiguous source run intact); otherwise the smallest region that fits.
    // Freed regions are merged, so the own offset may sit inside a region.
    let slot = free.findIndex(
      region =>
        region.offset <= originalContents.offset &&
        originalContents.offset + replacement.length <=
          region.offset + region.length
    );
    let start = slot < 0 ? -1 : originalContents.offset;
    if (slot < 0) {
      free.forEach((region, i) => {
        if (
          region.length >= replacement.length &&
          (slot < 0 || region.length < free[slot].length)
        )
          slot = i;
      });
      if (slot >= 0) start = free[slot].offset;
    }
    if (slot < 0) {
      overflow.push({ index, replacement });
      continue;
    }
    const target = free[slot];
    const targetEnd = target.offset + target.length;
    if (start !== originalContents.offset) flags &= ~CONTIGUOUS_SOURCES;
    output.fill(0, target.offset, targetEnd);
    replacement.copy(output, start);
    output.writeUInt32LE(start, tableRecordOffset + 8);
    output.writeUInt32LE(replacement.length, tableRecordOffset + 12);
    invalidateDerived(output, index);
    // Keep the unused head and tail (after a NUL terminator) available.
    const usedEnd = Math.min(start + replacement.length + 1, targetEnd);
    free.splice(
      slot,
      1,
      ...[
        { offset: target.offset, length: start - target.offset },
        { offset: usedEnd, length: targetEnd - usedEnd },
      ].filter(region => region.length > 0)
    );
  }

  if (overflow.length > 0) {
    // Append overflowing sources just before the offsets struct + trailer,
    // leaving every existing payload (notably aligned bytecode) in place.
    const offsetsStart = output.length - SIZEOF_OFFSETS - BUN_TRAILER.length;
    const added = overflow.reduce(
      (sum, item) => sum + item.replacement.length + 1,
      0
    );
    const newOffsetsStart = offsetsStart + added;
    if (newOffsetsStart > 0xffffffff) {
      throw new Error('Bun module replacement exceeds u32 offsets');
    }
    const grown = Buffer.alloc(output.length + added);
    output.copy(grown, 0, 0, offsetsStart);
    output.copy(grown, newOffsetsStart, offsetsStart);
    let cursor = offsetsStart;
    for (const { index, replacement } of overflow) {
      const record = tableOffset + index * moduleStructSize;
      replacement.copy(grown, cursor);
      grown.writeUInt32LE(cursor, record + 8);
      grown.writeUInt32LE(replacement.length, record + 12);
      invalidateDerived(grown, index);
      cursor += replacement.length + 1;
    }
    grown.writeBigUInt64LE(BigInt(newOffsetsStart), newOffsetsStart);
    flags &= ~CONTIGUOUS_SOURCES;
    output = grown;
  }

  if (flags !== bunOffsets.flags) {
    const offsetsStart = output.length - SIZEOF_OFFSETS - BUN_TRAILER.length;
    output.writeUInt32LE(flags >>> 0, offsetsStart + 28);
  }

  return output;
}

export const serializeNativeBunGraphPayload = (
  graph: NativeBunGraph,
  replacements: ReadonlyMap<string, Buffer>
): Buffer => {
  if (
    graph.entryPointIndex < 0 ||
    graph.entryPointIndex >= graph.modules.length
  ) {
    throw new Error('Bun entrypoint index is outside the module list');
  }
  const moduleNames = new Set(graph.modules.map(module => module.name));
  if (moduleNames.size !== graph.modules.length) {
    throw new Error('Bun module names must be unique');
  }
  for (const name of replacements.keys()) {
    if (!moduleNames.has(name)) {
      throw new Error(`Unknown module replacement: ${name}`);
    }
  }
  if (replacements.size === 0 && graph.originalPayload) {
    return Buffer.from(graph.originalPayload);
  }
  if (graph.originalPayload) {
    return serializePreservingNativeBunGraphPayload(graph, replacements);
  }
  if (graph.flags & LINKED_BYTECODE_PAYLOAD) {
    // Re-laying out a linked payload would also need its region table rebuilt.
    throw new Error(
      'A linked Bun bytecode payload can only be rewritten in place'
    );
  }
  const chunks: Buffer[] = [];
  const currentLength = { value: 0 };
  const records: Array<{
    module: NativeBunModule;
    name: StringPointer;
    contents: StringPointer;
    sourcemap: StringPointer;
    bytecode: StringPointer;
    moduleInfo: StringPointer;
    bytecodeOriginPath: StringPointer;
  }> = [];
  for (const module of graph.modules) {
    const changed = replacements.has(module.name);
    records.push({
      module,
      name: appendGraphField(chunks, currentLength, Buffer.from(module.name)),
      contents: appendGraphField(
        chunks,
        currentLength,
        changed ? Buffer.from(replacements.get(module.name)!) : module.contents
      ),
      sourcemap: appendGraphField(
        chunks,
        currentLength,
        changed ? Buffer.alloc(0) : module.sourcemap
      ),
      bytecode: appendGraphField(
        chunks,
        currentLength,
        changed ? Buffer.alloc(0) : module.bytecode,
        { bytecode: true }
      ),
      moduleInfo: appendGraphField(
        chunks,
        currentLength,
        changed ? Buffer.alloc(0) : module.moduleInfo
      ),
      bytecodeOriginPath: appendGraphField(
        chunks,
        currentLength,
        changed ? Buffer.alloc(0) : module.bytecodeOriginPath
      ),
    });
  }
  const moduleStructSize = graph.moduleRecordSize;
  if (
    moduleStructSize !== SIZEOF_MODULE_OLD &&
    moduleStructSize !== SIZEOF_MODULE_NEW
  ) {
    throw new Error(`Unsupported Bun module record size: ${moduleStructSize}`);
  }
  const moduleTableOffset = currentLength.value;
  const moduleTable = Buffer.alloc(records.length * moduleStructSize);
  const writePointer = (
    buffer: Buffer,
    offset: number,
    pointer: StringPointer
  ) => {
    buffer.writeUInt32LE(pointer.offset, offset);
    buffer.writeUInt32LE(pointer.length, offset + 4);
  };
  records.forEach((record, index) => {
    let position = index * moduleStructSize;
    const pointers = [
      record.name,
      record.contents,
      record.sourcemap,
      record.bytecode,
    ];
    if (moduleStructSize === SIZEOF_MODULE_NEW) {
      pointers.push(record.moduleInfo, record.bytecodeOriginPath);
    }
    for (const pointer of pointers) {
      writePointer(moduleTable, position, pointer);
      position += SIZEOF_STRING_POINTER;
    }
    moduleTable.writeUInt8(
      replacements.has(record.module.name) ? 0 : record.module.encoding,
      position++
    );
    moduleTable.writeUInt8(record.module.loader, position++);
    moduleTable.writeUInt8(record.module.moduleFormat, position++);
    moduleTable.writeUInt8(record.module.side, position);
  });
  chunks.push(moduleTable);
  currentLength.value += moduleTable.length;
  const compileExecArgv = appendGraphField(
    chunks,
    currentLength,
    graph.compileExecArgv
  );
  const offsets = Buffer.alloc(SIZEOF_OFFSETS);
  const byteCount = currentLength.value + SIZEOF_OFFSETS;
  offsets.writeBigUInt64LE(BigInt(byteCount), 0);
  writePointer(offsets, 8, {
    offset: moduleTableOffset,
    length: moduleTable.length,
  });
  offsets.writeUInt32LE(graph.entryPointIndex, 16);
  writePointer(offsets, 20, compileExecArgv);
  offsets.writeUInt32LE(graph.flags, 28);
  chunks.push(offsets, BUN_TRAILER);
  return Buffer.concat(chunks);
};

/**
 * Section format helper (for Mach-O and PE):
 * Old format (Bun < 1.3.4): [u32 size][size bytes of Bun data blob...]
 * New format (Bun >= 1.3.4): [u64 size][size bytes of Bun data blob...]
 *
 * Size is the length of the Bun blob (which itself is [data][OFFSETS][TRAILER]).
 * We detect which format by checking if (headerSize + size) matches the section length.
 */
function extractBunDataFromSection(sectionData: Buffer): BunData {
  if (sectionData.length < 4) {
    throw new Error('Section data too small');
  }

  debug(`extractBunDataFromSection: sectionData.length=${sectionData.length}`);

  // Try u32 header (old format, Bun < 1.3.4)
  const bunDataSizeU32 = sectionData.readUInt32LE(0);
  const expectedLengthU32 = 4 + bunDataSizeU32;

  // Try u64 header (new format, Bun >= 1.3.4) - only if we have enough bytes
  const bunDataSizeU64 =
    sectionData.length >= 8 ? Number(sectionData.readBigUInt64LE(0)) : 0;
  const expectedLengthU64 = 8 + bunDataSizeU64;

  debug(
    `extractBunDataFromSection: u32 header would give size=${bunDataSizeU32}, expected total=${expectedLengthU32}`
  );
  debug(
    `extractBunDataFromSection: u64 header would give size=${bunDataSizeU64}, expected total=${expectedLengthU64}`
  );

  let headerSize: number;
  let bunDataSize: number;

  // Check which format matches the section length (allowing for padding up to 4KB)
  if (
    sectionData.length >= 8 &&
    expectedLengthU64 <= sectionData.length &&
    expectedLengthU64 >= sectionData.length - 4096
  ) {
    // u64 format matches
    headerSize = 8;
    bunDataSize = bunDataSizeU64;
    debug(
      `extractBunDataFromSection: detected u64 header format (Bun >= 1.3.4)`
    );
  } else if (
    expectedLengthU32 <= sectionData.length &&
    expectedLengthU32 >= sectionData.length - 4096
  ) {
    // u32 format matches
    headerSize = 4;
    bunDataSize = bunDataSizeU32;
    debug(
      `extractBunDataFromSection: detected u32 header format (Bun < 1.3.4)`
    );
  } else {
    throw new Error(
      `Cannot determine section header format: sectionData.length=${sectionData.length}, ` +
        `u64 would expect ${expectedLengthU64}, u32 would expect ${expectedLengthU32}`
    );
  }

  debug(`extractBunDataFromSection: bunDataSize from header=${bunDataSize}`);

  const bunDataContent = sectionData.subarray(
    headerSize,
    headerSize + bunDataSize
  );

  debug(
    `extractBunDataFromSection: bunDataContent.length=${bunDataContent.length}`
  );

  const { bunOffsets, bunData, moduleStructSize } =
    parseBunDataBlob(bunDataContent);

  return {
    bunOffsets,
    bunData,
    sectionHeaderSize: headerSize,
    moduleStructSize,
  };
}

/**
 * New ELF format (Bun >= 1.3.x, post-PR#26923):
 * Bun data is stored in a .bun ELF section, using the same
 * [u64 payload_len][payload bytes] format as macOS and PE.
 *
 * At build time, Bun's writeBunSection() appends the module graph data to
 * the end of the ELF, creates a PT_LOAD segment for it, and updates the
 * .bun section header to point there. The original BUN_COMPILED location
 * (in the RW data segment) stores a vaddr pointing to the appended data.
 *
 * Returns null if the .bun section doesn't exist or doesn't have valid data.
 */
function extractBunDataFromELFSection(
  elfBinary: LIEF.ELF.Binary
): BunData | null {
  try {
    const bunSection = elfBinary.getSection('.bun');
    if (!bunSection) {
      debug('extractBunDataFromELFSection: .bun section not found');
      return null;
    }

    const sectionContent = bunSection.content;
    if (sectionContent.length < 8) {
      debug('extractBunDataFromELFSection: .bun section too small');
      return null;
    }

    debug(
      `extractBunDataFromELFSection: .bun section found, size=${sectionContent.length}`
    );

    // The .bun section uses the same [u64 size][payload] format as macOS/PE
    const result = extractBunDataFromSection(sectionContent);
    debug('extractBunDataFromELFSection: successfully extracted data');
    return result;
  } catch (error) {
    debug('extractBunDataFromELFSection: failed to extract:', error);
    return null;
  }
}

/**
 * Legacy ELF layout (Bun < 1.3.x, pre-PR#26923):
 * [original ELF ...][Bun data...][Bun offsets][Bun trailer][u64 totalByteCount]
 *
 * Matches bun_unpack.py logic: parse Offsets structure and use its byteCount
 * field instead of the trailing totalByteCount (which is unreliable for musl).
 */
function extractBunDataFromELFOverlay(elfBinary: LIEF.ELF.Binary): BunData {
  if (!elfBinary.hasOverlay) {
    throw new Error('ELF binary has no overlay data');
  }

  const overlayData = elfBinary.overlay;
  debug(
    `extractBunDataFromELFOverlay: Overlay size=${overlayData.length} bytes`
  );

  if (overlayData.length < BUN_TRAILER.length + 8 + SIZEOF_OFFSETS) {
    throw new Error('ELF overlay data is too small');
  }

  // Read totalByteCount from last 8 bytes
  const totalByteCount = overlayData.readBigUInt64LE(overlayData.length - 8);
  debug(
    `extractBunDataFromELFOverlay: Total byte count from tail=${totalByteCount}`
  );

  if (totalByteCount < 4096n || totalByteCount > 2n ** 32n - 1n) {
    throw new Error(`ELF total byte count is out of range: ${totalByteCount}`);
  }

  // Verify trailer at [len - 8 - trailer_len : len - 8]
  const trailerStart = overlayData.length - 8 - BUN_TRAILER.length;
  const trailerBytes = overlayData.subarray(
    trailerStart,
    overlayData.length - 8
  );

  debug(
    `extractBunDataFromELFOverlay: Expected trailer: ${BUN_TRAILER.toString('hex')}`
  );
  debug(
    `extractBunDataFromELFOverlay: Got trailer: ${trailerBytes.toString('hex')}`
  );

  if (!trailerBytes.equals(BUN_TRAILER)) {
    throw new Error('BUN trailer bytes do not match trailer');
  }

  // Parse Offsets at [len - 8 - trailer_len - sizeof_offsets : len - 8 - trailer_len]
  const offsetsStart =
    overlayData.length - 8 - BUN_TRAILER.length - SIZEOF_OFFSETS;
  const offsetsBytes = overlayData.subarray(
    offsetsStart,
    overlayData.length - 8 - BUN_TRAILER.length
  );
  const bunOffsets = parseOffsets(offsetsBytes);

  debug(
    `extractBunDataFromELFOverlay: Offsets.byteCount=${bunOffsets.byteCount}`
  );

  // Validate byteCount from Offsets structure
  const byteCount =
    typeof bunOffsets.byteCount === 'bigint'
      ? bunOffsets.byteCount
      : BigInt(bunOffsets.byteCount);

  if (byteCount >= totalByteCount) {
    throw new Error('ELF total byte count is out of range');
  }

  // Extract data region using byteCount from Offsets (not totalByteCount)
  const tailDataLen = 8 + BUN_TRAILER.length + SIZEOF_OFFSETS;
  const dataStart = overlayData.length - tailDataLen - Number(byteCount);
  const dataRegion = overlayData.subarray(
    dataStart,
    overlayData.length - tailDataLen
  );

  debug(
    `extractBunDataFromELFOverlay: Extracted ${dataRegion.length} bytes of data`
  );

  // Reconstruct full blob [data][offsets][trailer] to match other formats
  const bunDataBlob = Buffer.concat([dataRegion, offsetsBytes, trailerBytes]);
  const moduleStructSize = detectModuleStructSize(
    bunDataBlob,
    bunOffsets.modulesPtr
  );

  return {
    bunOffsets,
    bunData: bunDataBlob,
    moduleStructSize,
  };
}

/**
 * Mach-O layout:
 * __BUN/__bun section content is:
 * [u32 size][size bytes of Bun blob...]
 */
function extractBunDataFromMachO(machoBinary: LIEF.MachO.Binary): BunData {
  const bunSegment = machoBinary.getSegment('__BUN');
  if (!bunSegment) {
    throw new Error('__BUN segment not found');
  }

  const bunSection = bunSegment.getSection('__bun');
  if (!bunSection) {
    throw new Error('__bun section not found');
  }

  return extractBunDataFromSection(bunSection.content);
}

/**
 * PE layout:
 * .bun section content is:
 * [u32 size][size bytes of Bun blob...]
 */
function extractBunDataFromPE(peBinary: LIEF.PE.Binary): BunData {
  const bunSection = peBinary.sections().find(s => s.name === '.bun');

  if (!bunSection) {
    throw new Error('.bun section not found');
  }

  return extractBunDataFromSection(bunSection.content);
}

function getBunData(
  binary: LIEF.ELF.Binary | LIEF.PE.Binary | LIEF.MachO.Binary
): BunData {
  debug(`getBunData: Binary format detected as ${binary.format}`);

  switch (binary.format) {
    case 'MachO':
      return extractBunDataFromMachO(binary as LIEF.MachO.Binary);
    case 'PE':
      return extractBunDataFromPE(binary as LIEF.PE.Binary);
    case 'ELF': {
      // Try new .bun ELF section format first (Bun >= 1.3.x, post-PR#26923)
      const elfBinary = binary as LIEF.ELF.Binary;
      const sectionResult = extractBunDataFromELFSection(elfBinary);
      if (sectionResult) {
        debug('getBunData: Using new ELF .bun section format');
        return sectionResult;
      }
      // Fall back to legacy overlay format
      debug('getBunData: Falling back to legacy ELF overlay format');
      return extractBunDataFromELFOverlay(elfBinary);
    }
    default: {
      const _exhaustive: never = binary;
      throw new Error(
        `Unsupported binary format: ${(_exhaustive as LIEF.ELF.Binary | LIEF.PE.Binary | LIEF.MachO.Binary).format}`
      );
    }
  }
}

/** Hashes the exact input executable, not just the source module being edited. */
function binaryDigest(binaryPath: string): string {
  return createHash('sha256').update(fs.readFileSync(binaryPath)).digest('hex');
}

/**
 * Extracts every embedded module without decoding binary payloads as text.
 * Returns null on unsupported/corrupt input or missing modules. The path must
 * already resolve any Nix wrapper. No files are modified.
 */
export function extractClaudeJsModulesFromNativeInstallation(
  nativeInstallationPath: string
): ExtractedBunCorpus | null {
  try {
    LIEF.logging.disable();
    const sourceSha256 = binaryDigest(nativeInstallationPath);
    const binary = LIEF.parse(nativeInstallationPath);
    const { bunOffsets, bunData, moduleStructSize } = getBunData(binary);
    const modules: ExtractedBunModule[] = [];
    mapModules(bunData, bunOffsets, moduleStructSize, (module, name, index) => {
      modules.push({
        index,
        name,
        contents: getStringPointerContent(bunData, module.contents),
        loader: module.loader,
        moduleFormat: module.moduleFormat,
        encoding: module.encoding,
        side: module.side,
        isEntrypoint: index === bunOffsets.entryPointId,
        // Loader 5 assets can have .js or cli names while containing binary
        // payloads. Names never override the loader in the module-aware API.
        isJavaScript: module.loader === 1,
      });
      return undefined;
    });
    if (!modules.some(module => module.isEntrypoint)) {
      throw new Error('Bun entrypoint is outside the module table');
    }
    // An auto-update during extraction must not pair one graph with another
    // executable's identity. The digest accompanies subsequent write requests.
    if (binaryDigest(nativeInstallationPath) !== sourceSha256) {
      throw new Error('Native binary changed during extraction');
    }
    return {
      sourceSha256,
      moduleStructSize: moduleStructSize as 36 | 52,
      entryPointId: bunOffsets.entryPointId,
      modules,
    };
  } catch (error) {
    debug('extractClaudeJsModulesFromNativeInstallation:', error);
    return null;
  }
}

/**
 * Extracts claude.js from a native installation binary.
 * Returns the contents as a Buffer, or null if not found.
 *
 * Note: If the binary might be a Nix `makeBinaryWrapper` wrapper, callers
 * should resolve it first using `resolveNixBinaryWrapper()` and pass the
 * real binary path here. This is handled at detection time in
 * `installationDetection.ts`.
 */
export function extractNativeInstallationModules(
  nativeInstallationPath: string
): NativeBunGraph | null {
  try {
    LIEF.logging.disable();
    const binary = LIEF.parse(nativeInstallationPath);
    const { bunData } = getBunData(binary);
    return parseNativeBunGraphPayload(bunData);
  } catch (error) {
    debug('extractNativeInstallationModules: Error during extraction:', error);
    return null;
  }
}

export function extractClaudeJsFromNativeInstallation(
  nativeInstallationPath: string
): Buffer | null {
  try {
    LIEF.logging.disable();
    const binary = LIEF.parse(nativeInstallationPath);
    const { bunOffsets, bunData, moduleStructSize } = getBunData(binary);

    debug(
      `extractClaudeJsFromNativeInstallation: Got bunData, size=${bunData.length} bytes, moduleStructSize=${moduleStructSize}`
    );

    const result = mapModules(
      bunData,
      bunOffsets,
      moduleStructSize,
      (module, moduleName, index) => {
        debug(
          `extractClaudeJsFromNativeInstallation: Module ${index}: ${moduleName}`
        );

        // Module name is typically:
        // - Unix/macOS: /$bunfs/root/claude
        // - Windows:    B:/~BUN/root/claude.exe
        if (!isClaudeModule(moduleName)) return undefined;

        const moduleContents = getStringPointerContent(
          bunData,
          module.contents
        );

        debug(
          `extractClaudeJsFromNativeInstallation: Found claude module, contents length=${moduleContents.length}`
        );

        return moduleContents.length > 0 ? moduleContents : undefined;
      }
    );

    if (result) {
      return result;
    }

    debug(
      'extractClaudeJsFromNativeInstallation: claude module not found in any module'
    );

    return null;
  } catch (error) {
    debug(
      'extractClaudeJsFromNativeInstallation: Error during extraction:',
      error
    );

    return null;
  }
}

/**
 * Replaces explicitly identified JavaScript sources in a normalized Bun blob.
 * Returns the original buffer for byte-identical edits. Throws before allocating
 * output for duplicate/missing targets, invalid UTF-8, or unsupported records.
 *
 * Existing payloads stay at their original offsets: bytecode contains aligned
 * opaque data that cannot safely be relocated as ordinary strings. Replacement
 * source is appended before the offsets/trailer; only selected records change.
 */
export function replaceBunModuleSources(
  bunData: Buffer,
  replacements: readonly BunModuleReplacement[]
): Buffer {
  const { bunOffsets, moduleStructSize } = parseBunDataBlob(bunData);
  const targets = new Map<number, BunModuleReplacement>();
  for (const replacement of replacements) {
    if (!Number.isSafeInteger(replacement.index) || replacement.index < 0) {
      throw new Error('Invalid Bun replacement index');
    }
    if (targets.has(replacement.index)) {
      throw new Error(`Duplicate Bun replacement index: ${replacement.index}`);
    }
    if (!isUtf8(replacement.contents) || replacement.contents.includes(0)) {
      throw new Error(
        'Bun replacement must contain UTF-8 JavaScript without NUL bytes'
      );
    }
    targets.set(replacement.index, replacement);
  }
  const changed: BunModuleReplacement[] = [];
  const loaders: number[] = [];
  mapModules(bunData, bunOffsets, moduleStructSize, (module, name, index) => {
    loaders[index] = module.loader;
    const replacement = targets.get(index);
    if (!replacement) return undefined;
    if (replacement.name !== name) {
      throw new Error(`Bun replacement name mismatch at index ${index}`);
    }
    if (module.loader !== 1) {
      throw new Error(`Cannot replace non-JavaScript Bun module: ${name}`);
    }
    if (![0, 1, 2].includes(module.encoding)) {
      throw new Error(`Unsupported Bun source encoding: ${module.encoding}`);
    }
    if (
      !getStringPointerContent(bunData, module.contents).equals(
        replacement.contents
      )
    ) {
      changed.push(replacement);
    }
    targets.delete(index);
    return undefined;
  });
  if (targets.size)
    throw new Error('Bun replacement index is outside the module table');
  if (!changed.length) return bunData;

  // A rewritten module must leave the pre-resolved graph (see
  // findPrelinkedGraphRecord); edits keep the payload length.
  let source = bunData;
  const prelinkedRecord = findPrelinkedGraphRecord(
    bunData,
    bunOffsets,
    moduleStructSize
  );
  if (prelinkedRecord) {
    const edited = Buffer.from(bunData);
    if (
      detachPrelinkedGraphModules(
        edited,
        prelinkedRecord,
        new Set(changed.map(item => item.index)),
        loaders,
        bunOffsets.modulesPtr.length / moduleStructSize
      )
    ) {
      source = edited;
    }
  }

  const offsetsStart = bunData.length - SIZEOF_OFFSETS - BUN_TRAILER.length;
  const addedLength = changed.reduce(
    (sum, item) => sum + item.contents.length + 1,
    0
  );
  const newOffsetsStart = offsetsStart + addedLength;
  // Every serialized pointer is u32, even though byteCount is u64. Reject an
  // oversized result instead of wrapping a pointer into another module's data.
  if (newOffsetsStart > 0xffffffff)
    throw new Error('Bun replacement exceeds u32 offsets');
  if (
    bunOffsets.modulesPtr.offset + bunOffsets.modulesPtr.length >
    offsetsStart
  ) {
    throw new Error('Bun module table overlaps its trailer');
  }
  const output = Buffer.alloc(bunData.length + addedLength);
  source.copy(output, 0, 0, offsetsStart);
  source.copy(output, newOffsetsStart, offsetsStart);
  let cursor = offsetsStart;
  for (const replacement of changed) {
    const record =
      bunOffsets.modulesPtr.offset + replacement.index * moduleStructSize;
    replacement.contents.copy(output, cursor);
    output.writeUInt32LE(cursor, record + 8);
    output.writeUInt32LE(replacement.contents.length, record + 12);
    cursor += replacement.contents.length + 1;

    // Bun's ModuleLoader loads moduleInfo independently of bytecode; JSC can
    // skip source analysis using stale imports/exports even after a cache miss.
    // Invalidate both caches and the origin override, plus the obsolete map.
    // Source: oven-sh/bun@0d9b296, ModuleLoader.zig:1189 and
    // src/jsc/bindings/ZigSourceProvider.cpp:73. Unchanged modules retain caches.
    output.fill(0, record + 16, record + (moduleStructSize === 52 ? 48 : 32));
    // Bun 1.4.1 reuses the formerly unused tag 2 for UTF-16. Tag 0 takes
    // cloneUTF8 in both old and new runtimes, so replacement bytes have an
    // unambiguous interpretation without guessing the compiler version.
    // oven-sh/bun@4661e494, StandaloneModuleGraph.rs:411,703.
    output.writeUInt8(0, record + moduleStructSize - 4);
    if (bunOffsets.flags & (1 << 5)) {
      // Modern graphs store cached source hashes immediately after the module
      // table. Zero means recompute: keeping the old hash can produce stale
      // cache keys even after this module's own bytecode has been removed.
      const hash =
        bunOffsets.modulesPtr.offset +
        bunOffsets.modulesPtr.length +
        replacement.index * 4;
      if (hash + 4 > offsetsStart)
        throw new Error('Bun source hash table is out of bounds');
      output.writeUInt32LE(0, hash);
    }
  }
  output.writeBigUInt64LE(BigInt(newOffsetsStart), newOffsetsStart);
  // Appending source breaks the compiler's contiguous-source-run invariant.
  // Clear only this flag; retaining it could let Bun discard pages containing
  // unrelated caches between the original source run and the appended source.
  output.writeUInt32LE(
    (bunOffsets.flags & ~(1 << 4)) >>> 0,
    newOffsetsStart + 28
  );
  return output;
}

function rebuildBunData(
  bunData: Buffer,
  bunOffsets: BunOffsets,
  modifiedClaudeJs: Buffer | null,
  moduleStructSize: number
): Buffer {
  // Phase 1: Collect all string data
  const stringsData: Buffer[] = [];
  const modulesMetadata: Array<{
    name: Buffer;
    contents: Buffer;
    sourcemap: Buffer;
    bytecode: Buffer;
    moduleInfo: Buffer;
    bytecodeOriginPath: Buffer;
    encoding: number;
    loader: number;
    moduleFormat: number;
    side: number;
  }> = [];

  // Use mapModules to iterate and collect module data
  mapModules(bunData, bunOffsets, moduleStructSize, (module, moduleName) => {
    const nameBytes = getStringPointerContent(bunData, module.name);

    // Check if this is claude.js and we have modified contents
    let contentsBytes: Buffer;
    if (modifiedClaudeJs && isClaudeModule(moduleName)) {
      contentsBytes = modifiedClaudeJs;
    } else {
      contentsBytes = getStringPointerContent(bunData, module.contents);
    }

    const sourcemapBytes = getStringPointerContent(bunData, module.sourcemap);
    const bytecodeBytes = getStringPointerContent(bunData, module.bytecode);
    const moduleInfoBytes = getStringPointerContent(bunData, module.moduleInfo);
    const bytecodeOriginPathBytes = getStringPointerContent(
      bunData,
      module.bytecodeOriginPath
    );

    modulesMetadata.push({
      name: nameBytes,
      contents: contentsBytes,
      sourcemap: sourcemapBytes,
      bytecode: bytecodeBytes,
      moduleInfo: moduleInfoBytes,
      bytecodeOriginPath: bytecodeOriginPathBytes,
      encoding: module.encoding,
      loader: module.loader,
      moduleFormat: module.moduleFormat,
      side: module.side,
    });

    if (moduleStructSize === SIZEOF_MODULE_NEW) {
      stringsData.push(
        nameBytes,
        contentsBytes,
        sourcemapBytes,
        bytecodeBytes,
        moduleInfoBytes,
        bytecodeOriginPathBytes
      );
    } else {
      stringsData.push(nameBytes, contentsBytes, sourcemapBytes, bytecodeBytes);
    }
    return undefined;
  });

  const stringsPerModule = moduleStructSize === SIZEOF_MODULE_NEW ? 6 : 4;

  // Phase 2: Calculate buffer layout
  let currentOffset = 0;
  const stringOffsets: StringPointer[] = [];

  // Allocate space for strings with null terminators
  for (const stringData of stringsData) {
    stringOffsets.push({ offset: currentOffset, length: stringData.length });
    currentOffset += stringData.length + 1; // +1 for null terminator
  }

  // Module structures
  const modulesListOffset = currentOffset;
  const modulesListSize = modulesMetadata.length * moduleStructSize;
  currentOffset += modulesListSize;

  // compileExecArgv
  const compileExecArgvBytes = getStringPointerContent(
    bunData,
    bunOffsets.compileExecArgvPtr
  );
  const compileExecArgvOffset = currentOffset;
  const compileExecArgvLength = compileExecArgvBytes.length;
  currentOffset += compileExecArgvLength + 1; // +1 for null terminator

  // Offsets structure
  const offsetsOffset = currentOffset;
  currentOffset += SIZEOF_OFFSETS;

  // Trailer
  const trailerOffset = currentOffset;
  currentOffset += BUN_TRAILER.length;

  // Phase 3: Build the new buffer
  const newBuffer = Buffer.allocUnsafe(currentOffset);
  newBuffer.fill(0);

  // Write all strings with null terminators
  let stringIdx = 0;
  for (const { offset, length } of stringOffsets) {
    if (length > 0) {
      stringsData[stringIdx].copy(newBuffer, offset, 0, length);
    }
    newBuffer[offset + length] = 0; // null terminator
    stringIdx++;
  }

  // Write compileExecArgv
  if (compileExecArgvLength > 0) {
    compileExecArgvBytes.copy(
      newBuffer,
      compileExecArgvOffset,
      0,
      compileExecArgvLength
    );
    newBuffer[compileExecArgvOffset + compileExecArgvLength] = 0;
  }

  // Build and write module structures
  for (let i = 0; i < modulesMetadata.length; i++) {
    const metadata = modulesMetadata[i];
    const baseStringIdx = i * stringsPerModule;

    const moduleStruct: BunModule = {
      name: stringOffsets[baseStringIdx],
      contents: stringOffsets[baseStringIdx + 1],
      sourcemap: stringOffsets[baseStringIdx + 2],
      bytecode: stringOffsets[baseStringIdx + 3],
      moduleInfo:
        moduleStructSize === SIZEOF_MODULE_NEW
          ? stringOffsets[baseStringIdx + 4]
          : { offset: 0, length: 0 },
      bytecodeOriginPath:
        moduleStructSize === SIZEOF_MODULE_NEW
          ? stringOffsets[baseStringIdx + 5]
          : { offset: 0, length: 0 },
      encoding: metadata.encoding,
      loader: metadata.loader,
      moduleFormat: metadata.moduleFormat,
      side: metadata.side,
    };

    // Serialize module structure inline
    const moduleOffset = modulesListOffset + i * moduleStructSize;
    let pos = moduleOffset;

    // Write StringPointers (common to both formats)
    newBuffer.writeUInt32LE(moduleStruct.name.offset, pos);
    newBuffer.writeUInt32LE(moduleStruct.name.length, pos + 4);
    pos += 8;
    newBuffer.writeUInt32LE(moduleStruct.contents.offset, pos);
    newBuffer.writeUInt32LE(moduleStruct.contents.length, pos + 4);
    pos += 8;
    newBuffer.writeUInt32LE(moduleStruct.sourcemap.offset, pos);
    newBuffer.writeUInt32LE(moduleStruct.sourcemap.length, pos + 4);
    pos += 8;
    newBuffer.writeUInt32LE(moduleStruct.bytecode.offset, pos);
    newBuffer.writeUInt32LE(moduleStruct.bytecode.length, pos + 4);
    pos += 8;

    // Write new-format-only StringPointers
    if (moduleStructSize === SIZEOF_MODULE_NEW) {
      newBuffer.writeUInt32LE(moduleStruct.moduleInfo.offset, pos);
      newBuffer.writeUInt32LE(moduleStruct.moduleInfo.length, pos + 4);
      pos += 8;
      newBuffer.writeUInt32LE(moduleStruct.bytecodeOriginPath.offset, pos);
      newBuffer.writeUInt32LE(moduleStruct.bytecodeOriginPath.length, pos + 4);
      pos += 8;
    }

    // Write enum fields
    newBuffer.writeUInt8(moduleStruct.encoding, pos);
    newBuffer.writeUInt8(moduleStruct.loader, pos + 1);
    newBuffer.writeUInt8(moduleStruct.moduleFormat, pos + 2);
    newBuffer.writeUInt8(moduleStruct.side, pos + 3);
  }

  // Build and write Offsets structure inline
  const newOffsets: BunOffsets = {
    byteCount: offsetsOffset,
    modulesPtr: {
      offset: modulesListOffset,
      length: modulesListSize,
    },
    entryPointId: bunOffsets.entryPointId,
    compileExecArgvPtr: {
      offset: compileExecArgvOffset,
      length: compileExecArgvLength,
    },
    flags: bunOffsets.flags,
  };

  let offsetsPos = offsetsOffset;
  const byteCount =
    typeof newOffsets.byteCount === 'bigint'
      ? newOffsets.byteCount
      : BigInt(newOffsets.byteCount);
  newBuffer.writeBigUInt64LE(byteCount, offsetsPos);
  offsetsPos += 8;
  newBuffer.writeUInt32LE(newOffsets.modulesPtr.offset, offsetsPos);
  newBuffer.writeUInt32LE(newOffsets.modulesPtr.length, offsetsPos + 4);
  offsetsPos += 8;
  newBuffer.writeUInt32LE(newOffsets.entryPointId, offsetsPos);
  offsetsPos += 4;
  newBuffer.writeUInt32LE(newOffsets.compileExecArgvPtr.offset, offsetsPos);
  newBuffer.writeUInt32LE(newOffsets.compileExecArgvPtr.length, offsetsPos + 4);
  offsetsPos += 8;
  newBuffer.writeUInt32LE(newOffsets.flags, offsetsPos);

  // Write trailer
  BUN_TRAILER.copy(newBuffer, trailerOffset);

  return newBuffer;
}

/**
 * Atomically writes a binary using LIEF and copies permissions from original.
 * Includes robust handling for busy/executing files.
 * @param binary - LIEF binary to write
 * @param outputPath - Target file path
 * @param originalPath - Original file to copy permissions from
 */
function atomicReplaceFile(
  tempPath: string,
  outputPath: string,
  originalPath: string,
  copyPermissions: boolean
): void {
  if (copyPermissions) {
    const origStat = fs.statSync(originalPath);
    fs.chmodSync(tempPath, origStat.mode);
  }

  try {
    fs.renameSync(tempPath, outputPath);
  } catch (error) {
    // Clean up temp file if it exists
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // Ignore cleanup errors
    }

    // Check if it's a "file busy" / permission error when replacing the executable
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ETXTBSY' ||
        error.code === 'EBUSY' ||
        error.code === 'EPERM')
    ) {
      throw new Error(
        'Cannot update the Claude executable while it is running.\n' +
          'Please close all Claude instances and try again.'
      );
    }

    throw error;
  }
}

function atomicWriteBinary(
  binary: LIEF.ELF.Binary | LIEF.PE.Binary | LIEF.MachO.Binary,
  outputPath: string,
  originalPath: string,
  copyPermissions: boolean = true
): void {
  const tempPath = outputPath + '.tmp';
  binary.write(tempPath);
  atomicReplaceFile(tempPath, outputPath, originalPath, copyPermissions);
}

/** Atomically write a raw binary buffer while retaining the original mode. */
function atomicWriteBuffer(
  content: Buffer,
  outputPath: string,
  originalPath: string
): void {
  const tempPath = outputPath + '.tmp';
  fs.writeFileSync(tempPath, content);
  atomicReplaceFile(tempPath, outputPath, originalPath, true);
}

/**
 * Builds section data with size header followed by content.
 * Format: [size header][content]
 *
 * @param bunBuffer - The bun data buffer to wrap
 * @param headerSize - Header size: 4 for old format (Bun < 1.3.4), 8 for new format (default)
 */
function buildSectionData(bunBuffer: Buffer, headerSize: number = 8): Buffer {
  const sectionData = Buffer.allocUnsafe(headerSize + bunBuffer.length);
  if (headerSize === 8) {
    sectionData.writeBigUInt64LE(BigInt(bunBuffer.length), 0);
  } else {
    sectionData.writeUInt32LE(bunBuffer.length, 0);
  }
  bunBuffer.copy(sectionData, headerSize);
  return sectionData;
}

function repackMachO(
  machoBinary: LIEF.MachO.Binary,
  binPath: string,
  newBunBuffer: Buffer,
  outputPath: string,
  sectionHeaderSize: number
): void {
  try {
    // CRITICAL: Remove code signature first - it will be invalidated by modifications
    debug(`repackMachO: Has code signature: ${machoBinary.hasCodeSignature}`);
    if (machoBinary.hasCodeSignature) {
      debug('repackMachO: Removing code signature...');
      machoBinary.removeSignature();
    }

    // Find __BUN segment and __bun section
    const bunSegment = machoBinary.getSegment('__BUN');
    if (!bunSegment) {
      throw new Error('__BUN segment not found');
    }

    const bunSection = bunSegment.getSection('__bun');
    if (!bunSection) {
      throw new Error('__bun section not found');
    }

    // Use the same header size as the original binary
    const newSectionData = buildSectionData(newBunBuffer, sectionHeaderSize);

    debug(`repackMachO: Original section size: ${bunSection.size}`);
    debug(`repackMachO: Original segment fileSize: ${bunSegment.fileSize}`);
    debug(
      `repackMachO: Original segment virtualSize: ${bunSegment.virtualSize}`
    );
    debug(`repackMachO: New data size: ${newSectionData.length}`);
    debug(`repackMachO: Using header size: ${sectionHeaderSize}`);

    // Calculate how much we need to expand
    const sizeDiff = newSectionData.length - Number(bunSection.size);

    if (sizeDiff > 0) {
      // CRITICAL: Round up to page alignment
      // See #180.
      // macOS requires segments to be page-aligned, otherwise __LINKEDIT becomes misaligned
      // Page size depends on architecture:
      // - x86_64: 4KB (4096 bytes)
      // - ARM64 (Apple Silicon): 16KB (16384 bytes)
      const isARM64 =
        machoBinary.header.cpuType === LIEF.MachO.Header.CPU_TYPE.ARM64;
      const PAGE_SIZE = isARM64 ? 16384 : 4096;
      const alignedSizeDiff = Math.ceil(sizeDiff / PAGE_SIZE) * PAGE_SIZE;

      debug(`repackMachO: CPU type: ${isARM64 ? 'ARM64' : 'x86_64'}`);
      debug(`repackMachO: Page size: ${PAGE_SIZE} bytes`);
      debug(`repackMachO: Need to expand by ${sizeDiff} bytes`);
      debug(
        `repackMachO: Rounding up to page-aligned: ${alignedSizeDiff} bytes`
      );

      const success = machoBinary.extendSegment(bunSegment, alignedSizeDiff);
      debug(`repackMachO: extendSegment returned: ${success}`);

      if (!success) {
        throw new Error('Failed to extend __BUN segment');
      }

      debug(`repackMachO: Section size after extend: ${bunSection.size}`);
      debug(
        `repackMachO: Segment fileSize after extend: ${bunSegment.fileSize}`
      );
      debug(
        `repackMachO: Segment virtualSize after extend: ${bunSegment.virtualSize}`
      );
    }

    // Update section content
    bunSection.content = newSectionData;
    bunSection.size = BigInt(newSectionData.length);

    debug(`repackMachO: Final section size: ${bunSection.size}`);
    debug(`repackMachO: Writing modified binary to ${outputPath}...`);

    atomicWriteBinary(machoBinary, outputPath, binPath);

    // Re-sign the binary with an ad-hoc signature
    try {
      debug(`repackMachO: Re-signing binary with ad-hoc signature...`);
      execSync(`codesign -s - -f "${outputPath}"`, {
        stdio: isDebug() ? 'inherit' : 'ignore',
      });
      debug('repackMachO: Code signing completed successfully');
    } catch (codesignError) {
      console.warn(
        'Warning: Failed to re-sign binary. The binary may not run correctly on macOS:',
        codesignError
      );
    }

    debug('repackMachO: Write completed successfully');
  } catch (error) {
    console.error('repackMachO failed:', error);
    throw error;
  }
}

function repackPE(
  peBinary: LIEF.PE.Binary,
  binPath: string,
  newBunBuffer: Buffer,
  outputPath: string,
  sectionHeaderSize: number
): void {
  try {
    const bunSection = peBinary.sections().find(s => s.name === '.bun');
    if (!bunSection) {
      throw new Error('.bun section not found');
    }

    // Use the same header size as the original binary
    const newSectionData = buildSectionData(newBunBuffer, sectionHeaderSize);

    debug(
      `repackPE: Original section size: ${bunSection.size}, virtual size: ${bunSection.virtualSize}`
    );
    debug(`repackPE: New data size: ${newSectionData.length}`);
    debug(`repackPE: Using header size: ${sectionHeaderSize}`);

    // Update section content
    bunSection.content = newSectionData;

    // Explicitly set both the virtual size AND the raw size
    // PE sections have both:
    // - size (raw size on disk, must be aligned to FileAlignment)
    // - virtualSize (size in memory when loaded)
    bunSection.virtualSize = BigInt(newSectionData.length);
    bunSection.size = BigInt(newSectionData.length);

    debug(`repackPE: Writing modified binary to ${outputPath}...`);
    atomicWriteBinary(peBinary, outputPath, binPath, false);
    debug('repackPE: Write completed successfully');
  } catch (error) {
    console.error('repackPE failed:', error);
    throw error;
  }
}

export function findUniqueBufferPointer(
  buffers: ReadonlyArray<{ content: Buffer; virtualAddress: bigint }>,
  pointer: bigint
): bigint {
  const needle = Buffer.alloc(8);
  needle.writeBigUInt64LE(pointer);
  const matches: bigint[] = [];

  for (const buffer of buffers) {
    let offset = -1;
    while ((offset = buffer.content.indexOf(needle, offset + 1)) !== -1) {
      matches.push(buffer.virtualAddress + BigInt(offset));
      if (matches.length > 1) break;
    }
    if (matches.length > 1) break;
  }

  if (matches.length === 0) {
    throw new Error(
      `Could not find BUN_COMPILED pointer to 0x${pointer.toString(16)}`
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Found multiple BUN_COMPILED pointers to 0x${pointer.toString(16)}`
    );
  }
  return matches[0];
}

function alignBigInt(value: bigint, alignment: bigint): bigint {
  return ((value + alignment - 1n) / alignment) * alignment;
}

export interface BunSectionPlacement {
  newVaddr: bigint;
  newFileOffset: bigint;
  alignedNewSize: bigint;
  extensionSize: bigint;
  /** true = placed directly after the writable segment (gap-free); false = fell back to nextVirtualAddress. */
  compact: boolean;
}

const ELF64_EHDR_SIZE = 64;
const ELF64_PHDR_SIZE = 56;
const ELF64_SHDR_SIZE = 64;
const ELF64_SHT_NOBITS = 8;

function bigintToSafeNumber(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${label} is outside JavaScript's safe buffer range`);
  }
  return Number(value);
}

/**
 * Rebuild an ELF file around the current tail `.bun` payload instead of appending
 * another copy. This is valid only when `.bun` occupies the end of its writable
 * PT_LOAD: data after that boundary is file-only metadata, whose offsets can be
 * shifted without moving any mapped virtual address.
 *
 * Returns null for layouts that do not meet those invariants; callers must fall
 * back to relocation rather than risk changing mapped ELF content.
 */
export function replaceTailBunSection(params: {
  file: Buffer;
  bunFileOffset: bigint;
  bunVirtualAddress: bigint;
  bunSize: bigint;
  rwFileOffset: bigint;
  rwVirtualAddress: bigint;
  rwFileSize: bigint;
  rwVirtualSize: bigint;
  pageSize: bigint;
  newSectionData: Buffer;
}): Buffer | null {
  const {
    file,
    bunFileOffset,
    bunVirtualAddress,
    bunSize,
    rwFileOffset,
    rwVirtualAddress,
    rwFileSize,
    rwVirtualSize,
    pageSize,
    newSectionData,
  } = params;

  if (
    file.length < ELF64_EHDR_SIZE ||
    !file.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
    file[4] !== 2 ||
    file[5] !== 1 ||
    pageSize <= 0n
  ) {
    return null;
  }

  const rwFileEnd = rwFileOffset + rwFileSize;
  const oldAllocatedSize = alignBigInt(bunSize, pageSize);
  if (
    bunFileOffset + oldAllocatedSize !== rwFileEnd ||
    bunVirtualAddress + oldAllocatedSize !== rwVirtualAddress + rwVirtualSize ||
    rwFileEnd > BigInt(file.length)
  ) {
    return null;
  }

  const ePhoff = file.readBigUInt64LE(32);
  const eShoff = file.readBigUInt64LE(40);
  const ePhentsize = file.readUInt16LE(54);
  const ePhnum = file.readUInt16LE(56);
  const eShentsize = file.readUInt16LE(58);
  const eShnum = file.readUInt16LE(60);
  if (ePhentsize !== ELF64_PHDR_SIZE || eShentsize !== ELF64_SHDR_SIZE) {
    return null;
  }

  const phTableEnd = ePhoff + BigInt(ePhentsize * ePhnum);
  const shTableEnd = eShoff + BigInt(eShentsize * eShnum);
  if (
    phTableEnd > BigInt(file.length) ||
    eShoff < rwFileEnd ||
    shTableEnd > BigInt(file.length)
  ) {
    return null;
  }

  // Everything after the writable file end must be file-only. Moving another
  // PT_LOAD would require changing its file offset and virtual-address mapping.
  for (let index = 0; index < ePhnum; index++) {
    const headerOffset = bigintToSafeNumber(
      ePhoff + BigInt(index * ELF64_PHDR_SIZE),
      'ELF program header offset'
    );
    if (file.readUInt32LE(headerOffset) !== 1) {
      continue;
    }
    const offset = file.readBigUInt64LE(headerOffset + 8);
    const fileSize = file.readBigUInt64LE(headerOffset + 32);
    if (offset !== rwFileOffset && offset + fileSize > rwFileEnd) {
      return null;
    }
  }

  // A section may not straddle the replacement boundary. Such a section would
  // have mapped bytes before the boundary and moved bytes after it.
  for (let index = 0; index < eShnum; index++) {
    const headerOffset = bigintToSafeNumber(
      eShoff + BigInt(index * ELF64_SHDR_SIZE),
      'ELF section header offset'
    );
    const type = file.readUInt32LE(headerOffset + 4);
    const offset = file.readBigUInt64LE(headerOffset + 24);
    const size = file.readBigUInt64LE(headerOffset + 32);
    if (
      type !== ELF64_SHT_NOBITS &&
      offset < rwFileEnd &&
      offset + size > rwFileEnd
    ) {
      return null;
    }
  }

  const newAllocatedSize = alignBigInt(BigInt(newSectionData.length), pageSize);
  const sizeDelta = newAllocatedSize - oldAllocatedSize;
  const oldTailOffset = bigintToSafeNumber(
    rwFileEnd,
    'ELF writable segment end'
  );
  const newTailOffset = bigintToSafeNumber(
    rwFileEnd + sizeDelta,
    'ELF replacement tail offset'
  );
  if (newTailOffset < 0) {
    return null;
  }

  const result = Buffer.alloc(
    bigintToSafeNumber(BigInt(file.length) + sizeDelta, 'ELF replacement size')
  );
  const bunOffset = bigintToSafeNumber(bunFileOffset, '.bun file offset');
  file.copy(result, 0, 0, bunOffset);
  newSectionData.copy(result, bunOffset);
  file.copy(result, newTailOffset, oldTailOffset);

  // The section table lies in the moved file-only tail. Repoint it first, then
  // update each section whose bytes moved. SHT_NOBITS has no file bytes.
  const newShoff = eShoff + sizeDelta;
  result.writeBigUInt64LE(newShoff, 40);
  let bunSectionFound = false;
  for (let index = 0; index < eShnum; index++) {
    const headerOffset = bigintToSafeNumber(
      newShoff + BigInt(index * ELF64_SHDR_SIZE),
      'ELF section header offset'
    );
    const sectionType = result.readUInt32LE(headerOffset + 4);
    const sectionAddress = result.readBigUInt64LE(headerOffset + 16);
    const sectionOffset = result.readBigUInt64LE(headerOffset + 24);
    const sectionSize = result.readBigUInt64LE(headerOffset + 32);

    if (
      sectionOffset === bunFileOffset &&
      sectionAddress === bunVirtualAddress &&
      sectionSize === bunSize
    ) {
      result.writeBigUInt64LE(BigInt(newSectionData.length), headerOffset + 32);
      bunSectionFound = true;
    } else if (sectionType !== ELF64_SHT_NOBITS && sectionOffset >= rwFileEnd) {
      result.writeBigUInt64LE(sectionOffset + sizeDelta, headerOffset + 24);
    }
  }
  if (!bunSectionFound) {
    return null;
  }

  // Locate the exact writable PT_LOAD and resize only its file/memory extent.
  let rwProgramHeaderFound = false;
  for (let index = 0; index < ePhnum; index++) {
    const headerOffset = bigintToSafeNumber(
      ePhoff + BigInt(index * ELF64_PHDR_SIZE),
      'ELF program header offset'
    );
    const type = result.readUInt32LE(headerOffset);
    const offset = result.readBigUInt64LE(headerOffset + 8);
    const virtualAddress = result.readBigUInt64LE(headerOffset + 16);
    if (
      type === 1 &&
      offset === rwFileOffset &&
      virtualAddress === rwVirtualAddress
    ) {
      result.writeBigUInt64LE(rwFileSize + sizeDelta, headerOffset + 32);
      result.writeBigUInt64LE(rwVirtualSize + sizeDelta, headerOffset + 40);
      rwProgramHeaderFound = true;
      break;
    }
  }

  return rwProgramHeaderFound ? result : null;
}

/**
 * Compute where to place the rebuilt `.bun` section inside the writable PT_LOAD.
 *
 * The writable segment is extended to cover the new section, and a PT_LOAD maps a
 * contiguous file->vaddr range, so any distance between the segment's current end
 * and the new section's vaddr becomes real (zero) bytes in the file. LIEF's
 * `nextVirtualAddress()` rounds up to a coarse boundary (e.g. the next 256MB),
 * which on a ~273MB Claude Code binary left a ~262MB zero-padding gap.
 *
 * When the writable segment is the topmost LOAD segment we can instead place the
 * section immediately after it (page-aligned), which is gap-free. That is only
 * safe when nothing is mapped above the writable segment; otherwise extending it
 * would overlap a higher segment, so we fall back to the nextVirtualAddress
 * placement. `topmostLoadEnd` must be max(vaddr + memsz) across all LOAD segments,
 * and `rwVirtualSize` must be the memory size (memsz) so a BSS tail is skipped.
 */
export function computeBunSectionPlacement(params: {
  rwVirtualAddress: bigint;
  rwVirtualSize: bigint;
  rwFileOffset: bigint;
  rwFileSize: bigint;
  topmostLoadEnd: bigint;
  nextVirtualAddress: bigint;
  newContentSize: bigint;
  pageSize: bigint;
}): BunSectionPlacement {
  const {
    rwVirtualAddress,
    rwVirtualSize,
    rwFileOffset,
    rwFileSize,
    topmostLoadEnd,
    nextVirtualAddress,
    newContentSize,
    pageSize,
  } = params;

  const alignedNewSize = alignBigInt(newContentSize, pageSize);
  const rwMemEnd = rwVirtualAddress + rwVirtualSize;
  const compact = rwMemEnd >= topmostLoadEnd;
  const newVaddr = compact
    ? alignBigInt(rwMemEnd, pageSize)
    : alignBigInt(nextVirtualAddress, pageSize);

  const offsetInSegment = newVaddr - rwVirtualAddress;
  const newFileOffset = rwFileOffset + offsetInSegment;
  const oldRwFileEnd = rwFileOffset + rwFileSize;
  const extensionSize = newFileOffset + alignedNewSize - oldRwFileEnd;

  return { newVaddr, newFileOffset, alignedNewSize, extensionSize, compact };
}

/**
 * Repack an ELF binary that uses Bun's new .bun section format (post-PR#26923).
 * Current Bun extends the existing writable PT_LOAD and leaves PT_GNU_STACK
 * alone; adding a separate late PT_LOAD breaks some Linux loaders.
 */
function repackELFSection(
  elfBinary: LIEF.ELF.Binary,
  binPath: string,
  newBunBuffer: Buffer,
  outputPath: string,
  sectionHeaderSize: number,
  sourceSnapshot?: Buffer
): void {
  try {
    const bunSection = elfBinary.getSection('.bun');
    if (!bunSection) {
      throw new Error('.bun section not found');
    }

    // Match the writable PT_LOAD that actually contains `.bun`; choosing the
    // first writable segment is unsafe on binaries with an additional RW LOAD.
    const rwSegment = elfBinary.segments().find(s => {
      const segmentEnd = s.virtualAddress + BigInt(s.virtualSize);
      return (
        s.type === 'LOAD' &&
        (s.flags & 2) !== 0 &&
        s.virtualAddress <= bunSection.virtualAddress &&
        bunSection.virtualAddress < segmentEnd
      );
    });
    if (!rwSegment) {
      throw new Error('No writable ELF PT_LOAD contains .bun');
    }

    const newSectionData = buildSectionData(newBunBuffer, sectionHeaderSize);

    // Current Bun appends the active `.bun` at the end of this PT_LOAD, with
    // only file-only metadata after it. Replace that allocation in place and
    // shift the metadata tail, avoiding an orphaned previous module graph.
    const compactedFile = replaceTailBunSection({
      // Module-aware writes use the verified input snapshot, not a path that
      // an updater could have replaced since parsing the graph.
      file: sourceSnapshot ?? fs.readFileSync(binPath),
      bunFileOffset: bunSection.fileOffset,
      bunVirtualAddress: bunSection.virtualAddress,
      bunSize: bunSection.size,
      rwFileOffset: rwSegment.fileOffset,
      rwVirtualAddress: rwSegment.virtualAddress,
      rwFileSize: rwSegment.fileSize,
      rwVirtualSize: BigInt(rwSegment.virtualSize),
      pageSize: elfBinary.pageSize(),
      newSectionData,
    });
    if (compactedFile) {
      debug(
        `repackELFSection: replaced tail .bun in place at offset=0x${bunSection.fileOffset.toString(16)}, size=0x${newSectionData.length.toString(16)}`
      );
      atomicWriteBuffer(compactedFile, outputPath, binPath);
      debug('repackELFSection: In-place replacement completed successfully');
      return;
    }

    debug(
      'repackELFSection: .bun is not a replaceable tail allocation; falling back to relocation'
    );
    const oldBunSectionVaddr = bunSection.virtualAddress;

    if (newSectionData.length <= Number(bunSection.size)) {
      bunSection.content = newSectionData;
      bunSection.size = BigInt(newSectionData.length);
      atomicWriteBinary(elfBinary, outputPath, binPath);
      debug('repackELFSection: Reused existing .bun section location');
      return;
    }

    const bunCompiledVaddr = findUniqueBufferPointer(
      elfBinary
        .segments()
        .filter(segment => segment.type === 'LOAD' && (segment.flags & 2) !== 0)
        .map(segment => ({
          content: segment.content,
          virtualAddress: segment.virtualAddress,
        })),
      oldBunSectionVaddr
    );

    const pageSize = elfBinary.pageSize();
    const newContentSize = BigInt(newSectionData.length);

    // Place the new .bun right after the writable segment when it is the topmost
    // LOAD segment, instead of at LIEF's nextVirtualAddress() (which rounds up to
    // a coarse boundary and leaves a large zero-padding gap in the file). See
    // computeBunSectionPlacement.
    const loadSegments = elfBinary.segments().filter(s => s.type === 'LOAD');
    const topmostLoadEnd = loadSegments.reduce((max, s) => {
      const end = BigInt(s.virtualAddress) + BigInt(s.virtualSize);
      return end > max ? end : max;
    }, 0n);

    const placement = computeBunSectionPlacement({
      rwVirtualAddress: rwSegment.virtualAddress,
      rwVirtualSize: BigInt(rwSegment.virtualSize),
      rwFileOffset: rwSegment.fileOffset,
      rwFileSize: rwSegment.fileSize,
      topmostLoadEnd,
      nextVirtualAddress: elfBinary.nextVirtualAddress(),
      newContentSize,
      pageSize,
    });
    const { newVaddr, newFileOffset, extensionSize } = placement;

    if (extensionSize < 0n) {
      throw new Error(
        'New .bun location overlaps existing writable ELF segment'
      );
    }

    debug(
      `repackELFSection: moving .bun to offset=0x${newFileOffset.toString(16)}, vaddr=0x${newVaddr.toString(16)}, size=0x${newContentSize.toString(16)}, compact=${placement.compact}`
    );

    if (extensionSize > 0n) {
      const extendedSegment = elfBinary.extend(rwSegment, extensionSize);
      if (!extendedSegment) {
        throw new Error('Failed to extend writable ELF PT_LOAD segment');
      }
    }

    bunSection.fileOffset = newFileOffset;
    bunSection.virtualAddress = newVaddr;
    bunSection.content = newSectionData;
    bunSection.size = newContentSize;

    const vaddrPatch = Buffer.alloc(8);
    vaddrPatch.writeBigUInt64LE(newVaddr);
    elfBinary.patchAddress(bunCompiledVaddr, vaddrPatch);

    debug(
      `repackELFSection: Patched BUN_COMPILED at vaddr 0x${bunCompiledVaddr.toString(16)} -> 0x${newVaddr.toString(16)}`
    );

    atomicWriteBinary(elfBinary, outputPath, binPath);
    debug('repackELFSection: Write completed successfully');
  } catch (error) {
    console.error('repackELFSection failed:', error);
    throw error;
  }
}

/**
 * Legacy ELF repack: data is appended as an overlay (pre-PR#26923).
 */
function repackELFOverlay(
  elfBinary: LIEF.ELF.Binary,
  binPath: string,
  newBunBuffer: Buffer,
  outputPath: string
): void {
  try {
    // Build new overlay: [bunData][totalByteCount (8 bytes)]
    // Note: newBunBuffer already includes offsets and trailer
    const newOverlay = Buffer.allocUnsafe(newBunBuffer.length + 8);
    newBunBuffer.copy(newOverlay, 0);
    newOverlay.writeBigUInt64LE(
      BigInt(newBunBuffer.length),
      newBunBuffer.length
    );

    debug(
      `repackELFOverlay: Setting overlay data (${newOverlay.length} bytes)`
    );

    elfBinary.overlay = newOverlay;
    debug(`repackELFOverlay: Writing modified binary to ${outputPath}...`);

    atomicWriteBinary(elfBinary, outputPath, binPath);
    debug('repackELFOverlay: Write completed successfully');
  } catch (error) {
    console.error('repackELFOverlay failed:', error);
    throw error;
  }
}

/**
 * Repacks a modified claude.js back into the native installation binary.
 *
 * Note: If the binary might be a Nix `makeBinaryWrapper` wrapper, callers
 * should resolve it first using `resolveNixBinaryWrapper()` and pass the
 * real binary path here. This is handled at detection time in
 * `installationDetection.ts`, so `nativeInstallationPath` should already
 * point to the real binary.
 *
 * @param binPath - Path to the original native installation binary
 * @param modifiedClaudeJs - Modified claude.js contents as a Buffer
 * @param outputPath - Where to write the repacked binary
 */
export function repackNativeInstallationModuleGraph(
  binPath: string,
  replacements: ReadonlyMap<string, Buffer>,
  outputPath: string
): void {
  LIEF.logging.disable();
  const binary = LIEF.parse(binPath);
  const { bunData, sectionHeaderSize } = getBunData(binary);
  const graph = parseNativeBunGraphPayload(bunData);
  const newBuffer = serializeNativeBunGraphPayload(graph, replacements);
  parseNativeBunGraphPayload(newBuffer);
  writeRepackedBunData(
    binary,
    binPath,
    newBuffer,
    outputPath,
    sectionHeaderSize
  );
}

export function repackNativeInstallation(
  binPath: string,
  modifiedClaudeJs: Buffer,
  outputPath: string
): void {
  LIEF.logging.disable();
  const binary = LIEF.parse(binPath);
  const { bunOffsets, bunData, sectionHeaderSize, moduleStructSize } =
    getBunData(binary);
  const newBuffer = rebuildBunData(
    bunData,
    bunOffsets,
    modifiedClaudeJs,
    moduleStructSize
  );
  writeRepackedBunData(
    binary,
    binPath,
    newBuffer,
    outputPath,
    sectionHeaderSize
  );
}

/**
 * Writes module replacements prepared from an extracted corpus. The input path
 * must be the resolved native executable. Rejects stale digests and invalid
 * targets before writing; outputPath may be a separate disposable executable.
 * Source is never executed here. Existing platform writers handle permissions
 * and atomic replacement. Throws on parse, validation, or write failure.
 *
 * Digest checks reject observed updates, but are not an installation lock.
 * Callers doing in-place writes must serialize them with other installers;
 * use a separate output path when the input can update concurrently.
 */
export function repackNativeInstallationModules(
  binPath: string,
  replacements: BunModuleReplacements,
  outputPath: string
): void {
  const sourceSnapshot = fs.readFileSync(binPath);
  if (
    createHash('sha256').update(sourceSnapshot).digest('hex') !==
    replacements.sourceSha256
  ) {
    throw new Error('Native binary changed since module extraction');
  }
  LIEF.logging.disable();
  const binary = LIEF.parse(binPath);
  const { bunData, sectionHeaderSize } = getBunData(binary);
  const newBuffer = replaceBunModuleSources(bunData, replacements.modules);
  if (binaryDigest(binPath) !== replacements.sourceSha256) {
    throw new Error('Native binary changed during module repacking');
  }
  writeRepackedBunData(
    binary,
    binPath,
    newBuffer,
    outputPath,
    sectionHeaderSize,
    sourceSnapshot
  );
}

/** Dispatches a validated Bun blob to the existing platform-specific writer. */
function writeRepackedBunData(
  binary: ReturnType<typeof LIEF.parse>,
  binPath: string,
  newBuffer: Buffer,
  outputPath: string,
  sectionHeaderSize: number | undefined,
  sourceSnapshot?: Buffer
): void {
  switch (binary.format) {
    case 'MachO':
      if (!sectionHeaderSize) {
        throw new Error('sectionHeaderSize is required for Mach-O binaries');
      }
      repackMachO(
        binary as LIEF.MachO.Binary,
        binPath,
        newBuffer,
        outputPath,
        sectionHeaderSize
      );
      break;
    case 'PE':
      if (!sectionHeaderSize) {
        throw new Error('sectionHeaderSize is required for PE binaries');
      }
      repackPE(
        binary as LIEF.PE.Binary,
        binPath,
        newBuffer,
        outputPath,
        sectionHeaderSize
      );
      break;
    case 'ELF':
      if (sectionHeaderSize) {
        // New .bun section format (post-PR#26923)
        repackELFSection(
          binary as LIEF.ELF.Binary,
          binPath,
          newBuffer,
          outputPath,
          sectionHeaderSize,
          sourceSnapshot
        );
      } else {
        // Legacy overlay format
        repackELFOverlay(
          binary as LIEF.ELF.Binary,
          binPath,
          newBuffer,
          outputPath
        );
      }
      break;
    default: {
      const _exhaustive: never = binary;
      throw new Error(
        `Unsupported binary format: ${(_exhaustive as LIEF.ELF.Binary | LIEF.PE.Binary | LIEF.MachO.Binary).format}`
      );
    }
  }
}
