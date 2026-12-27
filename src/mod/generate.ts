/**
 * Applies customizations to machine-code builds of Claude Code (2.1.339+) by
 * writing a mod, a plugin that Claude Code loads into every session. The
 * program itself stays untouched, so a Claude Code update keeps the
 * customizations and undoing them means deleting one folder.
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import { diffLines } from 'diff';
import stringWidth from 'string-width';

import { readClaudeCodeTheme, THEME_PREFIX, themeSlug } from '../utils';
import { recordAppliedBinary } from '../appliedRecord';
import {
  claudeSettingsFile,
  readClaudeSettings,
  writeClaudeSettings,
} from '../autoReapply';
import { getPlannedPatches } from '../applyPlan';
import { getClaudeConfigDir, updateConfigFile } from '../config';
import { DEFAULT_SETTINGS } from '../defaultSettings';
import {
  ApplyCustomizationResult,
  PatchGroup,
  PatchResult,
  TWEAKCC_VERSION,
} from '../patches/index';
import { InstallationDetectionError } from '../installationDetection';
import { computeMD5Hash, replaceAppliedHashes } from '../systemPromptHashIndex';
import {
  interpolationSpans,
  loadSystemPromptsWithRegex,
  reconstructContentFromPieces,
} from '../systemPromptSync';
import {
  ClaudeCodeInstallationInfo,
  Settings,
  Theme,
  TweakccConfig,
} from '../types';
import type { ModData, PromptEdit, Swap, Token } from './runtime';

const MOD_NAME = 'tweakcc';

/** The patches that have a counterpart in the mod. */
export const MOD_PATCH_IDS: ReadonlySet<string> = new Set([
  'themes',
  'thinking-verbs',
  'thinker-format',
  'thinker-symbol-chars',
  'thinker-symbol-speed',
  'thinker-symbol-width',
  'thinker-symbol-mirror',
  'toolsets',
  'patches-applied-indication',
  'hide-startup-banner',
  'hide-startup-clawd',
  'hide-ctrl-g-to-edit',
  'user-message-display',
  'input-pattern-highlighters',
  'thinking-visibility',
  'subagent-models',
  'agents-md',
  'auto-accept-plan-mode',
  'auto-accept-plan-env',
  'increase-file-read-limit',
  'suppress-line-numbers',
  'context-limit',
  'session-color',
]);

/**
 * Text shorter than this is not searched for: it could turn up in the middle
 * of an unrelated prompt.
 */
const MIN_LITERAL_CHARS = 20;

// ============================================================================
// Prompt edits
// ============================================================================

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t' };

/**
 * Prompt files keep the JavaScript escapes of the source they were extracted
 * from, but a mod sees the finished text, so `\`` has to become a backtick.
 */
