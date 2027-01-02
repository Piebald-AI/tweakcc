import { describe, expect, it } from 'vitest';

const FOOTER_SIZE = 32 + Buffer.byteLength('\n---- Bun! ----\n');

import {
  detectModuleStructSize,
  parseNativeBunGraphPayload,
  replaceBunModuleSources,
  serializeNativeBunGraphPayload,
} from './nativeInstallation';

/** Builds a complete normalized graph with distinct payloads for every pointer. */
function makeGraph(width: 36 | 52, count = 3, modernFlags = false) {
  const tableLength = width * count;
  const payloads: Buffer[] = [];
  const records = Buffer.alloc(tableLength);
  const hashes = modernFlags ? Buffer.alloc(count * 4, 0x17) : Buffer.alloc(0);
  let cursor = tableLength + hashes.length;
  const names: string[] = [];
  for (let index = 0; index < count; index++) {
    const name =
      index === 0 ? '/$bunfs/root/cli' : `/$bunfs/root/chunk-${index}.js`;
    names.push(name);
    const strings = [
      name,
      `export const value = ${index};`,
      `map-${index}`,
      `bytecode-${index}`,
      `module-info-${index}`,
      `origin-${index}`,
    ].slice(0, width === 52 ? 6 : 4);
    strings.forEach((value, pointer) => {
      const bytes = Buffer.from(value);
      records.writeUInt32LE(cursor, index * width + pointer * 8);
      records.writeUInt32LE(bytes.length, index * width + pointer * 8 + 4);
      payloads.push(bytes, Buffer.alloc(1));
      cursor += bytes.length + 1;
    });
    records.set([1, 1, 2, 0], index * width + width - 4);
  }
  const offsets = Buffer.alloc(32);
  offsets.writeBigUInt64LE(BigInt(cursor), 0);
  offsets.writeUInt32LE(0, 8);
  offsets.writeUInt32LE(tableLength, 12);
  offsets.writeUInt32LE(0, 16);
  offsets.writeUInt32LE(modernFlags ? 5 | (1 << 4) | (1 << 5) : 5, 28);
  return {
    data: Buffer.concat([
      records,
      hashes,
      ...payloads,
      offsets,
      Buffer.from('\n---- Bun! ----\n'),
    ]),
    names,
    tableLength,
  };
}

/** Reads the source pointer directly so expected output does not use the writer. */
function sourceAt(data: Buffer, width: number, index: number): Buffer {
  const pointer = index * width + 8;
  const offset = data.readUInt32LE(pointer);
  return data.subarray(offset, offset + data.readUInt32LE(pointer + 4));
}

describe('Bun module record detection', () => {
  it.each([
    [36, 13],
    [52, 9],
    [36, 1],
    [52, 1],
  ] as const)(
    'recognizes %i-byte records with %i modules, including ambiguous lengths',
    (width, count) => {
      const graph = makeGraph(width, count);
      expect(
        detectModuleStructSize(graph.data, {
          offset: 0,
          length: graph.tableLength,
        })
      ).toBe(width);
    }
  );

  it('rejects invalid table lengths and out-of-bounds pointers', () => {
    const graph = makeGraph(52);
    expect(() =>
      detectModuleStructSize(graph.data, { offset: 0, length: 5 })
    ).toThrow();
    expect(() =>
      detectModuleStructSize(graph.data, {
        offset: graph.data.length,
        length: 52,
      })
    ).toThrow();
    graph.data.writeUInt32LE(0xffffffff, 8);
    expect(() =>
      detectModuleStructSize(graph.data, {
        offset: 0,
        length: graph.tableLength,
      })
    ).toThrow();
  });
});

