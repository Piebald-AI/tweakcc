import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AotCompiledBinaryError } from '../aotDetection';
import { updateConfigFile } from '../config';
import { DEFAULT_SETTINGS } from '../defaultSettings';
import {
  collectCandidates,
  findClaudeCodeInstallation,
  InstallationDetectionError,
  selectAndSaveInstallation,
} from '../installationDetection';
import {
  extractClaudeJsFromNativeInstallation,
  throwIfAotCompiledNativeInstallation,
} from '../nativeInstallationLoader';
import { doesFileExist } from '../utils';

// The native installer's layout: an unversioned alias plus versioned builds,
// whose version comes from the filename rather than the file's contents.
vi.mock('which', () => ({
  default: vi.fn().mockRejectedValue(new Error('not found')),
}));
vi.mock('../installationPaths', () => ({
  CLIJS_SEARCH_PATHS: [],
  NATIVE_SEARCH_PATHS: [
    '/bin/claude',
    '/versions/2.1.351',
    '/versions/2.1.348',
  ],
}));
vi.mock('../config', () => ({
  CONFIG_FILE: '/tmp/tweakcc-vitest-config/config.json',
  updateConfigFile: vi.fn(),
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

const AOT_BUILDS = new Set(['/bin/claude', '/versions/2.1.351']);

describe('discovery of ahead-of-time compiled versioned builds', () => {
  beforeEach(() => {
    vi.mocked(throwIfAotCompiledNativeInstallation).mockClear();
    vi.mocked(updateConfigFile).mockClear();
    vi.mocked(doesFileExist).mockResolvedValue(true);
    vi.mocked(extractClaudeJsFromNativeInstallation).mockResolvedValue(null);
    vi.mocked(throwIfAotCompiledNativeInstallation).mockImplementation(
      async file => {
        if (AOT_BUILDS.has(file)) throw new AotCompiledBinaryError(file, 6);
      }
    );
  });

  it('does not extract versioned builds during discovery', async () => {
    const found: string[] = [];
    const candidates = await collectCandidates(error =>
      found.push(error.binaryPath)
    );
    expect(candidates.map(c => c.path).sort()).toEqual([
      '/versions/2.1.348',
      '/versions/2.1.351',
    ]);
    expect(found).toEqual(['/bin/claude']);
    expect(vi.mocked(throwIfAotCompiledNativeInstallation).mock.calls).toEqual([
      ['/bin/claude'],
    ]);
  });

  it('explains the build when the alias and its version are both AOT', async () => {
    vi.mocked(doesFileExist).mockImplementation(
      async file => file !== '/versions/2.1.348'
    );
    const result = findClaudeCodeInstallation(config, { interactive: false });
    await expect(result).rejects.toBeInstanceOf(InstallationDetectionError);
    await expect(result).rejects.toThrow(
      'is an ahead-of-time compiled Claude Code build'
    );
  });

  it('refuses a picked versioned AOT build without saving it', async () => {
    const result = selectAndSaveInstallation({
      path: '/versions/2.1.351',
      kind: 'native-binary',
      version: '2.1.351',
    });
    await expect(result).rejects.toBeInstanceOf(InstallationDetectionError);
    expect(updateConfigFile).not.toHaveBeenCalled();
  });

  it('saves a picked versioned build that is not AOT', async () => {
    const info = await selectAndSaveInstallation({
      path: '/versions/2.1.348',
      kind: 'native-binary',
      version: '2.1.348',
    });
    expect(info.version).toBe('2.1.348');
    expect(updateConfigFile).toHaveBeenCalledOnce();
  });
});
