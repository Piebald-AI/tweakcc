import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_SETTINGS } from '../defaultSettings';
import { isAotCompiled } from '../nativeInstallationLoader';
import { Theme } from '../types';
import { buildPromptEdit, buildThemeFiles } from './generate';
import {
  applySwap,
  editRequest,
  ModData,
  On,
  PromptEdit,
  register,
} from './runtime';

const applyEdit = (text: string, edit: PromptEdit | null): string => {
  for (const swaps of edit?.attempts ?? []) {
    const edited = swaps.reduce(applySwap, text);
    if (edited !== text) return edited;
  }
  return text;
};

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
      messages: [{ content: 'old text' }],
    };
    const rewrite = (text: string, idPrefix = '') =>
      idPrefix ? text : text.replace('old', 'new');
    expect(editRequest(request, rewrite)).toBe(true);
    expect(JSON.stringify(request)).toBe(
      '{"system":[{"type":"text","text":"new text"}],"tools":[{"input_schema":{"properties":{"p":{"description":"new text"}}}}],"messages":[{"content":"old text"}]}'
    );
  });
});

describe('register', () => {
  afterEach(() => vi.unstubAllGlobals());

  const load = (data: Partial<ModData>) => {
    vi.stubGlobal('TWEAKCC_DATA', {
      prompts: [],
      toolsets: null,
      spinner: null,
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
        sets: { read: ['Read'], plan: ['Grep'], all: '*' },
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
    await hooks['command.run:toolset']!($, { args: ' all ' }, vi.fn());
    expect(await offered('Bash')).toBe(true);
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

describe('buildThemeFiles', () => {
  it('writes only themes that differ from stock, and only what differs', () => {
    const [dark, light] = structuredClone(DEFAULT_SETTINGS.themes);
    dark.colors.claude = 'rgb(1,2,3)';
    const own: Theme = {
      ...structuredClone(light),
      id: 'my own',
      name: 'Mine',
    };
    expect(buildThemeFiles([dark, light, own])).toEqual({
      'dark.json': {
        name: `${dark.name} (tweakcc)`,
        base: 'dark',
        overrides: { claude: 'rgb(1,2,3)' },
      },
      'my-own.json': {
        name: 'Mine (tweakcc)',
        base: 'light',
        overrides: own.colors,
      },
    });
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
