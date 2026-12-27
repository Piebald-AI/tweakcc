/**
 * The code tweakcc runs inside Claude Code, as a mod.
 *
 * Claude Code 2.1.339+ ships as machine code, so there is no JavaScript left
 * to patch. `generate.ts` writes this file's build output into a plugin folder
 * behind a line that defines TWEAKCC_DATA, and Claude Code calls `register`.
 *
 * Keep this file free of imports, because it is copied as one file. Claude Code
 * also reads the code before running it and refuses a mod in which `$` or `on`
 * has another name, so package.json builds this file without minifying it.
 */

/** Literal text, or the number of a captured `${...}` value. */
export type Token = string | number;

/**
 * Replace one piece of text by another. `from` starts with literal text and
 * alternates literals and captures; capture N is the Nth number. A capture at
 * the end takes the rest of the text.
 */
export interface Swap {
  from: Token[];
  to: Token[];
}

export interface PromptEdit {
  id: string;
  /**
   * Alternatives, best first: the whole prompt, then only the edited lines.
   * The second one keeps an edit working after Anthropic rewords another part
   * of the same prompt.
   */
  attempts: Swap[][];
}

export interface ModData {
  prompts: PromptEdit[];
  toolsets: {
    /** Tool names by toolset; `*` allows every tool. */
    sets: Record<string, string[] | '*'>;
    default: string | null;
    acceptEdits: string | null;
    plan: string | null;
  } | null;
  spinner: {
    /** null keeps Claude Code's own words. */
    verbs: string[] | null;
    before: string;
    /** null keeps Claude Code's own ellipsis. */
    after: string | null;
    /** The symbol's animation; null keeps Claude Code's own. */
    symbol: { frames: string[]; intervalMs: number; width: number } | null;
  } | null;
  /** Claude Code's logo at startup; null leaves it alone. */
  welcome: {
    isHidden: boolean;
    hasMascot: boolean;
    /** null leaves out the "+ tweakcc" part. */
    tweakccVersion: string | null;
    /** What was applied, one line each; null leaves out the whole list. */
    patches: string[] | null;
  } | null;
  userMessage: {
    /** `{}` stands for the message. */
    format: string;
    text: Record<string, unknown>;
    box: Record<string, unknown>;
    /** A line drawn above and below, which no border style of Claude Code has. */
    rule: { char: string; color: string } | null;
  } | null;
  highlighters: {
    regex: string;
    flags: string;
    style: Record<string, unknown>;
  }[];
  /** Models by subagent type. */
  subagentModels: Record<string, string>;
  /** Names to try, in order, in folders without a CLAUDE.md. */
  instructionFiles: string[];
  /** `env` accepts plans only while TWEAKCC_AUTO_ACCEPT_PLAN is set. */
  acceptPlans: 'always' | 'env' | null;
  showThinking: boolean;
  hideEditorHint: boolean;
  hideLineNumbers: boolean;
  raiseReadLimit: boolean;
  useContextLimit: boolean;
}

declare const TWEAKCC_DATA: ModData;

// The slices of Claude Code's mod API used here. The full types are written
// for each Claude Code version and are not published as a package.
interface Api {
  clock: { every(ms: number, run: () => void): { cancel(): void } };
  command: {
    register(spec: Record<string, unknown>): Promise<unknown>;
    run(input: { command: string; args: string }): Promise<unknown>;
  };
  env: {
    get(name: string): Promise<string | undefined>;
    set(name: string, value: string): Promise<unknown>;
  };
  fs: {
    ancestors(request: { names: string[] }): Promise<AncestorFile[]>;
  };
  prompt: {
    paint(args: { text: string; decorations: object[] }): Promise<unknown>;
  };
  state: {
    get(ref: { plugin: string; key: string }): Promise<{ value?: unknown }>;
  };
  ui: {
    ask(question: string, options: string[]): Promise<string>;
    invalidate(event: string): void;
    place(row: { id: string }): Promise<unknown>;
    resolve(e: unknown): Record<string, (props: object) => unknown>;
  };
}
interface AncestorFile {
  dir: string;
  name: string;
  /** The file itself, then the files it imports. */
  parts: { path: string; content: string }[];
}
interface TextBlock {
  type?: string;
  text?: string;
  /** Of a tool call. */
  id?: string;
  name?: string;
  /** Of a tool result. */
  tool_use_id?: string;
  content?: string | TextBlock[];
  /** Of a tool that joined after the conversation started. */
  tool?: { definition?: { input_schema?: unknown } };
}
interface ModelRequest {
  system?: string | TextBlock[];
  tools?: { input_schema?: unknown }[];
  messages?: { role?: string; content: string | TextBlock[] }[];
}
type Next = ((e: unknown) => Promise<unknown>) & {
  origin: { plugin: string };
};
// Each hook states the event and result fields it reads; Claude Code checks
// the real shapes when the hook answers.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Hook = ($: Api, e: any, next: any) => Promise<unknown> | AsyncGenerator;
export type On = (
  event: string,
  matcherOrHook: Record<string, string> | Hook,
  hook?: Hook
) => void;

