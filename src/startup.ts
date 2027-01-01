import fs from 'node:fs/promises';

import {
  extractVersion,
  findClaudeCodeInstallation,
  getPendingCandidates,
} from './installationDetection';
import { clearAppliedRecord } from './appliedRecord';
import { getModDir, removeMod, retireMod } from './mod/generate';
import { isAotCompiled } from './nativeInstallationLoader';
import { doesFileExist } from './utils';
import {
  CLIJS_BACKUP_FILE,
  CONFIG_DIR,
  CONFIG_FILE,
  NATIVE_BINARY_BACKUP_FILE,
  readConfigFile,
} from './config';
import { debug } from './utils';
import { displaySyncResults, syncSystemPrompts } from './systemPromptSync';
import {
  ClaudeCodeInstallationInfo,
  FindInstallationOptions,
  InstallationCandidate,
  StartupCheckInfo,
  TweakccConfig,
} from './types';
import {
  backupClijs,
  backupNativeBinary,
  isOfficialReleaseBinary,
  restoreClijsFromBackup,
  restoreNativeBinaryFromBackup,
} from './installationBackup';

export interface StartupCheckResult {
  startupCheckInfo: StartupCheckInfo | null;
  pendingCandidates: InstallationCandidate[] | null;
  config: TweakccConfig;
}

/**
 * Performs startup checking: finding Claude Code, creating a backup if necessary, checking if
 * it's been updated.
 *
 * @param options - Options for installation detection (interactive mode flag)
 * @param providedConfig - Optional pre-loaded config (e.g., from URL). If not provided, reads from local file.
 * @returns StartupCheckResult with either startupCheckInfo or pendingCandidates for UI selection
 */
export async function startupCheck(
  options: FindInstallationOptions,
  providedConfig?: TweakccConfig
): Promise<StartupCheckResult> {
  const config = providedConfig ?? (await readConfigFile());

  const ccInstInfo = await findClaudeCodeInstallation(config, options);
  if (!ccInstInfo) {
    return { startupCheckInfo: null, pendingCandidates: null, config };
  }

  const pendingCandidates = getPendingCandidates(ccInstInfo);
  if (pendingCandidates) {
    return { startupCheckInfo: null, pendingCandidates, config };
  }

  return {
    startupCheckInfo: await completeStartupCheck(config, ccInstInfo),
    pendingCandidates: null,
    config,
  };
}

/**
 * Completes the startup check after installation is resolved.
 * Called directly when no selection needed, or after user selects an installation.
 */
