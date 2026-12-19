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

beforeEach(() => {
  vi.stubEnv('TWEAKCC_CC_INSTALLATION_PATH', undefined);
  vi.mocked(which).mockReset().mockRejectedValue(new Error('not found'));
  vi.mocked(updateConfigFile).mockClear();
  vi.mocked(doesFileExist).mockReset().mockResolvedValue(true);
  vi.mocked(extractClaudeJsFromNativeInstallation)
    .mockReset()
    .mockResolvedValue(null);
  vi.mocked(throwIfAotCompiledNativeInstallation)
    .mockReset()
    .mockImplementation(async file => {
      if (
        path.basename(file) === 'claude' ||
        path.basename(file) === '2.1.351'
      ) {
        throw new AotCompiledBinaryError(file, 6);
      }
    });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('discovery of ahead-of-time compiled versioned builds', () => {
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

  it('reads the entry module of a selected build before its module table', async () => {
    vi.mocked(extractClaudeJsFromNativeInstallation).mockResolvedValue(
      Buffer.from('// embedded JavaScript')
    );
    await selectAndSaveInstallation({
      path: '/versions/2.1.348',
      kind: 'native-binary',
      version: '2.1.348',
    });
    expect(throwIfAotCompiledNativeInstallation).not.toHaveBeenCalled();
    expect(updateConfigFile).toHaveBeenCalledOnce();
  });
});

// One build is used as is, so discovery never runs. An unversioned build fails
// while its version is read, a versioned one only in the check that follows.
describe.each(['2.1.351', 'claude'])(
  'an AOT build named %s chosen directly',
  name => {
    const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
    let root: string;
    let aotBuild: string;

    beforeAll(async () => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'tweakcc-aot-'));
      aotBuild = path.join(root, name);
      await fs.writeFile(aotBuild, ELF);
    });

    afterAll(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });

    async function expectRefused(result: Promise<unknown>) {
      await expect(result).rejects.toBeInstanceOf(InstallationDetectionError);
      await expect(result).rejects.toThrow(
        `${aotBuild} is an ahead-of-time compiled Claude Code build`
      );
    }

    it('refuses it from ccInstallationPath', async () => {
      await expectRefused(
        findClaudeCodeInstallation(
          { ...config, ccInstallationPath: aotBuild },
          { interactive: false }
        )
      );
    });

    it('refuses it from TWEAKCC_CC_INSTALLATION_PATH', async () => {
      vi.stubEnv('TWEAKCC_CC_INSTALLATION_PATH', aotBuild);
      await expectRefused(
        findClaudeCodeInstallation(config, { interactive: false })
      );
    });

    it('refuses it on PATH even if another installation is usable', async () => {
      vi.mocked(which).mockResolvedValue(aotBuild as never);
      vi.mocked(doesFileExist).mockImplementation(
        async file => file === '/versions/2.1.348'
      );
      await expectRefused(
        findClaudeCodeInstallation(config, { interactive: false })
      );
    });

    it('refuses it as an explicit path to the library', async () => {
      await expectRefused(tryDetectInstallation({ path: aotBuild }));
    });
  }
);

it('passes other errors from a directly chosen build through unchanged', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tweakcc-aot-'));
  const build = path.join(root, 'claude');
  await fs.writeFile(build, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]));
  const failure = new Error('unreadable');
  vi.mocked(extractClaudeJsFromNativeInstallation).mockRejectedValue(failure);
  try {
    await expect(tryDetectInstallation({ path: build })).rejects.toBe(failure);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