interface Match {
  start: number;
  end: number;
  captures: string[];
}

/** Finds the first place at or after `pos` where `text` reads like `tokens`. */
function findTokens(text: string, tokens: Token[], pos: number): Match | null {
  const first = tokens[0] as string;
  let start = text.indexOf(first, pos);
  if (start < 0) return null;
  let end = start + first.length;
  const captures: string[] = [];
  // Each literal is taken at its first occurrence after the previous one, which
  // is what a lazy regex would capture. When one is missing, no later start can
  // match either, so there is nothing to retry. A regex would retry anyway, and
  // get very slow on a long prompt with many captures.
  for (let i = 1; i < tokens.length; i += 2) {
    const literal = tokens[i + 1] as string | undefined;
    const at = literal === undefined ? text.length : text.indexOf(literal, end);
    if (at < 0) return null;
    if (i === 1 && literal !== undefined) {
      // The first literal can be a common word. Its last occurrence before the
      // capture is the one that belongs to this prompt.
      start = Math.max(start, text.lastIndexOf(first, at - first.length));
      end = start + first.length;
    }
    // The first one counts where a value occurs twice. A later one can be cut
    // short, when the text after it also occurs inside the value.
    captures[tokens[i] as number] ??= text.slice(end, at);
    end = at + (literal?.length ?? 0);
  }
  return { start, end, captures };
}

/** Finds text that an edit has already changed. */
function findResult(text: string, to: Token[], start: number): Match | null {
  // A value at the start has no text before it to mark where it begins.
  const tokens = typeof to[0] === 'number' ? to.slice(1) : to;
  if (tokens.length === 0) return null;
  const opening = tokens[0] as string;
  const match = findTokens(text, tokens, Math.max(0, start - opening.length));
  // The same value occurs again further on, which tells what to expect here.
  const value = typeof to[0] === 'number' ? match?.captures[to[0]] : undefined;
  return match && value && !text.slice(0, match.start).endsWith(value)
    ? null
    : match;
}

/** Applies `swap` everywhere `text` contains its `from`. */
export function applySwap(text: string, { from, to }: Swap): string {
  let out = '';
  let pos = 0;
  for (;;) {
    const match = findTokens(text, from, pos);
    if (!match) return out + text.slice(pos);
    const { start, captures } = match;
    let { end } = match;
    const replacement = to
      .map(token => (typeof token === 'string' ? token : captures[token]))
      .join('');

    // The same text can come past more than once: a subagent's prompt is seen by
    // two hooks. An edit that adds text still finds its place in the result, and
    // would add it again. In that case, look whether the result is there already.
    const isRepeatable = findTokens(replacement, from, 0) !== null;
    const done = isRepeatable ? findResult(text, to, start) : null;
    const isDone = done !== null && done.start <= start && done.end > start;
    if (isDone) end = Math.max(end, done.end);
    out +=
      text.slice(pos, start) + (isDone ? text.slice(start, end) : replacement);
    pos = end;
  }
}

/** Applies the first attempt of `edit` that fits `text`. */
export function applyEdit(text: string, { attempts }: PromptEdit): string {
  for (const swaps of attempts) {
    const edited = swaps.reduce(applySwap, text);
    if (edited !== text) return edited;
    // Nothing changed because an earlier pass did it already. Going on to the
    // edited lines could change the same line in another part of the prompt.
    const [{ to }] = swaps;
    const literals = to.filter(token => typeof token === 'string');
    if (literals.join('').length >= 20 && findResult(text, to, 0)) return text;
  }
  return text;
}

