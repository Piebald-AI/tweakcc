import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_SETTINGS } from '../defaultSettings';
import { isAotCompiled } from '../nativeInstallationLoader';
import { Settings, Theme } from '../types';
import {
  getCurrentClaudeCodeTheme,
  readClaudeCodeTheme,
  setCurrentClaudeCodeTheme,
} from '../utils';
import {
  buildModData,
  buildPromptEdit,
  buildThemeFiles,
  getModDir,
  installFolder,
  retireMod,
  selectTheme,
} from './generate';
import {
  applyEdit as applyPromptEdit,
  applySwap,
  editRequest,
  ModData,
  On,
  PromptEdit,
  register,
  removeLineNumbers,
} from './runtime';

const applyEdit = (text: string, edit: PromptEdit | null): string =>
  edit ? applyPromptEdit(text, edit) : text;

describe('prompt edits', () => {
  const before =
    'Use the ${READ_TOOL} tool to read files.\nNever guess a \\`path\\`.\nKeep answers short and clear.';
  const sent =
    'Intro.\n\nUse the Read tool to read files.\nNever guess a `path`.\nKeep answers short and clear.\n\nOutro.';

  it('keeps the value Claude Code put in place of an expression', () => {
    const after = before.replace('to read files', 'for every file');
    expect(
      applyEdit(sent, buildPromptEdit('system-prompt-x', before, after))
    ).toBe(sent.replace('to read files', 'for every file'));
  });

  it('still applies when another line of the prompt was reworded', () => {
    const reworded = sent.replace('Never guess a `path`.', 'Check each path.');
    const after = before.replace('short and clear', 'long and winding');
    expect(
      applyEdit(reworded, buildPromptEdit('system-prompt-x', before, after))
    ).toBe(reworded.replace('short and clear', 'long and winding'));
  });

  it('adds text once, however often the prompt comes past', () => {
    const edit = buildPromptEdit(
      'system-prompt-x',
      before,
      `Always be kind.\n${before}\nSay please.`
    );
    const once = applyEdit(sent, edit);
    expect(once).toContain('Always be kind.\nUse the Read tool');
    expect(once).toContain('clear.\nSay please.');
    expect(applyEdit(once, edit)).toBe(once);
  });

  it('deletes a prompt', () => {
    expect(
      applyEdit(sent, buildPromptEdit('system-prompt-x', before, ''))
    ).toBe('Intro.\n\n\n\nOutro.');
  });

  it('adds a list item once, though the next one starts the same way', () => {
    const list =
      '# Rules\n - Never guess a path. ${A}\n - Be brief. ${B}\nEnd.';
    const edit = buildPromptEdit(
      'x',
      list,
      list.replace(' - Be brief', ' - Be kind.\n - Be brief')
    );
    const once = applyEdit(list.replace(/\$\{.\}/g, 'v'), edit);
    expect(once.match(/Be kind/g)).toHaveLength(1);
    expect(applyEdit(once, edit)).toBe(once);
  });

  it('puts a value in front once', () => {
    const edit = buildPromptEdit(
      'x',
      'Use the ${READ} tool to read files.',
      '${READ}: Use the ${READ} tool to read files.'
    );
    const once = applyEdit('Use the Read tool to read files.', edit);
    expect(once).toBe('Read: Use the Read tool to read files.');
    expect(applyEdit(once, edit)).toBe(once);
    // Something else in front that ends the same way isn't the edit.
    expect(applyEdit('Note: Use the Read tool to read files.', edit)).toBe(
      'Note: Read: Use the Read tool to read files.'
    );
  });

  it('knows a value whose end looks like the text after it', () => {
    const before = 'Use model ${MODEL} for this task.';
    const edit = buildPromptEdit(
      'x',
      before,
      `\${MODEL}: ${before} Model: \${MODEL}.`
    );
    const once = applyEdit('Use model claude-4.6 for this task.', edit);
    expect(once).toBe(
      'claude-4.6: Use model claude-4.6 for this task. Model: claude-4.6.'
    );
    expect(applyEdit(once, edit)).toBe(once);
  });

  it('adds text after a value that ends the prompt, once', () => {
    const open = 'These are the rules of this place:\n${RULES}';
    const edit = buildPromptEdit('x', open, `${open}\nBe kind.`);
    const text = 'Intro.\nThese are the rules of this place:\n1. No.';
    const once = applyEdit(text, edit);
    expect(once).toBe(`${text}\nBe kind.`);
    // Later the same text comes past as part of a longer one.
    expect(applyEdit(`${once}\nMore.`, edit)).toBe(`${once}\nMore.`);
    // Deleting the prompt must not delete what follows it.
    expect(buildPromptEdit('x', open, '')).toBeNull();
    const twice = `Rules: \${RULES}\n${open}`;
    const repeated = 'Rules: 1.\nThese are the rules of this place:\n1.\nMore.';
    expect(
      applyEdit(repeated, buildPromptEdit('x', twice, `${twice}\nBe kind.`))
    ).toBe(`${repeated}\nBe kind.`);
    // The end of a line isn't the end of the prompt, so nothing is guessed.
    const middle = `${open}\nThe last line has plenty of text in it.`;
    const reworded = `${text}\nThe last line is new.`;
    const inside = buildPromptEdit(
      'x',
      middle,
      middle.replace('${RULES}', '${RULES} Really.')
    );
    expect(applyEdit(reworded, inside)).toBe(reworded);
  });

  it('does not take an unchanged last value for the end of the text', () => {
    const before = 'Read ${A} first, then read ${B} as well. ${C}';
    const after = 'Read ${A} first, then ${A} again. ${C}';
    expect(
      applyEdit(
        'Read a first, then read b as well. c Outro.',
        buildPromptEdit('x', before, after)
      )
    ).toBe('Read a first, then a again. c Outro.');
  });

  it('does not delete both copies of a line when one was deleted', () => {
    const line = 'Never guess the path of a file.\n';
    const before = `# One\n${line}# Two\n${line}The end of this prompt.`;
    const after = `# One\n${line}# Two\nThe end of this prompt.`;
    const edit = buildPromptEdit('x', before, after);
    expect(applyEdit(before, edit)).toBe(after);
    const reworded = before.replace('# One', '# Uno');
    expect(applyEdit(reworded, edit)).toBe(reworded);
  });

  it('refuses edits whose result it cannot know', () => {
    const newValue = before.replace('${READ_TOOL}', '${WRITE_TOOL}');
    expect(buildPromptEdit('system-prompt-x', before, newValue)).toBeNull();
    expect(buildPromptEdit('system-prompt-x', 'Read', 'Write')).toBeNull();
  });

  it('does not stretch a match back to an earlier, unrelated phrase', () => {
    const text = 'Use the shell.\nUse the Read tool to read files.';
    const swap = {
      from: ['Use the ', 0, ' tool to read files.'],
      to: ['Files need ', 0, '.'],
    };
    expect(applySwap(text, swap)).toBe('Use the shell.\nFiles need Read.');
  });

  it('edits prompts and parameters in a request, not what the user wrote', () => {
    const request = {
      system: [{ type: 'text', text: 'old text' }],
      tools: [
        { input_schema: { properties: { p: { description: 'old text' } } } },
      ],
      messages: [
        {
          content: [
            { type: 'tool_use', id: 'plan', name: 'EnterPlanMode' },
            { type: 'tool_use', id: 'file', name: 'Read' },
          ],
        },
        {
          content: [
            { type: 'tool_result', tool_use_id: 'plan', content: 'old text' },
            { type: 'tool_result', tool_use_id: 'file', content: 'old text' },
          ],
        },
        { role: 'user', content: 'old text' },
        {
          role: 'system',
          content: [
            { type: 'text', text: 'old text' },
            {
              type: 'tool_addition',
              tool: {
                definition: { input_schema: { description: 'old text' } },
              },
            },
          ],
        },
      ],
    };
    const rewrite = (text: string, idPrefix = '') =>
      idPrefix ? text : text.replace('old', 'new');
    expect(editRequest(request, rewrite)).toBe(true);
    expect(request).toMatchObject({
      system: [{ text: 'new text' }],
      tools: [
        { input_schema: { properties: { p: { description: 'new text' } } } },
      ],
      messages: [
        {},
        { content: [{ content: 'new text' }, { content: 'old text' }] },
        { content: 'old text' },
        {
          content: [
            { text: 'new text' },
            {
              tool: {
                definition: { input_schema: { description: 'new text' } },
              },
            },
          ],
        },
      ],
    });
  });
});