describe.each([36, 52] as const)(
  'targeted source replacement (%i-byte records)',
  width => {
    it.each([
      '',
      'export const value = 9;',
      'export const emoji = "🦆 café";\n'.repeat(50),
    ])(
      'replaces a non-entrypoint source, including empty, same-length and larger source',
      value => {
        const graph = makeGraph(width);
        const original = Buffer.from(graph.data);
        const output = replaceBunModuleSources(graph.data, [
          { index: 1, name: graph.names[1], contents: Buffer.from(value) },
        ]);
        expect(sourceAt(output, width, 1).toString()).toBe(value);
        expect(graph.data).toEqual(original);
        // Unchanged records and all original payloads retain byte positions,
        // preserving opaque bytecode alignment and its internal relative offsets.
        expect(output.subarray(0, width)).toEqual(original.subarray(0, width));
        expect(
          output.subarray(width * 2, original.length - FOOTER_SIZE)
        ).toEqual(original.subarray(width * 2, original.length - FOOTER_SIZE));
        expect(output.subarray(width, width + 8)).toEqual(
          original.subarray(width, width + 8)
        );
        expect(output.subarray(width + 16, width * 2 - 4)).toEqual(
          Buffer.alloc(width - 20)
        );
        expect(output.subarray(width * 2 - 4, width * 2)).toEqual(
          Buffer.from([0, 1, 2, 0])
        );
        const offsets = output.length - FOOTER_SIZE;
        expect(output.readBigUInt64LE(offsets)).toBe(BigInt(offsets));
        expect(output.subarray(offsets + 8)).toEqual(
          original.subarray(original.length - FOOTER_SIZE + 8)
        );
      }
    );

    it('invalidates only changed source hashes and clears contiguous-source flags', () => {
      const graph = makeGraph(width, 3, true);
      const output = replaceBunModuleSources(graph.data, [
        { index: 1, name: graph.names[1], contents: Buffer.from('export {};') },
      ]);
      expect(output.readUInt32LE(graph.tableLength)).toBe(0x17171717);
      expect(output.readUInt32LE(graph.tableLength + 4)).toBe(0);
      expect(output.readUInt32LE(graph.tableLength + 8)).toBe(0x17171717);
      expect(output.readUInt32LE(output.length - FOOTER_SIZE + 28)).toBe(
        5 | (1 << 5)
      );
    });

    it('preserves every byte and cache on empty or byte-identical edits', () => {
      const graph = makeGraph(width);
      expect(replaceBunModuleSources(graph.data, [])).toBe(graph.data);
      expect(
        replaceBunModuleSources(graph.data, [
          {
            index: 1,
            name: graph.names[1],
            contents: sourceAt(graph.data, width, 1),
          },
        ])
      ).toBe(graph.data);
    });

    it('replaces multiple modules without depending on replacement order', () => {
      const graph = makeGraph(width);
      const output = replaceBunModuleSources(graph.data, [
        { index: 2, name: graph.names[2], contents: Buffer.from('export {};') },
        {
          index: 0,
          name: graph.names[0],
          contents: Buffer.from('console.log("new entry");'),
        },
      ]);
      expect(sourceAt(output, width, 0).toString()).toBe(
        'console.log("new entry");'
      );
      expect(sourceAt(output, width, 2).toString()).toBe('export {};');
      expect(sourceAt(output, width, 1)).toEqual(
        sourceAt(graph.data, width, 1)
      );
    });

    it('rejects binary assets even when named like the Claude entrypoint', () => {
      const graph = makeGraph(width);
      graph.data[width - 3] = 5;
      expect(() =>
        replaceBunModuleSources(graph.data, [
          {
            index: 0,
            name: graph.names[0],
            contents: Buffer.from('export {};'),
          },
        ])
      ).toThrow(/non-JavaScript/);
    });

    it('rejects invalid identities, duplicate targets, binary modules and encodings', () => {
      const graph = makeGraph(width);
      const replacement = {
        index: 1,
        name: graph.names[1],
        contents: Buffer.from('export {};'),
      };
      expect(() =>
        replaceBunModuleSources(graph.data, [{ ...replacement, index: -1 }])
      ).toThrow();
      expect(() =>
        replaceBunModuleSources(graph.data, [{ ...replacement, index: 1.5 }])
      ).toThrow();
      expect(() =>
        replaceBunModuleSources(graph.data, [{ ...replacement, index: 8 }])
      ).toThrow();
      expect(() =>
        replaceBunModuleSources(graph.data, [
          { ...replacement, name: 'chunk-1.js' },
        ])
      ).toThrow(/name mismatch/);
      expect(() =>
        replaceBunModuleSources(graph.data, [replacement, replacement])
      ).toThrow(/Duplicate/);
      expect(() =>
        replaceBunModuleSources(graph.data, [
          { ...replacement, contents: Buffer.from([0xff]) },
        ])
      ).toThrow(/UTF-8/);
      expect(() =>
        replaceBunModuleSources(graph.data, [
          { ...replacement, contents: Buffer.from([0]) },
        ])
      ).toThrow(/NUL/);
      graph.data[width * 2 - 3] = 5;
      expect(() => replaceBunModuleSources(graph.data, [replacement])).toThrow(
        /non-JavaScript/
      );
      graph.data[width * 2 - 3] = 1;
      graph.data[width * 2 - 4] = 9;
      expect(() => replaceBunModuleSources(graph.data, [replacement])).toThrow(
        /encoding/
      );
    });
  }
);