// Claude Code refuses a mod that passes `$` to anything but a function declared
// at the top level of its file.
async function activeToolset(
  $: Api,
  toolsets: NonNullable<ModData['toolsets']>,
  picked: string | null
): Promise<string | null> {
  if (picked) return picked;
  const { value: mode } = await $.state.get({ plugin: 'engine', key: 'mode' });
  const forMode =
    mode === 'plan'
      ? (await $.env.get('TWEAKCC_TOOLSET_PLAN')) || toolsets.plan
      : mode === 'acceptEdits'
        ? (await $.env.get('TWEAKCC_TOOLSET_ALLOW_EDITS')) ||
          toolsets.acceptEdits
        : mode === 'auto'
          ? await $.env.get('TWEAKCC_TOOLSET_AUTO')
          : null;
  return (
    forMode || (await $.env.get('TWEAKCC_TOOLSET_DEFAULT')) || toolsets.default
  );
}

export function register(on: On): void {
  const {
    prompts,
    toolsets,
    spinner,
    welcome,
    userMessage,
    subagentModels,
    instructionFiles,
    acceptPlans,
    hideLineNumbers,
  } = TWEAKCC_DATA;
  const appliedPrompts = new Set<string>();

  const rewrite = (text: string, idPrefix = ''): string => {
    for (const edit of prompts) {
      if (!edit.id.startsWith(idPrefix)) continue;
      const edited = applyEdit(text, edit);
      if (edited !== text) appliedPrompts.add(edit.id);
      text = edited;
    }
    return text;
  };

  if (prompts.length > 0) {
    on('prompt.compose', async ($, e, next) => {
      const answer = await next(e);
      return {
        ...answer,
        sections: answer.sections.map((section: { text: string }) => ({
          ...section,
          text: rewrite(section.text),
        })),
      };
    });
    on('prompt.attachment', async ($, e, next) => {
      const answer = await next(e);
      return answer.text === null
        ? answer
        : { ...answer, text: rewrite(answer.text) };
    });
    on('skill.prompt', async ($, e, next) => {
      const answer = await next(e);
      return { ...answer, text: rewrite(answer.text) };
    });

    on('command.run', { command: 'tweakcc' }, async () => {
      const list = (applied: boolean) =>
        prompts
          .filter(({ id }) => appliedPrompts.has(id) === applied)
          .map(({ id }) => `  ${id}`)
          .join('\n') || '  (none)';
      return {
        text: `Prompt edits not used so far:\n${list(false)}\nUsed in this session:\n${list(true)}`,
        isTextDisplayOnly: true,
      };
    });
  }

  if (prompts.length > 0 || hideLineNumbers) {
    // With a Claude subscription, the API remembers the conversation and a
    // request holds only what is new: a tool's result, but not the call that
    // names the tool. So the names are collected as the tools run.
    const toolNames = new Map<string, string>();
    on('tool.check', async ($, e, next) => {
      if (e.tool_use_id) toolNames.set(e.tool_use_id, e.tool);
      return next(e);
    });
    on('tool.describe', async ($, e, next) => {
      const answer = await next(e);
      let description = rewrite(answer.description);
      if (hideLineNumbers && e.tool === 'Read')
        description = description.replace(
          'returned using cat -n format, with line numbers starting at 1',
          'returned as raw file content without line-number prefixes'
        );
      return { ...answer, description };
    });

    // Subagent prompts, tool parameter descriptions and the compaction prompt
    // have no event of their own, so they are edited in the finished request.
    // The same goes for line numbers, which Claude Code adds as it builds one.
    on('http.fetch', async ($, e, next: Next) => {
      const body: unknown = e.init?.body;
      if (
        next.origin.plugin !== 'engine' ||
        typeof body !== 'string' ||
        !body.includes('"messages"') ||
        // Amazon Bedrock requests are signed before they get here, and Amazon
        // rejects one whose body no longer fits the signature.
        Object.keys(e.init.headers ?? {}).some(name => /^x-amz-/i.test(name))
      )
        return next(e);
      // An error here would stop the request, so a request that can't be edited
      // is sent as it is. Unedited requests keep their original bytes.
      let edited = body;
      try {
        const request: ModelRequest = JSON.parse(body);
        const hasPromptEdits = editRequest(request, rewrite, toolNames);
        const hasPlainFiles =
          hideLineNumbers && removeLineNumbers(request, toolNames);
        if (hasPromptEdits || hasPlainFiles) edited = JSON.stringify(request);
      } catch {
        // Not a model request.
      }
      return edited === body
        ? next(e)
        : next({ ...e, init: { ...e.init, body: edited } });
    });
  }

  // The toolset picked with /toolset. Changing the permission mode clears it,
  // so that the toolset set for that mode takes over.
  let picked: string | null = null;

  if (toolsets) {
    const names = Object.keys(toolsets.sets);

    on('tool.offer', async ($, e, next) => {
      const allowed =
        toolsets.sets[(await activeToolset($, toolsets, picked)) ?? ''];
      // An entry ending in * allows every tool that starts like it: `mcp__*`.
      const isAllowed = (entry: string) =>
        entry.endsWith('*')
          ? e.tool.startsWith(entry.slice(0, -1))
          : entry === e.tool;
      if (!allowed || allowed === '*' || allowed.some(isAllowed)) {
        const answer = await next(e);
        return { ...answer, breakPromptCache: true };
      }
      // breakPromptCache makes a switch count from the next request. Without
      // it, Claude keeps seeing the old tools until a new conversation.
      return { isOffered: false, breakPromptCache: true };
    });
    on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
      const name = await activeToolset($, toolsets, picked);
      return next(
        name ? { ...e, props: { ...e.props, tail: `[${name}]` } } : e
      );
    });
    on(
      'state.set',
      { plugin: 'engine', key: 'mode' },
      async ($, e, next: Next) => {
        picked = null;
        $.ui.invalidate('tool.offer');
        return next(e);
      }
    );
    on('command.run', { command: 'toolset' }, async ($, e) => {
      let name = e.args.trim();
      if (!name) {
        const current = (await activeToolset($, toolsets, picked)) ?? 'none';
        try {
          name = await $.ui.ask(`Select a toolset (now: ${current})`, names);
        } catch {
          // No dialog in a non-interactive run, or the user closed it.
          return {
            text: `Toolset: ${current}. Available: ${names.join(', ')}`,
          };
        }
      }
      // Unless a toolset has that name, these go back to the mode's toolset.
      const isReset = !names.includes(name) && /^(default|none)$/.test(name);
      if (!names.includes(name) && !isReset)
        return {
          text: `${name} is not a toolset. Available: ${names.join(', ')}`,
        };
      picked = isReset ? null : name;
      $.ui.invalidate('tool.offer');
      $.ui.invalidate('ui.render');
      return {
        text: isReset
          ? 'Toolset cleared; using the mode default.'
          : `Toolset: ${name}`,
      };
    });
  }

  if (spinner) {
    let stockWord = '';
    let verb = '';
    on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
      const { word, suffix } = e.props;
      // This runs on every redraw. Claude Code samples its word once per turn,
      // so a new one is the sign to pick a new verb.
      if (word !== stockWord) {
        stockWord = word;
        verb = spinner.verbs
          ? spinner.verbs[Math.floor(Math.random() * spinner.verbs.length)]
          : word;
      }
      const { symbol } = spinner;
      const stock = await next({
        ...e,
        props: {
          ...e.props,
          // Makes room for a symbol wider than Claude Code's one column.
          word: ' '.repeat((symbol?.width ?? 1) - 1) + spinner.before + verb,
          suffix: spinner.after ?? suffix,
        },
      });
      if (!symbol) return stock;
      // Claude Code's own drawing holds the time and token count, which a mod
      // can't read. So it stays, and the custom symbol covers the stock one.
      const { Box, Text } = $.ui.resolve(e);
      const frame = Math.floor(Date.now() / symbol.intervalMs);
      const text = symbol.frames[frame % symbol.frames.length];
      return Box({
        children: [
          stock,
          Box({
            position: 'absolute',
            // Claude Code leaves an empty row above its spinner.
            top: 1,
            left: 0,
            children: [Text({ color: 'claude', children: [text] })],
          }),
        ],
      });
    });
    const { verbs } = spinner;
    if (verbs && verbs.length > 0)
      // "Worked for 3s". The duration picks the verb, because this runs again
      // for the same line and a random one would change on screen.
      on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
        const verb = verbs[Math.floor(e.props.durationMs) % verbs.length];
        const word = verb.replace(/ing$/, 'ed');
        return next({ ...e, props: { ...e.props, word } });
      });
    if (spinner.symbol) {
      const { intervalMs } = spinner.symbol;
      let animation: { cancel(): void } | null = null;
      on('turn.start', async ($, e, next: Next) => {
        animation?.cancel();
        animation = $.clock.every(intervalMs, () =>
          $.ui.invalidate('ui.render')
        );
        return next(e);
      });
      on('turn.complete', async ($, e, next: Next) => {
        animation?.cancel();
        return next(e);
      });
    }
  }

  if (welcome)
    on('ui.render', { component: 'Welcome' }, async ($, e, next) => {
      const { Box, Text } = $.ui.resolve(e);
      const { version, model, plan, cwd } = e.props;
      const badge = welcome.tweakccVersion
        ? [
            Text({
              color: '#FF8400',
              bold: true,
              children: [`+ tweakcc v${welcome.tweakccVersion}`],
            }),
          ]
        : [];
      const rows = welcome.isHidden
        ? badge
        : welcome.hasMascot
          ? [await next(e), ...badge]
          : [
              Box({
                columnGap: 1,
                children: [
                  Text({ bold: true, children: ['Claude Code'] }),
                  Text({ dimColor: true, children: [`v${version}`] }),
                  ...badge,
                ],
              }),
              Text({ dimColor: true, children: [`${model} · ${plan}`] }),
              Text({ dimColor: true, children: [cwd] }),
            ];
      const bar = () =>
        Text({ color: 'success', bold: true, children: ['┃ '] });
      if (welcome.patches) {
        const title = '✓ tweakcc patches are applied';
        rows.push(
          Box({
            children: [
              bar(),
              Text({ color: 'success', bold: true, children: [title] }),
            ],
          }),
          ...welcome.patches.map(patch =>
            Box({
              children: [
                bar(),
                Text({ dimColor: true, children: [`  * ${patch}`] }),
              ],
            })
          )
        );
      }
      return Box({ flexDirection: 'column', children: rows });
    });

  if (userMessage)
    on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
      // Reports of background tasks and messages from other agents share this
      // component, but the person didn't write them.
      if (e.props.task || e.props.from) return next(e);
      const { Box, Text } = $.ui.resolve(e);
      const { format, text, box, rule } = userMessage;
      const content = format.replaceAll('{}', () => e.props.text.trim());
      const width = box.alignSelf
        ? Math.max(...content.split('\n').map((line: string) => line.length)) +
          2 * Number(box.paddingX ?? 0)
        : (e.viewport?.columns ?? 80) - 4;
      const line = () =>
        rule
          ? [
              Text({
                color: rule.color,
                wrap: 'clip',
                children: [rule.char.repeat(width)],
              }),
            ]
          : [];
      return Box({
        flexDirection: 'column',
        marginTop: 1,
        children: [
          ...line(),
          Box({ ...box, children: [Text({ ...text, children: [content] })] }),
          ...line(),
        ],
      });
    });

  const highlighters = TWEAKCC_DATA.highlighters.map(
    ({ regex, flags, style }) => ({ regex: new RegExp(regex, flags), style })
  );
  if (highlighters.length > 0) {
    const decorate = (text: string): object[] =>
      highlighters.flatMap(({ regex, style }) =>
        [...text.matchAll(regex)].map(({ index, 0: match }) => ({
          start: index,
          end: index + match.length,
          ...style,
        }))
      );
    on('prompt.edit', async ($, e, next) => {
      const box = await next(e);
      return {
        ...box,
        decorations: [...(box.decorations ?? []), ...decorate(box.text)],
      };
    });
    // Text that wasn't typed, such as an earlier prompt brought back with Up.
    on('prompt.change', async ($, e, next: Next) => {
      const decorations = decorate(e.text);
      if (decorations.length > 0)
        await $.prompt.paint({ text: e.text, decorations });
      return next(e);
    });
  }

  if (Object.keys(subagentModels).length > 0)
    on('agent.spawn', async ($, e, next: Next) => {
      const model = subagentModels[e.subagentType];
      // Claude can ask for a model itself, and that wins, as it does over the
      // model an agent's own definition names.
      return next(
        model && !e.model && e.provider.plugin === 'engine'
          ? { ...e, model }
          : e
      );
    });

  if (instructionFiles.length > 0)
    on('prompt.context', async ($, e, next) => {
      const answer = await next(e);
      const files = answer.instructionFiles ?? e.instructionFiles;
      // Another mod rewrote the text, so the files behind it are unknown.
      if (!files) return answer;
      const standard = ['CLAUDE.md', '.claude/CLAUDE.md'];
      const found = await $.fs.ancestors({
        names: [...standard, ...instructionFiles],
      });
      const loaded = new Set(files.map((file: { path: string }) => file.path));
      const merged = [...files];
      for (const dir of new Set(found.map(file => file.dir))) {
        const here = found.filter(file => file.dir === dir);
        // Claude Code reads AGENTS.md by itself when no folder has a CLAUDE.md.
        const isCovered = ({ name, parts }: AncestorFile) =>
          standard.includes(name) || loaded.has(parts[0].path);
        if (here.some(isCovered)) continue;
        const [first] = instructionFiles.flatMap(
          name => here.find(file => file.name === name) ?? []
        );
        const added = first.parts
          .filter(({ path }) => !loaded.has(path))
          .map(({ path, content }) => ({ path, kind: 'project', content }));
        // Outer folders come first, so that inner ones have the last word.
        const at = merged.findIndex(
          file => file.kind === 'project' && file.path.startsWith(`${dir}/`)
        );
        merged.splice(at < 0 ? merged.length : at, 0, ...added);
      }
      return merged.length > files.length
        ? { ...answer, instructionFiles: merged }
        : answer;
    });

  if (acceptPlans)
    on(
      'classic.PermissionRequest',
      { tool_name: 'ExitPlanMode' },
      async ($, e, next: Next) => {
        const isOff = /^(0|false|no|off)?$/i.test(
          (await $.env.get('TWEAKCC_AUTO_ACCEPT_PLAN')) ?? ''
        );
        if (acceptPlans === 'env' && isOff) return next(e);
        return {
          decision: {
            behavior: 'allow',
            // Claude Code asks anyway when the input isn't handed back.
            updatedInput: e.tool_input,
            updatedPermissions: [
              { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
            ],
          },
        };
      }
    );

  if (TWEAKCC_DATA.hideEditorHint)
    on('ui.offer', { id: 'external-editor-hint' }, async () => ({
      isShown: false,
    }));

  if (TWEAKCC_DATA.showThinking) {
    // Without this setting the API sends no thinking text at all. Answering the
    // read changes it for this session only, not in the user's settings file.
    on('settings.read', async ($, e, next) => {
      const read = await next(e);
      if (e.source || !read.value) return read;
      return { value: { showThinkingSummaries: true, ...read.value } };
    });
    const thoughts = new Map<string, string>();
    on('turn.step', async function* ($, e, next) {
      const stream = next(e);
      let thought = '';
      try {
        for (;;) {
          const { value, done } = await stream.next();
          if (!done && value.kind === 'thinking') thought += value.text;
          // The row goes below the latest message, so it's placed when the
          // thinking has ended and what follows isn't in the transcript yet.
          else if (thought && !e.agentId && (done || value.kind !== 'engine')) {
            const id = `thought-${Date.now()}`;
            thoughts.set(id, thought.trim());
            thought = '';
            await $.ui.place({ id });
          }
          if (done) return value;
          yield value;
        }
      } finally {
        // Reached early when the user interrupts; ends the request as well.
        await stream.return?.();
      }
    });
    on('ui.render', { component: 'Placed' }, async ($, e, next) => {
      const thought = thoughts.get(e.props.id);
      if (e.props.plugin !== 'tweakcc' || !thought) return next(e);
      const { Box, Text } = $.ui.resolve(e);
      return Box({
        marginTop: 1,
        children: [
          Text({ dimColor: true, children: ['∴ '] }),
          Text({ children: [thought] }),
        ],
      });
    });
  }

  on('session.start', async ($, e, next: Next) => {
    if (TWEAKCC_DATA.raiseReadLimit)
      await $.env.set('CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS', '1000000');
    const contextLimit =
      TWEAKCC_DATA.useContextLimit &&
      (await $.env.get('CLAUDE_CODE_CONTEXT_LIMIT'));
    if (contextLimit)
      await $.env.set('CLAUDE_CODE_AUTO_COMPACT_WINDOW', contextLimit);
    const color = await $.env.get('TWEAKCC_SESSION_COLOR');
    // Not awaited: a command waits for the session, which waits for this hook.
    if (color) $.command.run({ command: 'color', args: color }).catch(() => {});
    if (prompts.length > 0)
      await $.command.register({
        name: 'tweakcc',
        description: 'Show which tweakcc prompt edits are in use',
      });
    if (toolsets)
      await $.command.register({
        name: 'toolset',
        description: 'Switch the set of tools Claude can use',
        argumentHint: '[name]',
      });
    return next(e);
  });
}