describe('register', () => {
  afterEach(() => vi.unstubAllGlobals());

  const load = (data: Partial<ModData>) => {
    vi.stubGlobal('TWEAKCC_DATA', {
      ...buildModData(DEFAULT_SETTINGS, new Set(), []),
      ...data,
    });
    const hooks: Record<string, Parameters<On>[2]> = {};
    register((event, matcher, hook) => {
      const name = typeof matcher === 'function' ? '' : matcher.command;
      hooks[event + (name ? `:${name}` : '')] =
        typeof matcher === 'function' ? matcher : hook;
    });
    return hooks;
  };

  it('offers the tools of the picked toolset until the mode changes', async () => {
    let mode = 'default';
    const $ = {
      env: { get: async () => undefined },
      state: { get: async () => ({ value: mode }) },
      ui: { invalidate: vi.fn(), ask: vi.fn() },
    } as unknown as Parameters<NonNullable<Parameters<On>[2]>>[0];
    const hooks = load({
      toolsets: {
        sets: { read: ['Read', 'mcp__a__*'], plan: ['Grep'], all: '*' },
        default: 'read',
        acceptEdits: null,
        plan: 'plan',
      },
    });
    const offered = async (tool: string) =>
      (
        (await hooks['tool.offer']!($, { tool }, async () => ({
          isOffered: true,
        }))) as { isOffered: boolean }
      ).isOffered;

    expect(await offered('Read')).toBe(true);
    expect(await offered('Bash')).toBe(false);
    expect(await offered('mcp__a__find')).toBe(true);
    expect(await offered('mcp__b__find')).toBe(false);
    await hooks['command.run:toolset']!($, { args: ' all ' }, vi.fn());
    expect(await offered('Bash')).toBe(true);
    await hooks['command.run:toolset']!($, { args: 'default' }, vi.fn());
    expect(await offered('Bash')).toBe(false);
    await hooks['command.run:toolset']!($, { args: 'all' }, vi.fn());
    mode = 'plan';
    await hooks['state.set']!($, {}, vi.fn());
    expect(await offered('Bash')).toBe(false);
    expect(await offered('Grep')).toBe(true);
  });

  it('leaves requests alone that it cannot read or that are signed', async () => {
    const hooks = load({
      prompts: [
        { id: 'x', attempts: [[{ from: ['old text'], to: ['new text'] }]] },
      ],
    });
    const body = '{"system":"old text","messages":[]}';
    const send = async (init: object) => {
      const next = Object.assign(vi.fn(), { origin: { plugin: 'engine' } });
      await hooks['http.fetch']!({} as never, { init }, next);
      return next.mock.calls[0][0].init.body;
    };
    expect(await send({ body })).toBe('{"system":"new text","messages":[]}');
    expect(await send({ body: '{"messages" broken' })).toBe(
      '{"messages" broken'
    );
    expect(await send({ body, headers: { 'X-Amz-Date': 'now' } })).toBe(body);
  });
});

