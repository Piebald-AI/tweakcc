import { describe, expect, it } from 'vitest';

import { AotCompiledBinaryError, isAotCompiledCorpus } from '@/aotDetection';
import { readContent } from '@/lib/content';
import { throwIfAotCompiledNativeInstallation } from '@/nativeInstallationLoader';

const mod = (length: number, isJavaScript = true, isEntrypoint = false) => ({
  contents: { length },
  isJavaScript,
  isEntrypoint,
});

describe('isAotCompiledCorpus', () => {
  it('classifies a table whose JavaScript records are all empty', () => {
    // The shape read from Linux x64 2.1.349/2.1.351: 6 JS records, 0 bytes.
    const modules = [
      mod(0, true, true),
      ...Array.from({ length: 5 }, () => mod(0)),
      mod(4096, false),
    ];
    expect(isAotCompiledCorpus({ modules })).toBe(true);
  });

  it('does not classify a build that embeds JavaScript', () => {
    // The shape read from 2.1.327: a 28,674-byte entry among 3,156 JS records.
    expect(
      isAotCompiledCorpus({
        modules: [mod(28674, true, true), mod(1200), mod(0), mod(9, false)],
      })
    ).toBe(false);
  });

  it('does not classify an empty entry beside non-empty JavaScript', () => {
    expect(
      isAotCompiledCorpus({ modules: [mod(0, true, true), mod(1200)] })
    ).toBe(false);
  });

  it('does not classify a table with no JavaScript records', () => {
    expect(isAotCompiledCorpus({ modules: [mod(10, false, true)] })).toBe(
      false
    );
  });

  it('does not classify a table whose entry point is not JavaScript', () => {
    expect(
      isAotCompiledCorpus({ modules: [mod(10, false, true), mod(0)] })
    ).toBe(false);
  });
});

describe('AotCompiledBinaryError', () => {
  it('names the binary and the empty record count', () => {
    const error = new AotCompiledBinaryError('/x/claude', 6);
    expect(error.name).toBe('AotCompiledBinaryError');
    expect(error.message).toContain('/x/claude');
    expect(error.message).toContain(
      '6 JavaScript module records are all empty'
    );
    expect(error).toBeInstanceOf(Error);
  });
});

// Opt-in: point these at real Claude Code native binaries to run them.
const aotBinary = process.env.TWEAKCC_TEST_AOT_BINARY;
const jsBinary = process.env.TWEAKCC_TEST_JS_BINARY;

describe.skipIf(!aotBinary)('an ahead-of-time compiled binary', () => {
  it('is reported as such by readContent', async () => {
    await expect(
      readContent({ path: aotBinary!, version: '0.0.0', kind: 'native' })
    ).rejects.toBeInstanceOf(AotCompiledBinaryError);
  }, 120_000);
});

describe.skipIf(!jsBinary)('a binary that embeds JavaScript', () => {
  it('is not reported as ahead-of-time compiled', async () => {
    await expect(
      throwIfAotCompiledNativeInstallation(jsBinary!)
    ).resolves.toBeUndefined();
    const content = await readContent({
      path: jsBinary!,
      version: '0.0.0',
      kind: 'native',
    });
    expect(content.length).toBeGreaterThan(0);
  }, 120_000);
});