/** Edits a model request in place; answers whether anything changed. */
export function editRequest(
  request: ModelRequest,
  rewrite: (text: string, idPrefix?: string) => string,
  toolNames: ReadonlyMap<string, string> = new Map()
): boolean {
  let changed = false;
  const edit = <K extends string>(
    holder: { [key in K]?: unknown },
    key: K,
    idPrefix?: string
  ) => {
    const text = holder[key];
    if (typeof text !== 'string') return;
    const edited = rewrite(text, idPrefix);
    if (edited === text) return;
    holder[key] = edited;
    changed = true;
  };
  const editBlocks = <K extends string>(
    holder: { [key in K]?: string | TextBlock[] },
    key: K,
    idPrefix?: string
  ) => {
    const blocks = holder[key];
    if (Array.isArray(blocks))
      for (const block of blocks as TextBlock[]) edit(block, 'text', idPrefix);
    else edit(holder, key, idPrefix);
  };
  const editSchema = (schema: unknown) => {
    if (!schema || typeof schema !== 'object') return;
    edit(schema as { description?: unknown }, 'description');
    Object.values(schema).forEach(editSchema);
  };

  for (const { tool, result } of toolResults(request, toolNames))
    if (RETURNS_OWN_WORDS.test(tool)) editBlocks(result, 'content');
  editBlocks(request, 'system');
  for (const tool of request.tools ?? []) editSchema(tool.input_schema);
  const isOwn = ({ role }: { role?: string }) => role === 'system';
  // Claude Code's own words inside the conversation, and tools that joined it.
  for (const message of request.messages?.filter(isOwn) ?? []) {
    editBlocks(message, 'content');
    if (typeof message.content !== 'string')
      for (const { tool } of message.content)
        editSchema(tool?.definition?.input_schema);
  }
  // Claude Code sends some agent prompts, such as the compaction one, as the
  // last message. Other edits stay out of messages, where the same words can
  // be something the user typed or pasted.
  const last = request.messages?.filter(message => !isOwn(message)).at(-1);
  if (last) editBlocks(last, 'content', 'agent-prompt-');
  return changed;
}