export async function completeStartupCheck(
  config: TweakccConfig,
  ccInstInfo: ClaudeCodeInstallationInfo
): Promise<StartupCheckInfo | null> {
  if (!ccInstInfo) {
    return null;
  }

  // Sync system prompts with the current CC version
  if (ccInstInfo.version) {
    try {
      const syncSummary = await syncSystemPrompts(ccInstInfo.version);
      displaySyncResults(syncSummary);
    } catch {
      // Error already logged with chalk.red in syncSystemPrompts
      // Continue with startup check even if prompt sync fails
    }
  }

  if (ccInstInfo.nativeInstallationPath) {
    ccInstInfo.isAotCompiled = await isAotCompiled(
      ccInstInfo.nativeInstallationPath
    );
    // tweakcc never writes to these builds, so there is nothing to back up,
    // and an update leaves the customizations in place. The exception is the
    // update from a build that was patched: its customizations are gone.
    if (ccInstInfo.isAotCompiled) {
      const isLost =
        config.changesApplied && !(await doesFileExist(getModDir()));
      return {
        wasUpdated: isLost,
        oldVersion: isLost ? config.ccVersion : null,
        newVersion: isLost ? ccInstInfo.version : null,
        ccInstInfo,
      };
    }
  }

  const realVersion = ccInstInfo.version;
  const backedUpVersion = config.ccVersion;

  // Backup cli.js if we don't have any backup yet.
  let hasBackedUp = false;
  if (!(await doesFileExist(CLIJS_BACKUP_FILE))) {
    debug(`startupCheck: ${CLIJS_BACKUP_FILE} not found; backing up cli.js`);
    await backupClijs(ccInstInfo);
    hasBackedUp = true;
  }

  // Backup native binary if we don't have any backup yet (for native installations)
  if (
    ccInstInfo.nativeInstallationPath &&
    !(await doesFileExist(NATIVE_BINARY_BACKUP_FILE))
  ) {
    debug(
      `startupCheck: ${NATIVE_BINARY_BACKUP_FILE} not found; backing up native binary`
    );
    await backupNativeBinary(ccInstInfo);
  }

  // If the installed CC version is different from what we have backed up, clear out our backup
  // and make a new one.
  if (realVersion !== backedUpVersion) {
    // The version we have backed up is different than what's installed.  Mostly likely the user
    // updated CC, so we should back up the new version.  If the backup didn't even exist until we
    // copied in there above, though, we shouldn't back it up twice.
    if (!hasBackedUp) {
      debug(
        `startupCheck: real version (${realVersion}) != backed up version (${backedUpVersion}); backing up cli.js`
      );
      await fs.unlink(CLIJS_BACKUP_FILE);
      await backupClijs(ccInstInfo);
    }

    // Never replace an existing native backup based only on config.ccVersion.
    // A patched binary reports the same Claude version as its clean source, and
    // stale config metadata must not turn that patched binary into the backup.
    // Missing native backups are created above before this branch. A genuine
    // upgrade is the exception: the new version's binary is backed up once
    // its SHA-256 is found in Anthropic's release manifest for that version.
    if (
      ccInstInfo.nativeInstallationPath &&
      (await extractVersion(NATIVE_BINARY_BACKUP_FILE, 'native-binary')) !==
        realVersion &&
      (await isOfficialReleaseBinary(
        ccInstInfo.nativeInstallationPath,
        realVersion
      ))
    ) {
      debug(
        `startupCheck: ${ccInstInfo.nativeInstallationPath} is the official ${realVersion} build; replacing the older native backup`
      );
      await backupNativeBinary(ccInstInfo);
    }

    return {
      wasUpdated: true,
      oldVersion: backedUpVersion,
      newVersion: realVersion,
      ccInstInfo,
    };
  }

  return {
    wasUpdated: false,
    oldVersion: null,
    newVersion: null,
    ccInstInfo,
  };
}

/** Undoes everything tweakcc applied; false when there is nothing to undo. */
export async function restoreOriginal(
  ccInstInfo: ClaudeCodeInstallationInfo
): Promise<boolean> {
  // The mod works on older versions too, so it can't outlive a restore of one.
  if (!ccInstInfo.isAotCompiled) await retireMod();
  const restored = ccInstInfo.isAotCompiled
    ? await removeMod()
    : ccInstInfo.nativeInstallationPath
      ? await restoreNativeBinaryFromBackup(ccInstInfo)
      : await restoreClijsFromBackup(ccInstInfo);
  // What is installed now is stock; nothing tweakcc wrote is left to keep.
  // Without a mod, a compiled build is stock whether or not there was one.
  if (restored || ccInstInfo.isAotCompiled) await clearAppliedRecord();
  return restored;
}

export const createExampleConfigIfMissing = async (
  examplePath: string
): Promise<void> => {
  try {
    await fs.mkdir(CONFIG_DIR, { recursive: true });
    // Only create if config file doesn't exist
    try {
      await fs.stat(CONFIG_FILE);
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        const exampleConfig = {
          ccInstallationPath: examplePath + '/cli.js',
        };
        await fs.writeFile(CONFIG_FILE, JSON.stringify(exampleConfig, null, 2));
      }
    }
  } catch {
    // Silently fail if we can't write the config file
  }
};