const decodeEscapes = (text: string): string =>
  text.replace(
    /\\(?:u([0-9a-fA-F]{4})|([nrt`$\\]))/g,
    (_, code: string | undefined, char: string) =>
      code ? String.fromCharCode(parseInt(code, 16)) : (ESCAPES[char] ?? char)
  );

type Segment = { text: string } | { expression: string };

/** Splits a prompt body into literal text and `${...}` expressions. */
const splitPrompt = (content: string, escaped: boolean): Segment[] => {
  // The version and build time change with every release, like an expression.
  const body = content.replace(/<<(CCVERSION|BUILD_TIME)>>/g, '${$1}');
  const segments: Segment[] = [];
  let pos = 0;
  const addText = (raw: string) => {
    if (raw) segments.push({ text: escaped ? decodeEscapes(raw) : raw });
  };
  for (const { start, end } of interpolationSpans(body)) {
    addText(body.slice(pos, start - 2));
    const expression = body.slice(start, end);
    const previous = segments.at(-1);
    // Nothing separates the values of `${A}${B}` in the finished text, so the
    // two are captured as one.
    if (previous && 'expression' in previous)
      previous.expression += `}\${${expression}`;
    else segments.push({ expression });
    pos = end + 1;
  }
  addText(body.slice(pos));
  return segments;
};

const expressionOf = (segment: Segment | undefined): string | null =>
  segment && 'expression' in segment ? segment.expression : null;

/**
 * The replacement that turns `before` into `after`, or null when it can't be
 * done on finished text: the edit adds or changes an expression (its value is
 * known only inside Claude Code), or there is too little text to find.
 * `isWhole` says that this is a complete prompt, not some lines of one.
 */
export const buildSwap = (
  before: string,
  after: string,
  escaped: boolean,
  isWhole = false
): Swap | null => {
  const from = splitPrompt(before, escaped);
  const to = splitPrompt(after, escaped);

  // A value at either edge has no text around it to mark where it ends. It can
  // stay out of the replacement when the edit leaves it in place.
  if (expressionOf(from[0]) !== null) {
    if (expressionOf(from[0]) !== expressionOf(to[0])) return null;
    from.shift();
    to.shift();
  }
  const ending = expressionOf(from.at(-1));
  if (ending !== null && ending === expressionOf(to.at(-1))) {
    from.pop();
    to.pop();
  } else if (
    ending !== null &&
    (!isWhole || ending !== expressionOf(to.at(-2)))
  )
    return null;
  // What is left is text added after the value that ends the prompt. The value
  // then runs to the end of whatever text the prompt is found in, which is why
  // an edit that moves or deletes the value isn't allowed.

  const literalChars = from.reduce(
    (sum, segment) => sum + ('text' in segment ? segment.text.length : 0),
    0
  );
  if (literalChars < MIN_LITERAL_CHARS) return null;

  const captured = from.flatMap(segment => expressionOf(segment) ?? []);
  // The same expression can occur twice, but only the last one can take the rest
  // of the text.
  const last = expressionOf(from.at(-1)) !== null ? captured.length - 1 : null;
  const toTokens = to.map((segment, i): Token => {
    if ('text' in segment) return segment.text;
    if (last !== null && i === to.length - 2) return last;
    const capture = captured.indexOf(segment.expression);
    return capture === last ? -1 : capture;
  });
  if (toTokens.includes(-1)) return null;

  let capture = 0;
  return {
    from: from.map(segment => ('text' in segment ? segment.text : capture++)),
    to: toTokens,
  };
};

/** One replacement per edited run of lines, or null when one can't be made. */
const buildLineSwaps = (
  before: string,
  after: string,
  escaped: boolean
): Swap[] | null => {
  const changes = diffLines(before, after);
  const swaps: (Swap | null)[] = [];
  for (let i = 0; i < changes.length; i++) {
    if (!changes[i].added && !changes[i].removed) continue;
    let from = '';
    let to = '';
    const first = i;
    for (; changes[i]?.added || changes[i]?.removed; i++) {
      if (changes[i].removed) from += changes[i].value;
      else to += changes[i].value;
    }
    if (!from) {
      // Added lines have nothing to replace, so they hang on to the nearest
      // line that has text on it.
      const above = changes[first - 1]?.value.match(/[^\n]*\S[^\n]*\n*$/)?.[0];
      const below = changes[i]?.value.match(/^\n*[^\n]*\S[^\n]*/)?.[0] ?? '';
      from = above ?? below;
      to = above ? above + to : to + below;
    }
    // Every copy of these lines would change, not only the edited one.
    if (before.split(from).length > 2) return null;
    swaps.push(buildSwap(from, to, escaped));
  }
  return swaps.every(swap => swap !== null) ? swaps : null;
};

export const buildPromptEdit = (
  id: string,
  before: string,
  after: string
): PromptEdit | null => {
  // Reference data and most skills are Markdown files inside Claude Code, not
  // JavaScript strings. A backslash there is just a backslash.
  const escaped = !/^(data|skill)-/.test(id) || before.includes('\\`');
  // Expressions can span lines, so the edited lines alone don't show that they
  // are part of one.
  const known = new Set(splitPrompt(before, escaped).map(expressionOf));
  const hasNewExpression = splitPrompt(after, escaped)
    .map(expressionOf)
    .some(expression => expression !== null && !known.has(expression));
  if (hasNewExpression) return null;

  const whole = buildSwap(before, after, escaped, true);
  const lines = buildLineSwaps(before, after, escaped);
  const attempts = [...(whole ? [[whole]] : []), ...(lines ? [lines] : [])];
  return attempts.length > 0 ? { id, attempts } : null;
};

/** Whether the longest text an edit looks for is somewhere in the program. */
const isInProgram = (program: Buffer, edit: PromptEdit): boolean =>
  edit.attempts.some(swaps => {
    const longest = swaps
      .flatMap(({ from }) => from)
      .filter(token => typeof token === 'string')
      .reduce((a, b) => (b.length > a.length ? b : a));
    // JavaScript engines store a string as Latin-1 when it fits, else UTF-16.
    return (
      program.includes(longest, 0, 'latin1') ||
      program.includes(longest, 0, 'utf16le')
    );
  });

const collectPromptEdits = async (
  ccInstInfo: ClaudeCodeInstallationInfo,
  patchFilter?: string[] | null
): Promise<{
  edits: PromptEdit[];
  results: PatchResult[];
  hashes: [id: string, hash: string][];
}> => {
  const edits: PromptEdit[] = [];
  const hashes: [string, string][] = [];
  const results: PatchResult[] = [];
  let program: Buffer | null = null;

  for (const entry of await loadSystemPromptsWithRegex(ccInstInfo.version)) {
    const { promptId: id, prompt } = entry;
    if (patchFilter && !patchFilter.includes(id)) continue;
    const before = reconstructContentFromPieces(
      entry.pieces,
      entry.identifiers,
      entry.identifierMap
    ).trim();
    const after = prompt.content.trim();
    // Also for unedited prompts, so that the menu notices when they are edited.
    const hash = computeMD5Hash(prompt.content);
    if (before === after) {
      hashes.push([id, hash]);
      continue;
    }

    const edit = buildPromptEdit(id, before, after);
    if (!edit) {
      console.log(
        chalk.yellow(
          `Skipped "${prompt.name}": the edit changes a \${...} expression, or the prompt is too short to find reliably.`
        )
      );
      continue;
    }
    edits.push(edit);
    hashes.push([id, hash]);

    // Skills and reference data can be stored compressed, so not finding them
    // says nothing.
    program ??= await fs.readFile(ccInstInfo.nativeInstallationPath!);
    const missing = !/^(data|skill)-/.test(id) && !isInProgram(program, edit);
    const saved = before.length - after.length;
    results.push({
      id,
      name: prompt.name,
      group: PatchGroup.SYSTEM_PROMPTS,
      applied: true,
      details: missing
        ? chalk.yellow(
            `may have no effect, because Claude Code ${ccInstInfo.version} seems to have reworded this prompt`
          )
        : saved === 0
          ? 'same length'
          : `${Math.abs(saved)} ${saved > 0 ? 'fewer' : 'more'} chars`,
    });
  }
  return { edits, results, hashes };
};

// ============================================================================
// Themes
// ============================================================================

const isLightColor = (color: string): boolean => {
  const [r, g, b] = (color.match(/\d+/g) ?? ['255', '255', '255']).map(Number);
  return r * 0.299 + g * 0.587 + b * 0.114 > 127;
};

/** Theme files, by file name, for every theme that differs from stock. */
export const buildThemeFiles = (themes: Theme[]): Record<string, unknown> => {
  const files: Record<string, unknown> = {};
  for (const theme of themes) {
    const stock = DEFAULT_SETTINGS.themes.find(({ id }) => id === theme.id);
    // Monochrome is tweakcc's own theme, so Claude Code has no stock version.
    const base = stock && stock.id !== 'monochrome' ? stock : null;
    const overrides = Object.fromEntries(
      Object.entries(theme.colors).filter(
        ([key, color]) => base?.colors[key as keyof Theme['colors']] !== color
      )
    );
    if (Object.keys(overrides).length === 0) continue;
    let slug = themeSlug(theme.id);
    // "my own" and "my-own" are different themes with the same file name.
    while (files[`${slug}.json`]) slug += '-2';
    files[`${slug}.json`] = {
      name: `${theme.name} (tweakcc)`,
      base: base?.id ?? (isLightColor(theme.colors.text) ? 'dark' : 'light'),
      overrides,
    };
  }
  return files;
};

/**
 * Keeps the user on their theme. A mod can only add themes, so an edited
 * "Dark mode" exists beside Claude Code's own and has to be selected. `files`
 * are the themes in the mod now; none are left after a restore. Answers whether
 * the setting changed.
 */
export const selectTheme = async (files: string[]): Promise<boolean> => {
  const theme = readClaudeCodeTheme();
  const isOurs = theme.startsWith(THEME_PREFIX);
  const id = isOurs ? theme.slice(THEME_PREFIX.length) : themeSlug(theme);
  const isStock = DEFAULT_SETTINGS.themes.some(
    stock => stock.id === id && id !== 'monochrome'
  );
  const wanted = files.includes(`${id}.json`)
    ? THEME_PREFIX + id
    : isOurs
      ? isStock
        ? id
        : 'dark'
      : theme;
  if (wanted === theme) return false;
  const file = claudeSettingsFile();
  const settings = await readClaudeSettings(file);
  await writeClaudeSettings(file, { ...settings, theme: wanted });
  console.log(`Theme in ${file}: ${theme} is now ${wanted}`);
  return true;
};

// ============================================================================
// The mod folder
// ============================================================================

/** Names of on/off text styles in tweakcc's settings, as a mod's Text props. */
const textStyle = (
  styling: string[],
  color: string | null,
  backgroundColor: string | null
): Record<string, unknown> => ({
  ...Object.fromEntries(
    styling.map(name => [name === 'dim' ? 'dimColor' : name, true])
  ),
  ...(color && color !== 'default' ? { color } : {}),
  ...(backgroundColor && backgroundColor !== 'default'
    ? { backgroundColor }
    : {}),
});

const RULES: Record<string, string> = {
  topBottomSingle: '─',
  topBottomDouble: '═',
  topBottomBold: '━',
};

const buildUserMessage = (
  config: Settings['userMessageDisplay']
): ModData['userMessage'] => {
  const { borderStyle, borderColor, backgroundColor } = config;
  const rule = RULES[borderStyle];
  return {
    format: config.format,
    text: textStyle(config.styling, config.foregroundColor, backgroundColor),
    box: {
      paddingX: config.paddingX,
      paddingY: config.paddingY,
      ...(borderStyle === 'none' || rule ? {} : { borderStyle, borderColor }),
      ...(backgroundColor === 'default'
        ? { backgroundColor: 'userMessageBackground' }
        : {}),
      ...(config.fitBoxToContent ? { alignSelf: 'flex-start' } : {}),
    },
    rule: rule ? { char: rule, color: borderColor } : null,
  };
};

const buildHighlighters = (
  highlighters: Settings['inputPatternHighlighters']
): ModData['highlighters'] =>
  highlighters.flatMap(item => {
    if (item.enabled === false || !item.regex) return [];
    const flags = item.regexFlags.includes('g')
      ? item.regexFlags
      : `${item.regexFlags}g`;
    try {
      new RegExp(item.regex, flags);
    } catch (error) {
      console.log(
        chalk.yellow(
          `Skipped the input highlighter "${item.name}": ${(error as Error).message}`
        )
      );
      return [];
    }
    // The prompt box can't invert text, and refuses all of a mod's highlights
    // when one asks for it. Swapping the two colors looks the same.
    const isInverse = item.styling.includes('inverse');
    const style = textStyle(
      item.styling.filter(name => name !== 'inverse'),
      isInverse
        ? (item.backgroundColor ?? 'inverseText')
        : item.foregroundColor,
      isInverse ? (item.foregroundColor ?? 'text') : item.backgroundColor
    );
    return [{ regex: item.regex, flags, style }];
  });

/** The symbol's frames, padded so that each one covers the one before it. */
const buildSymbol = ({
  phases,
  reverseMirror,
  updateInterval,
}: Settings['thinkingStyle']) => {
  if (phases.length === 0) return null;
  const width = Math.max(...phases.map(phase => stringWidth(phase)));
  const frames = phases.map(
    phase => phase + ' '.repeat(width - stringWidth(phase))
  );
  return {
    frames: reverseMirror ? [...frames, ...[...frames].reverse()] : frames,
    intervalMs: updateInterval,
    width,
  };
};

export const buildModData = (
  settings: Settings,
  planned: ReadonlySet<string>,
  prompts: PromptEdit[],
  patchNotes: string[] = []
): ModData => {
  const [before, after = ''] = settings.thinkingVerbs.format.split('{}');
  const hasFormat = planned.has('thinker-format');
  const hasSymbol =
    planned.has('thinker-symbol-chars') ||
    planned.has('thinker-symbol-speed') ||
    planned.has('thinker-symbol-mirror');
  const { misc, subagentModels: models } = settings;
  const isHidden = planned.has('hide-startup-banner');
  const hasMascot = !planned.has('hide-startup-clawd');
  const hasNotes = planned.has('patches-applied-indication');
  const version = hasNotes && misc.showTweakccVersion ? TWEAKCC_VERSION : null;
  const patches = hasNotes && misc.showPatchesApplied ? patchNotes : null;
  return {
    prompts,
    toolsets: planned.has('toolsets')
      ? {
          sets: Object.fromEntries(
            settings.toolsets.map(set => [set.name, set.allowedTools])
          ),
          default: settings.defaultToolset,
          acceptEdits: settings.acceptEditsToolset,
          plan: settings.planModeToolset,
        }
      : null,
    spinner:
      hasFormat || hasSymbol || planned.has('thinking-verbs')
        ? {
            verbs: planned.has('thinking-verbs')
              ? settings.thinkingVerbs.verbs
              : null,
            before: hasFormat ? before : '',
            after: hasFormat ? after.trimEnd() : null,
            symbol: hasSymbol ? buildSymbol(settings.thinkingStyle) : null,
          }
        : null,
    welcome:
      isHidden || !hasMascot || version || patches
        ? { isHidden, hasMascot, tweakccVersion: version, patches }
        : null,
    userMessage: planned.has('user-message-display')
      ? buildUserMessage(settings.userMessageDisplay)
      : null,
    highlighters: planned.has('input-pattern-highlighters')
      ? buildHighlighters(settings.inputPatternHighlighters)
      : [],
    subagentModels: planned.has('subagent-models')
      ? {
          ...(models.plan && { Plan: models.plan }),
          ...(models.explore && { Explore: models.explore }),
          ...(models.generalPurpose && {
            'general-purpose': models.generalPurpose,
          }),
        }
      : {},
    // Claude Code refuses to look for other kinds of files.
    instructionFiles: planned.has('agents-md')
      ? (settings.claudeMdAltNames ?? []).filter(name => name.endsWith('.md'))
      : [],
    acceptPlans: planned.has('auto-accept-plan-mode')
      ? 'always'
      : planned.has('auto-accept-plan-env')
        ? 'env'
        : null,
    showThinking: planned.has('thinking-visibility'),
    hideEditorHint: planned.has('hide-ctrl-g-to-edit'),
    hideLineNumbers: planned.has('suppress-line-numbers'),
    raiseReadLimit: planned.has('increase-file-read-limit'),
    useContextLimit: planned.has('context-limit'),
  };
};

export const getModDir = (): string =>
  path.join(getClaudeConfigDir(), 'skills', MOD_NAME);

/** Says that tweakcc wrote the mod folder, beside its name. */
const MOD_DESCRIPTION =
  'Your tweakcc customizations. Written by tweakcc --apply.';

/** Whether there is a mod folder that tweakcc wrote. */
const isModOurs = (): boolean => {
  try {
    const file = path.join(getModDir(), '.claude-plugin', 'plugin.json');
    const manifest = JSON.parse(fsSync.readFileSync(file, 'utf8'));
    return manifest?.description === MOD_DESCRIPTION;
  } catch {
    return false;
  }
};

/** Whether the mod is installed. Refuses to go on with a folder of others. */
const isModInstalled = (): boolean => {
  if (isModOurs()) return true;
  if (fsSync.existsSync(getModDir()))
    throw new InstallationDetectionError(
      `${getModDir()} was not created by tweakcc. Move it elsewhere and try again.`
    );
  return false;
};

/**
 * Removes the mod when an older Claude Code is patched or restored, which would
 * load it as well. Leaves a folder alone that isn't tweakcc's.
 */
export const retireMod = async (): Promise<void> => {
  // Without a folder, the theme of a half-finished removal can be left.
  if (isModOurs() || !fsSync.existsSync(getModDir())) await removeMod();
};

/** Undoes `applyAsMod`; false when there is nothing to undo. */
export const removeMod = async (): Promise<boolean> => {
  const removed = isModInstalled();
  if (removed) await fs.rm(getModDir(), { recursive: true });
  // Also without a folder: an earlier restore may have failed halfway.
  const hadTheme = await selectTheme([]);
  return removed || hadTheme;
};

const readRuntime = async (): Promise<string> => {
  // This code is bundled into dist/ or dist/lib/, next to or below dist/mod/.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = ['mod/runtime.mjs', '../mod/runtime.mjs']
    .map(relative => path.join(here, relative))
    .find(candidate => fsSync.existsSync(candidate));
  if (!file) throw new Error(`mod/runtime.mjs is missing near ${here}`);
  return fs.readFile(file, 'utf8');
};

/**
 * Claude Code silently ignores a mod with a code file over 1 MiB. A character
 * takes at most 6 bytes here (a control character, as an escape).
 */
const CHARS_PER_FILE = 170_000;

const buildCodeFiles = async (
  data: ModData
): Promise<Record<string, string>> => {
  // Text instead of an object literal: Claude Code analyzes a mod's code as it
  // loads, and hangs on a literal with a few megabytes of prompts.
  const json = JSON.stringify(data);
  const files: Record<string, string> = {};
  let imports = '';
  const names: string[] = [];
  for (let at = 0; at < json.length; at += CHARS_PER_FILE) {
    const name = `data${names.length}`;
    names.push(name);
    imports += `import ${name} from './${name}.js';\n`;
    files[`hooks/${name}.js`] =
      `export default ${JSON.stringify(json.slice(at, at + CHARS_PER_FILE))};\n`;
  }
  files['hooks/register.js'] =
    `${imports}const TWEAKCC_DATA = JSON.parse(${names.join(' + ')});\n${await readRuntime()}`;
  return files;
};

/** Puts `files` in the mod folder; the mod that was there stays if it fails. */
export const installFolder = async (
  files: Record<string, string>
): Promise<void> => {
  const dir = getModDir();
  const hasOld = isModInstalled();
  // Both are next to the mod, because skills/ can be a link to another disk and
  // a folder can't be renamed across disks. Claude Code never loads a folder
  // whose name starts with a dot.
  const draft = path.join(path.dirname(dir), `.tweakcc-${process.pid}`);
  const old = `${draft}-old`;
  try {
    for (const [name, contents] of Object.entries(files)) {
      const file = path.join(draft, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, contents);
    }
    if (hasOld) await fs.rename(dir, old);
    try {
      // Fails on Windows while another program has one of the files open.
      await fs.rename(draft, dir);
    } catch (error) {
      if (hasOld) await fs.rename(old, dir);
      throw error;
    }
    // The new mod is in place, so a leftover is no reason to report a failure.
    await fs
      .rm(old, { recursive: true, force: true })
      .catch(() => console.log(chalk.yellow(`Could not delete ${old}`)));
  } finally {
    await fs.rm(draft, { recursive: true, force: true });
  }
};

const writeMod = async (
  data: ModData,
  themes: Record<string, unknown>
): Promise<void> => {
  const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
  const files: Record<string, string> = {
    '.claude-plugin/plugin.json': json({
      name: MOD_NAME,
      version: '1.0.0',
      description: MOD_DESCRIPTION,
      author: { name: 'Piebald LLC' },
    }),
    'hooks/hooks.json': json({ modules: ['./register.js'] }),
    ...(await buildCodeFiles(data)),
  };
  for (const [name, theme] of Object.entries(themes))
    files[`themes/${name}`] = json(theme);

  await installFolder(files);
  // The mod is in place, so a broken settings.json is no reason to fail.
  await selectTheme(Object.keys(themes)).catch(error =>
    console.log(chalk.yellow(`Could not select your theme: ${error.message}`))
  );
};

/** The counterpart of `applyCustomization` for machine-code builds. */
export const applyAsMod = async (
  config: TweakccConfig,
  ccInstInfo: ClaudeCodeInstallationInfo,
  patchFilter?: string[] | null
): Promise<ApplyCustomizationResult> => {
  const planned = getPlannedPatches(config, ccInstInfo.version, patchFilter);
  const plannedIds = new Set<string>(planned.map(({ id }) => id));
  const { edits, results, hashes } = await collectPromptEdits(
    ccInstInfo,
    patchFilter
  );
  const themes = plannedIds.has('themes')
    ? buildThemeFiles(config.settings.themes)
    : {};

  const patchNotes = results.map(({ name, details }) =>
    stripVTControlCharacters(`${name}: ${details}`)
  );
  await writeMod(
    buildModData(config.settings, plannedIds, edits, patchNotes),
    themes
  );
  await replaceAppliedHashes(hashes);
  // Lets the --install-hook check tell when Claude Code was updated since.
  await recordAppliedBinary(
    ccInstInfo.nativeInstallationPath!,
    ccInstInfo.version
  );

  for (const { id, name, group, description } of planned)
    if (MOD_PATCH_IDS.has(id))
      results.push({ id, name, group, description, applied: true });

  // Only name what the user asked for, not patches that are on by default.
  const byDefault = new Set<string>(
    getPlannedPatches(
      { ...config, settings: DEFAULT_SETTINGS },
      ccInstInfo.version
    ).map(({ id }) => id)
  );
  const unavailable = planned.filter(
    ({ id }) => !byDefault.has(id) && !MOD_PATCH_IDS.has(id)
  );
  if (unavailable.length > 0)
    console.log(
      chalk.yellow(
        `Not available for Claude Code ${ccInstInfo.version} yet: ${unavailable.map(({ name }) => name).join(', ')}`
      )
    );
  if (Object.keys(themes).length > 0)
    console.log(
      'Your themes are listed in /theme with "(tweakcc)" after the name.'
    );

  const updatedConfig = await updateConfigFile(cfg => {
    cfg.changesApplied = true;
    cfg.ccVersion = ccInstInfo.version;
  });
  return { config: updatedConfig, results };
};