/** Tools that answer in Claude Code's own words, not with files or output. */
const RETURNS_OWN_WORDS =
  /^(Agent|Skill|SendMessage|TodoWrite|ToolSearch|Monitor|ScheduleWakeup|(Enter|Exit)(PlanMode|Worktree)|Task(Create|Update|Stop)|Cron(Create|Delete))$/;

/** Every tool result in the conversation, with the name of its tool. */
function* toolResults(
  request: ModelRequest,
  toolNames: ReadonlyMap<string, string>
) {
  const names = new Map<string | undefined, string>(toolNames);
  for (const { content } of request.messages ?? []) {
    if (typeof content === 'string') continue;
    for (const block of content) {
      if (block.type === 'tool_use') names.set(block.id, block.name ?? '');
      const tool = names.get(block.tool_use_id);
      if (block.type === 'tool_result' && tool) yield { tool, result: block };
    }
  }
}

/** Takes the numbers off the lines of files Claude has read. */
export function removeLineNumbers(
  request: ModelRequest,
  toolNames: ReadonlyMap<string, string> = new Map()
): boolean {
  let changed = false;
  const strip = (text: string | undefined) => {
    const plain = text?.replace(/^ *\d+(\t|→)/gm, '');
    if (plain !== text) changed = true;
    return plain;
  };
  for (const { tool, result } of toolResults(request, toolNames)) {
    if (tool !== 'Read') continue;
    if (typeof result.content === 'string')
      result.content = strip(result.content);
    else for (const part of result.content ?? []) part.text = strip(part.text);
  }
  return changed;
}