describe('prelinked module graph detachment', () => {
  const PRELINKED_MAGIC = 0x474d4c50;
  const NO_MODULE = 0xffffffff;

  /**
   * A 4-file graph: three JavaScript modules, all members of a pre-resolved
   * graph, plus a text file outside it as the natural spare. Every graph module
   * imports and exports the next one, so renumbering is observable.
   */
  function makePrelinkedGraph(width = 52, reexport?: 'indirect' | 'star') {
    // The re-export shapes need a module past the two that forward the name.
    const moduleCount = reexport ? 4 : 3;
    const fileCount = moduleCount + 1;
    const starCount = reexport === 'star' ? 2 : 0;
    const HEADER = 16 * 4;
    const MODULE = 10 * 4;
    const REQUEST = 4 * 4;
    const EDGE = 6 * 4;
    const stringTable = Buffer.alloc(8);
    stringTable.writeUInt32LE(1, 0);
    stringTable.writeUInt32LE(1, 4);
    const blob = Buffer.alloc(
      HEADER +
        MODULE * moduleCount +
        REQUEST * moduleCount +
        EDGE * moduleCount * 2 +
        starCount * 4
    );
    const modulesOffset = HEADER;
    const requestsOffset = modulesOffset + MODULE * moduleCount;
    const importsOffset = requestsOffset + REQUEST * moduleCount;
    const exportsOffset = importsOffset + EDGE * moduleCount;
    const starExportsOffset = exportsOffset + EDGE * moduleCount;
    blob.writeUInt32LE(PRELINKED_MAGIC, 0);
    blob.writeUInt32LE(2, 4);
    blob.writeUInt32LE(1, 8);
    blob.writeUInt32LE(moduleCount, 12);
    blob.writeUInt32LE(moduleCount, 16);
    blob.writeUInt32LE(moduleCount, 20);
    blob.writeUInt32LE(moduleCount, 24);
    blob.writeUInt32LE(starCount, 28);
    blob.writeUInt32LE(modulesOffset, 32);
    blob.writeUInt32LE(requestsOffset, 36);
    blob.writeUInt32LE(importsOffset, 40);
    blob.writeUInt32LE(exportsOffset, 44);
    blob.writeUInt32LE(starExportsOffset, 48);
    for (let index = 0; index < moduleCount; index++) {
      const module = modulesOffset + index * MODULE;
      blob.writeUInt32LE(0, module);
      blob.writeUInt32LE(index, module + 8);
      blob.writeUInt32LE(1, module + 12);
      blob.writeUInt32LE(index, module + 16);
      blob.writeUInt32LE(1, module + 20);
      blob.writeUInt32LE(index, module + 24);
      blob.writeUInt32LE(1, module + 28);
      const request = requestsOffset + index * REQUEST;
      blob.writeUInt32LE(0, request);
      blob.writeUInt32LE((index + 1) % moduleCount, request + 4);
      for (const edge of [
        importsOffset + index * EDGE,
        exportsOffset + index * EDGE,
      ]) {
        blob.writeUInt32LE(0, edge);
        blob.writeUInt32LE(0, edge + 4);
        // Local export / single import, resolution Binding (1 << 8).
        blob.writeUInt32LE(1 << 8, edge + 8);
        blob.writeUInt32LE(0, edge + 12);
        blob.writeUInt32LE((index + 2) % moduleCount, edge + 16);
      }
    }
    if (reexport) {
      // A (module 0) imports x from B (1), B forwards x to C (2), C forwards
      // it to D (3), which exports it. The bundler records A's edge as a
      // Binding straight into D. B and C forward by indirect export or by
      // `export *`. Edge words: name, imported name, kind | resolution << 8 |
      // request << 16, hash, resolved module.
      const X = 5;
      const set = (at: number, ...words: number[]) =>
        words.forEach((word, i) => blob.writeUInt32LE(word, at + i * 4));
      const importEdge = (index: number) => importsOffset + index * EDGE;
      const exportEdge = (index: number) => exportsOffset + index * EDGE;
      set(importEdge(0), X, X, 1 << 8, 0, 3);
      set(exportEdge(3), X, X, 1 << 8, 0, 3);
      if (reexport === 'indirect') {
        set(exportEdge(1), X, X, 1 | (1 << 8), 0, 3);
        set(exportEdge(2), X, X, 1 | (1 << 8), 0, 3);
      } else {
        for (const forwarder of [1, 2]) {
          set(
            exportEdge(forwarder),
            6 + forwarder,
            6 + forwarder,
            1 << 8,
            0,
            forwarder
          );
          const module = modulesOffset + forwarder * MODULE;
          blob.writeUInt32LE(1 << 3, module + 4); // HasStarExports
          blob.writeUInt32LE(forwarder - 1, module + 32);
          blob.writeUInt32LE(1, module + 36);
          // Request 0 of the forwarder, the next module.
          blob.writeUInt32LE(0, starExportsOffset + (forwarder - 1) * 4);
        }
      }
    }
    const record = Buffer.alloc(12 + moduleCount * 4);
    record.writeUInt32LE(blob.length, 4);
    record.writeUInt32LE(moduleCount, 8);
    for (let index = 0; index < moduleCount; index++)
      record.writeUInt32LE(index, 12 + index * 4);

    const tableLength = width * fileCount;
    const payloads: Buffer[] = [];
    const records = Buffer.alloc(tableLength);
    const names: string[] = [];
    let cursor = tableLength + record.length + stringTable.length + blob.length;
    for (let index = 0; index < fileCount; index++) {
      const name =
        index === 0
          ? '/$bunfs/root/cli'
          : index === fileCount - 1
            ? '/$bunfs/root/state.txt'
            : `/$bunfs/root/chunk-${index}.js`;
      names.push(name);
      [name, 'export {};', '', '', '', ''].forEach((value, pointer) => {
        const bytes = Buffer.from(value);
        records.writeUInt32LE(cursor, index * width + pointer * 8);
        records.writeUInt32LE(bytes.length, index * width + pointer * 8 + 4);
        payloads.push(bytes, Buffer.alloc(1));
        cursor += bytes.length + 1;
      });
      records.set(
        [0, index === fileCount - 1 ? 13 : 1, 2, 0],
        index * width + width - 4
      );
    }
    record.writeUInt32LE(tableLength + record.length + stringTable.length, 0);
    const offsets = Buffer.alloc(32);
    offsets.writeBigUInt64LE(BigInt(cursor), 0);
    offsets.writeUInt32LE(0, 8);
    offsets.writeUInt32LE(tableLength, 12);
    offsets.writeUInt32LE(0, 16);
    offsets.writeUInt32LE(5 | (1 << 11), 28);
    const data = Buffer.concat([
      records,
      record,
      stringTable,
      blob,
      ...payloads,
      offsets,
      Buffer.from('\n---- Bun! ----\n'),
    ]);
    return { data, names, tableLength };
  }

  /** Reads the graph record back through the layout the writer leaves. */
  function readGraph(output: Buffer, tableLength: number) {
    const record = tableLength;
    const blobOffset = output.readUInt32LE(record);
    const length = output.readUInt32LE(record + 4);
    const count = output.readUInt32LE(record + 8);
    const blob = output.subarray(blobOffset, blobOffset + length);
    const module = (index: number) => blob.readUInt32LE(32) + index * 40;
    const edge = (base: number, index: number) => base + index * 24;
    const word = (offset: number) => blob.readUInt32LE(offset);
    return {
      moduleCount: word(12),
      requestModule: (index: number) => word(word(36) + index * 16 + 4),
      importEdge: (index: number) => edge(word(40), index),
      exportEdge: (index: number) => edge(word(44), index),
      importModule: (index: number) => word(edge(word(40), index) + 16),
      exportModule: (index: number) => word(edge(word(44), index) + 16),
      resolutionKind: (offset: number) => (word(offset + 8) >> 8) & 0xff,
      firstImport: (index: number) => word(module(index) + 16),
      table: (index: number) => output.readUInt32LE(record + 12 + index * 4),
      tableCount: () => count,
    };
  }

  it('drops a rewritten module from the graph, renumbers and unhooks its edges', () => {
    const graph = makePrelinkedGraph();
    const output = replaceBunModuleSources(graph.data, [
      {
        index: 1,
        name: graph.names[1],
        contents: Buffer.from('export const value = 1;'),
      },
    ]);
    const read = readGraph(output, graph.tableLength);
    expect(output.length).toBe(
      graph.data.length + 'export const value = 1;'.length + 1
    );
    expect(read.moduleCount).toBe(2);
    expect([0, 1, 2].map(read.table)).toEqual([0, 2, 3]);
    // The module records moved with their table entries: slot 1 is now the
    // record of old module 2, whose imports start at edge 2.
    expect(read.firstImport(0)).toBe(0);
    expect(read.firstImport(1)).toBe(2);
    // module 0 requested 1 (detached), module 1 requested 2 (now 1).
    expect([0, 1, 2].map(read.requestModule)).toEqual([NO_MODULE, 1, 0]);
    // Import edges of modules 0 and 2 went through module 1 (the request of 0,
    // the resolved module of 2): both are unresolved and by name. The export
    // edges are Local; only the one that pointed at module 1 is unhooked.
    expect([0, 1, 2].map(read.importModule)).toEqual([NO_MODULE, 0, NO_MODULE]);
    expect([0, 1, 2].map(read.exportModule)).toEqual([1, 0, NO_MODULE]);
    expect(read.resolutionKind(read.importEdge(0))).toBe(0);
    expect(read.resolutionKind(read.importEdge(2))).toBe(0);
    expect(read.resolutionKind(read.exportEdge(2))).toBe(0);
    expect(read.resolutionKind(read.exportEdge(0))).toBe(1);
  });

  // The importer's edge points past the rewritten module, at the module the
  // bundler found the binding in; the runtime would use that record directly.
  it.each([
    ['indirect', 1],
    ['indirect', 2],
    ['star', 1],
    ['star', 2],
  ] as const)(
    'unhooks an import resolved through the %s re-exports when module %i is rewritten',
    (shape, rewritten) => {
      const graph = makePrelinkedGraph(52, shape);
      const read0 = readGraph(graph.data, graph.tableLength);
      expect(read0.importModule(0)).toBe(3);
      expect(read0.resolutionKind(read0.importEdge(0))).toBe(1);
      const output = replaceBunModuleSources(graph.data, [
        {
          index: rewritten,
          name: graph.names[rewritten],
          contents: Buffer.from('export const value = 1;'),
        },
      ]);
      const read = readGraph(output, graph.tableLength);
      expect(read.moduleCount).toBe(3);
      expect(read.importModule(0)).toBe(NO_MODULE);
      expect(read.resolutionKind(read.importEdge(0))).toBe(0);
    }
  );

  it('fills the freed tail of the index table with the rewritten file when every file is JavaScript', () => {
    const graph = makePrelinkedGraph();
    const allJavaScript = Buffer.from(graph.data);
    // Make the text file JavaScript too, so no non-JavaScript file is left to
    // fill the freed tail entry.
    allJavaScript.writeUInt8(1, (4 - 1) * 52 + 52 - 3);
    const output = replaceBunModuleSources(allJavaScript, [
      {
        index: 1,
        name: graph.names[1],
        contents: Buffer.from('export const value = 1;'),
      },
    ]);
    const read = readGraph(output, graph.tableLength);
    expect(read.moduleCount).toBe(2);
    expect([0, 1, 2].map(read.table)).toEqual([0, 2, 1]);
  });

  it.each(['repack', 'in-place serialize'] as const)(
    'detaches a second module from its own output (%s)',
    writer => {
      const graph = makePrelinkedGraph();
      const rewrite = (input: Buffer, index: number) =>
        writer === 'repack'
          ? replaceBunModuleSources(input, [
              {
                index,
                name: graph.names[index],
                contents: Buffer.from(`export const value = ${index};`),
              },
            ])
          : serializeNativeBunGraphPayload(
              parseNativeBunGraphPayload(input),
              new Map([
                [
                  graph.names[index],
                  Buffer.from(`export const value = ${index};`),
                ],
              ])
            );
      const twice = rewrite(rewrite(graph.data, 1), 2);
      const read = readGraph(twice, graph.tableLength);
      // The table keeps its three entries; two graph modules were detached.
      expect(read.tableCount()).toBe(3);
      expect(read.moduleCount).toBe(1);
      expect(read.table(0)).toBe(0);
      // The first pass left request 1 pointing at old module 2, now slot 1;
      // the second detach drops that slot too.
      expect(read.requestModule(1)).toBe(NO_MODULE);
    }
  );

  it('drops a rewritten module from the graph when the payload is serialized in place', () => {
    const graph = makePrelinkedGraph();
    const parsed = parseNativeBunGraphPayload(graph.data);
    const output = serializeNativeBunGraphPayload(
      parsed,
      new Map([[graph.names[1], Buffer.from('export const value = 1;')]])
    );
    const read = readGraph(output, graph.tableLength);
    expect(read.moduleCount).toBe(2);
    expect([0, 1, 2].map(read.table)).toEqual([0, 2, 3]);
    expect([0, 1, 2].map(read.requestModule)).toEqual([NO_MODULE, 1, 0]);
    expect([0, 1, 2].map(read.importModule)).toEqual([NO_MODULE, 0, NO_MODULE]);
    expect(read.resolutionKind(read.importEdge(2))).toBe(0);
  });
});
