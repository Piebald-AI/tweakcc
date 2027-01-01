import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AotCompiledBinaryError } from '../aotDetection';
import { DEFAULT_SETTINGS } from '../defaultSettings';
import {
  collectCandidates,
  findClaudeCodeInstallation,
  InstallationDetectionError,
} from '../installationDetection';
import {
  extractClaudeJsFromNativeInstallation,
  throwIfAotCompiledNativeInstallation,
} from '../nativeInstallationLoader';
import { doesFileExist } from '../utils';

// Automatic discovery with no configured path and no `claude` on PATH, so only
// the two native search paths below are checked.
vi.mock('which', () => ({
  default: vi.fn().mockRejectedValue(new Error('not found')),
}));
vi.mock('../installationPaths', () => ({
  CLIJS_SEARCH_PATHS: [],
  NATIVE_SEARCH_PATHS: ['/bin-a/claude', '/bin-b/claude'],
}));
vi.mock('../utils', async importActual => ({
  ...(await importActual<typeof import('../utils')>()),
  doesFileExist: vi.fn(),
}));
vi.mock('../nativeInstallationLoader', () => ({
  extractClaudeJsFromNativeInstallation: vi.fn(),
  resolveNixBinaryWrapper: vi.fn().mockResolvedValue(null),
  throwIfAotCompiledNativeInstallation: vi.fn(),
}));

const config = {
  ccInstallationPath: null,
  changesApplied: false,
  ccVersion: '',
  lastModified: '',
  settings: DEFAULT_SETTINGS,
};

describe('discovery of ahead-of-time compiled builds', () => {
  beforeEach(() => {
    vi.mocked(doesFileExist).mockImplementation(
      async file => file === '/bin-a/claude'
    );
    vi.mocked(extractClaudeJsFromNativeInstallation).mockResolvedValue(null);
    vi.mocked(throwIfAotCompiledNativeInstallation).mockImplementation(
      async file => {
        throw new AotCompiledBinaryError(file, 6);
      }
    );
  });

  it.each([true, false])(
    'explains the build when it is the only one found (interactive: %s)',
    async interactive => {
      const result = findClaudeCodeInstallation(config, { interactive });
      await expect(result).rejects.toBeInstanceOf(InstallationDetectionError);
      await expect(result).rejects.toThrow(
        '/bin-a/claude is an ahead-of-time compiled Claude Code build'
      );
    }
  );

  it('still selects another installation that can be read', async () => {
    vi.mocked(doesFileExist).mockResolvedValue(true);
    vi.mocked(extractClaudeJsFromNativeInstallation).mockImplementation(
      async file =>
        file === '/bin-b/claude'
          ? Buffer.from('a={VERSION:"2.1.327"};b={VERSION:"2.1.327"}')
          : null
    );
    await expect(
      findClaudeCodeInstallation(config, { interactive: false })
    ).resolves.toMatchObject({
      nativeInstallationPath: '/bin-b/claude',
      version: '2.1.327',
    });
  });

  it('leaves the build out of the candidate list without throwing', async () => {
    await expect(collectCandidates()).resolves.toEqual([]);
  });
});