describe('register: features besides prompts', () => {
  afterEach(() => vi.unstubAllGlobals());

  type Hook = NonNullable<Parameters<On>[2]>;
  /** Loads a mod with these settings; hooks by event, then by component. */
  const load = (
    planned: string[],
    change: (settings: Settings) => void = () => {}
  ) => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    change(settings);
    vi.stubGlobal('TWEAKCC_DATA', buildModData(settings, new Set(planned), []));
    const hooks: Record<string, Hook> = {};
    register((event, matcher, hook) => {
      if (typeof matcher === 'function') hooks[event] = matcher;
      else hooks[`${event}:${Object.values(matcher).at(-1)}`] = hook!;
    });
    return hooks;
  };
  const api = (parts: object) => parts as Parameters<Hook>[0];
  const passOn = async (e: unknown) => e;

  it('loads nothing it was not asked for', () => {
    expect(Object.keys(load([]))).toEqual(['session.start']);
  });

  it("uses a subagent's model unless Claude asked for another", async () => {
    const hook = load(['subagent-models'], ({ subagentModels }) => {
      subagentModels.explore = 'my-model';
    })['agent.spawn'];
    const spawn = { subagentType: 'Explore', provider: { plugin: 'engine' } };
    expect(await hook(api({}), spawn, passOn)).toMatchObject({
      model: 'my-model',
    });
    for (const other of [
      { ...spawn, model: 'haiku' },
      { ...spawn, subagentType: 'Plan' },
      { ...spawn, provider: { plugin: 'someone-else' } },
    ])
      expect(await hook(api({}), other, passOn)).toBe(other);
  });

  it('reads the first alternative in each folder without CLAUDE.md', async () => {
    const hook = load(['agents-md'], settings => {
      settings.claudeMdAltNames = ['AGENTS.md', 'GEMINI.md', 'rules.txt'];
    })['prompt.context'];
    const file = (dir: string, name: string) => ({
      dir,
      name,
      parts: [{ path: `${dir}/${name}`, content: name }],
    });
    const ancestors = vi.fn(async () => [
      file('/a', 'AGENTS.md'),
      file('/a/b', 'CLAUDE.md'),
      file('/a/b', 'AGENTS.md'),
      file('/a/b/c', 'GEMINI.md'),
      file('/a/b/c', 'AGENTS.md'),
      file('/a/b/c/d', 'AGENTS.md'),
    ]);
    const loaded = [
      { path: '/home/CLAUDE.md', kind: 'user' },
      { path: '/a/b/CLAUDE.md', kind: 'project' },
      { path: '/a/b/c/d/AGENTS.md', kind: 'project' },
    ];
    const answer = (await hook(
      api({ fs: { ancestors } }),
      { instructionFiles: loaded },
      passOn
    )) as { instructionFiles: { path: string }[] };
    expect(answer.instructionFiles.map(({ path }) => path)).toEqual([
      '/home/CLAUDE.md',
      '/a/AGENTS.md',
      '/a/b/CLAUDE.md',
      '/a/b/c/AGENTS.md',
      '/a/b/c/d/AGENTS.md',
    ]);
    // Claude Code rejects the whole lookup over a name like rules.txt.
    expect(ancestors.mock.calls[0]).toEqual([
      { names: ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md', 'GEMINI.md'] },
    ]);
  });

  it('accepts plans, or only while the variable says so', async () => {
    const request = { tool_input: { plan: 'p' } };
    const accepts = async (patch: string, value?: string) => {
      const hook = load([patch])['classic.PermissionRequest:ExitPlanMode'];
      const answer = await hook(
        api({ env: { get: async () => value } }),
        request,
        passOn
      );
      return answer !== request;
    };
    expect(await accepts('auto-accept-plan-mode')).toBe(true);
    expect(await accepts('auto-accept-plan-env')).toBe(false);
    expect(await accepts('auto-accept-plan-env', 'off')).toBe(false);
    expect(await accepts('auto-accept-plan-env', '1')).toBe(true);
  });

  it('highlights matches with styles the prompt box can draw', async () => {
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    const hook = load(['input-pattern-highlighters'], settings => {
      const base = {
        name: '',
        format: '{MATCH}',
        regexFlags: '',
        backgroundColor: null,
        enabled: true,
      };
      settings.inputPatternHighlighters = [
        {
          ...base,
          regex: '#\\w+',
          styling: ['inverse'],
          foregroundColor: 'red',
        },
        { ...base, regex: '(', styling: [], foregroundColor: 'red' },
      ];
    })['prompt.edit'];
    const box = await hook(api({}), { text: 'a #b #c' }, passOn);
    quiet.mockRestore();
    const style = { color: 'inverseText', backgroundColor: 'red' };
    expect(box).toMatchObject({
      decorations: [
        { start: 2, end: 4, ...style },
        { start: 5, end: 7, ...style },
      ],
    });
  });

  it('shows thinking below the message it belongs to', async () => {
    const place = vi.fn(async () => {});
    const run = async (agentId?: string) => {
      const hook = load(['thinking-visibility'])['turn.step'];
      const seen: string[] = [];
      const stream = hook(
        api({ ui: { place } }),
        { agentId },
        async function* () {
          for (const chunk of [
            { kind: 'thinking', text: 'a' },
            { kind: 'thinking', text: 'b' },
            { kind: 'engine' },
            { kind: 'text', text: 'c' },
          ]) {
            yield chunk;
            seen.push(`${chunk.kind}:${place.mock.calls.length}`);
          }
          return 'result';
        }
      ) as AsyncGenerator;
      let step = await stream.next();
      while (!step.done) step = await stream.next();
      expect(step.value).toBe('result');
      return seen;
    };
    // Placed once, after the thinking and before the text is passed on.
    expect(await run()).toEqual([
      'thinking:0',
      'thinking:0',
      'engine:0',
      'text:1',
    ]);
    place.mockClear();
    await run('some-subagent');
    expect(place).not.toHaveBeenCalled();
  });

  it('knows the tool of a result whose call the API already has', async () => {
    const hooks = load(['suppress-line-numbers']);
    await hooks['tool.check'](
      api({}),
      { tool: 'Read', tool_use_id: 'r' },
      passOn
    );
    const send = async (id: string) => {
      const result = { type: 'tool_result', tool_use_id: id, content: '1\ta' };
      const body = JSON.stringify({ messages: [{ content: [result] }] });
      const next = Object.assign(vi.fn(), { origin: { plugin: 'engine' } });
      await hooks['http.fetch'](api({}), { init: { body } }, next);
      const sent = JSON.parse(next.mock.calls[0][0].init.body);
      return sent.messages[0].content[0].content;
    };
    expect(await send('r')).toBe('a');
    expect(await send('unknown')).toBe('1\ta');
  });

  it('takes line numbers off files, and nothing else', () => {
    const request = {
      messages: [
        {
          content: [
            { type: 'tool_use', id: 'r', name: 'Read' },
            { type: 'tool_use', id: 'b', name: 'Bash' },
          ],
        },
        {
          content: [
            { type: 'tool_result', tool_use_id: 'r', content: '1\ta\n2\t7\tb' },
            { type: 'tool_result', tool_use_id: 'b', content: '1\ta' },
            { type: 'text', text: '1\ta' },
          ],
        },
      ],
    };
    expect(removeLineNumbers(request)).toBe(true);
    expect(request.messages[1].content).toEqual([
      { type: 'tool_result', tool_use_id: 'r', content: 'a\n7\tb' },
      { type: 'tool_result', tool_use_id: 'b', content: '1\ta' },
      { type: 'text', text: '1\ta' },
    ]);
  });
});

