import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isAotCompiledCorpus } from '@/aotDetection';
import { extractClaudeJsModulesFromNativeInstallation } from './nativeInstallation';

const PAGE = 0x4000;
const NAME = '/$bunfs/root/cli';

/** Three pages: a u64 size, then a graph with one JavaScript module. */
function makePayload(source: string): Buffer {
  const payload = Buffer.alloc(3 * PAGE);
  const data = payload.subarray(8);
  const footer = data.length - 48;
  payload.writeBigUInt64LE(BigInt(data.length));
  data.write(NAME, 0);
  data.write(source, 100);
  const record = footer - 52;
  data.writeUInt32LE(0, record);
  data.writeUInt32LE(NAME.length, record + 4);
  data.writeUInt32LE(100, record + 8);
  data.writeUInt32LE(source.length, record + 12);
  data.set([1, 1, 2, 0], record + 48);
  data.writeBigUInt64LE(BigInt(footer), footer);
  data.writeUInt32LE(record, footer + 8);
  data.writeUInt32LE(52, footer + 12);
  data.write('\n---- Bun! ----\n', footer + 32);
  return payload;
}

/** Segment, section, and the first page and number of pages of the payload. */
type Part = [string, string, number, number];

/** A Mach-O file with one page for its headers and the payload behind it. */
function makeMachO(parts: Part[], payload: Buffer): Buffer {
  const head = Buffer.alloc(PAGE);
  [0xfeedfacf, 0x0100000c, 0, 2, parts.length, 152 * parts.length].forEach(
    (word, index) => head.writeUInt32LE(word, 4 * index)
  );
  parts.forEach(([segment, section, first, pages], index) => {
    const at = 32 + 152 * index;
    const offset = PAGE * (1 + first);
    const address = 0x100000000n + BigInt(offset);
    const size = BigInt(PAGE * pages);
    head.writeUInt32LE(0x19, at); // LC_SEGMENT_64
    head.writeUInt32LE(152, at + 4);
    head.write(segment, at + 8);
    [address, size, BigInt(offset), size].forEach((value, field) =>
      head.writeBigUInt64LE(value, at + 24 + 8 * field)
    );
    head.writeUInt32LE(1, at + 56); // readable
    head.writeUInt32LE(1, at + 60);
    head.writeUInt32LE(1, at + 64); // one section
    head.write(section, at + 72);
    head.write(segment, at + 88);
    head.writeBigUInt64LE(address, at + 104);
    head.writeBigUInt64LE(size, at + 112);
    head.writeUInt32LE(offset, at + 120);
  });
  return Buffer.concat([head, payload]);
}

const ONE: Part[] = [['__BUN', '__bun', 0, 3]];
const THREE: Part[] = [
  ['__BUN', '__bun_data', 0, 1],
  ['__BUN_CODE', '__bun_code', 1, 1],
  ['__BUN_DATA', '__bun_data', 2, 1],
];
/** The third page is in no section, and the last part comes behind it. */
const WITH_A_GAP: Part[] = [
  ['__BUN', '__bun_data', 0, 1],
  ['__BUN_CODE', '__bun_code', 1, 1],
  ['__BUN_DATA', '__bun_data', 3, 1],
];

describe('Bun data in a Mach-O file', () => {
  let directory: string;
  beforeAll(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakcc-macho-'));
  });
  afterAll(() => fs.rmSync(directory, { recursive: true }));

  const read = (parts: Part[], source: string) => {
    const file = path.join(directory, 'claude');
    const pages = makePayload(source);
    const payload =
      parts === WITH_A_GAP
        ? Buffer.concat([
            pages.subarray(0, 2 * PAGE),
            Buffer.alloc(PAGE),
            pages.subarray(2 * PAGE),
          ])
        : pages;
    fs.writeFileSync(file, makeMachO(parts, payload));
    return extractClaudeJsModulesFromNativeInstallation(file);
  };

  it.each([
    ['one section', ONE],
    ['three sections', THREE],
  ])('is read from %s', (_, parts) => {
    const corpus = read(parts, 'let a = 1;');
    expect(corpus?.modules).toHaveLength(1);
    expect(corpus?.modules[0].name).toBe(NAME);
    expect(corpus?.modules[0].contents.toString()).toBe('let a = 1;');
  });

  it('shows a build without JavaScript in three sections', () => {
    const corpus = read(THREE, '');
    expect(corpus && isAotCompiledCorpus(corpus)).toBe(true);
  });

  it('is refused if the sections do not follow each other', () => {
    expect(read(WITH_A_GAP, 'let a = 1;')).toBeNull();
  });
});
