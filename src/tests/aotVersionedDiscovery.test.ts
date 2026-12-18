import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import which from 'which';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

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
import { tryDetectInstallation } from '../lib/detection';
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
  readConfigFile: vi.fn(),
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
        if (AOT_BUILDS.has(file) || path.basename(file) === '2.1.351') {
          throw new AotCompiledBinaryError(file, 6);
        }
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

// The user points tweakcc at one build directly, so discovery never runs.
describe('a versioned AOT build chosen directly', () => {
  const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
  let versionsDir: string;
  let aotBuild: string;

  beforeAll(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tweakcc-aot-'));
    versionsDir = path.join(root, 'versions');
    await fs.mkdir(versionsDir);
    aotBuild = path.join(versionsDir, '2.1.351');
    await fs.writeFile(aotBuild, ELF);
  });

  afterAll(async () => {
    await fs.rm(path.dirname(versionsDir), { recursive: true, force: true });
  });

  afterEach(() => {
    delete process.env.TWEAKCC_CC_INSTALLATION_PATH;
  });

  it('refuses it from ccInstallationPath', async () => {
    const result = findClaudeCodeInstallation(
      { ...config, ccInstallationPath: aotBuild },
      { interactive: false }
    );
    await expect(result).rejects.toBeInstanceOf(InstallationDetectionError);
    await expect(result).rejects.toThrow('ahead-of-time compiled');
  });

  it('refuses it from TWEAKCC_CC_INSTALLATION_PATH', async () => {
    process.env.TWEAKCC_CC_INSTALLATION_PATH = aotBuild;
    const result = findClaudeCodeInstallation(config, { interactive: false });
    await expect(result).rejects.toThrow('ahead-of-time compiled');
  });

  it('skips it on PATH and falls back to the search paths', async () => {
    vi.mocked(which).mockResolvedValueOnce(aotBuild as never);
    vi.mocked(doesFileExist).mockImplementation(
      async file => file === '/versions/2.1.348'
    );
    const info = await findClaudeCodeInstallation(config, {
      interactive: false,
    });
    expect(info?.nativeInstallationPath).toBe('/versions/2.1.348');
    expect(info?.source).toBe('search-paths');
  });

  it('refuses it as an explicit path to the library', async () => {
    await expect(tryDetectInstallation({ path: aotBuild })).rejects.toThrow(
      'ahead-of-time compiled'
    );
  });
});