describe('buildThemeFiles', () => {
  it('writes only themes that differ from stock, and only what differs', () => {
    const [dark, light] = structuredClone(DEFAULT_SETTINGS.themes);
    dark.colors.claude = 'rgb(1,2,3)';
    const own: Theme = {
      ...structuredClone(light),
      id: 'my own',
      name: 'Mine',
    };
    const similar = { ...own, id: 'my-own' };
    expect(Object.keys(buildThemeFiles([own, similar]))).toEqual([
      'my%20own.json',
      'my-own.json',
    ]);
    expect(buildThemeFiles([dark, light, own])).toEqual({
      'dark.json': {
        name: `${dark.name} (tweakcc)`,
        base: 'dark',
        overrides: { claude: 'rgb(1,2,3)' },
      },
      'my%20own.json': {
        name: 'Mine (tweakcc)',
        base: 'light',
        overrides: own.colors,
      },
    });
  });
});

describe('files in the Claude Code folder', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tweakcc-theme-'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true });
  });

  it('keeps the installed mod when the new one cannot take its place', async () => {
    const mod = (text: string) => ({
      'hooks/data0.js': text,
      '.claude-plugin/plugin.json': JSON.stringify({
        description: 'Your tweakcc customizations. Written by tweakcc --apply.',
      }),
    });
    const installed = () =>
      fs.readFile(path.join(getModDir(), 'hooks/data0.js'), 'utf8');
    await installFolder(mod('one'));
    await installFolder(mod('two'));
    expect(await installed()).toBe('two');

    const { rename } = fs;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      // Only the new folder is held open by another program.
      if (/\.tweakcc-\d+$/.test(String(from))) throw new Error('EPERM');
      return rename(from, to);
    });
    await expect(installFolder(mod('three'))).rejects.toThrow('EPERM');
    expect(await installed()).toBe('two');
    expect(await fs.readdir(path.dirname(getModDir()))).toEqual(['tweakcc']);

    vi.mocked(fs.rename).mockRestore();
    const { rm } = fs;
    vi.spyOn(fs, 'rm').mockImplementation(async (folder, options) => {
      if (String(folder).endsWith('-old')) throw new Error('EACCES');
      return rm(folder, options);
    });
    await installFolder(mod('four'));
    expect(await installed()).toBe('four');
  });

  const after = async (theme: string | undefined, files: string[]) => {
    const file = path.join(dir, 'settings.json');
    await fs.writeFile(file, JSON.stringify({ theme, model: 'opus' }));
    await selectTheme(files);
    const settings = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(settings.model).toBe('opus');
    return settings.theme;
  };

  it('switches to the edited copy of the theme in use, and back', async () => {
    expect(await after('dark', ['dark.json'])).toBe('custom:tweakcc:dark');
    expect(await after('light', ['dark.json'])).toBe('light');
    expect(await after('custom:tweakcc:dark', [])).toBe('dark');
    expect(await after('custom:tweakcc:mine', ['mine.json'])).toBe(
      'custom:tweakcc:mine'
    );
    // A theme that exists nowhere else has no stock version to go back to.
    expect(await after('custom:tweakcc:mine', [])).toBe('dark');
    expect(await after('custom:other:dark', [])).toBe('custom:other:dark');
  });

  it('selects a theme from the menu, with or without settings.json', async () => {
    const write = (file: string, data: object) =>
      fs.writeFile(path.join(dir, file), JSON.stringify(data));
    await write('.claude.json', { theme: 'dark', keep: 1 });
    setCurrentClaudeCodeTheme('light');
    expect(
      JSON.parse(await fs.readFile(path.join(dir, '.claude.json'), 'utf8'))
    ).toEqual({ theme: 'light', keep: 1 });

    await write('settings.json', { theme: 'dark' });
    setCurrentClaudeCodeTheme('light');
    expect(readClaudeCodeTheme()).toBe('light');
    await fs.mkdir(path.join(getModDir(), 'themes'), { recursive: true });
    await write('skills/tweakcc/themes/my%20own.json', {});
    setCurrentClaudeCodeTheme('my own');
    expect(readClaudeCodeTheme()).toBe('custom:tweakcc:my%20own');
    // The menu's previews look the theme up by its own ID.
    expect(getCurrentClaudeCodeTheme()).toBe('my own');
  });

  it('resets the theme of a mod that is gone, for older versions too', async () => {
    const file = path.join(dir, 'settings.json');
    await fs.writeFile(file, '{"theme":"custom:tweakcc:dark"}');
    await retireMod();
    expect(readClaudeCodeTheme()).toBe('dark');
  });

  it('finds the theme where older versions kept it', async () => {
    await fs.writeFile(path.join(dir, '.claude.json'), '{"theme":"light"}');
    expect(await after(undefined, ['light.json'])).toBe('custom:tweakcc:light');
  });
});

describe('isAotCompiled', () => {
  it('needs a valid program header, not just its name', async () => {
    const file = path.join(os.tmpdir(), `tweakcc-aot-${process.pid}`);
    const program = Buffer.alloc(300, 0xff);
    // How Bun's own loader mentions the name in older, JavaScript builds.
    program.write('BUNAOT01', 10);
    try {
      await fs.writeFile(file, program);
      expect(await isAotCompiled(file)).toBe(false);

      program.write('BUNAOT01', 100);
      program.writeBigUInt64LE(200n, 132); // size
      program.writeBigUInt64LE(64n, 140); // code offset
      program.writeBigUInt64LE(100n, 148); // code size
      await fs.writeFile(file, program);
      expect(await isAotCompiled(file)).toBe(true);
    } finally {
      await fs.rm(file, { force: true });
    }
  });
});
