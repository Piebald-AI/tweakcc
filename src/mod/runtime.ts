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
 * Replace one piece of text by another. `from` starts and ends with literal
 * text and alternates literals and captures; capture N is the Nth number.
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
}

declare const TWEAKCC_DATA: ModData;

// The slices of Claude Code's mod API used here. The full types are written
// for each Claude Code version and are not published as a package.
interface Api {
  clock: { every(ms: number, run: () => void): { cancel(): void } };
  command: { register(spec: Record<string, unknown>): Promise<unknown> };
  env: { get(name: string): Promise<string | undefined> };
  state: {
    get(ref: { plugin: string; key: string }): Promise<{ value?: unknown }>;
  };
  ui: {
    ask(question: string, options: string[]): Promise<string>;
    invalidate(event: string): void;
    resolve(e: unknown): Record<string, (props: object) => unknown>;
  };
}
interface TextBlock {
  type?: string;
  text?: string;
}
interface ModelRequest {
  system?: string | TextBlock[];
  tools?: { input_schema?: unknown }[];
  messages?: { content: string | TextBlock[] }[];
}
type Next = ((e: unknown) => Promise<unknown>) & {
  origin: { plugin: string };
};
// Each hook states the event and result fields it reads; Claude Code checks
// the real shapes when the hook answers.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Hook = ($: Api, e: any, next: any) => Promise<unknown>;
export type On = (
  event: string,
  matcherOrHook: Record<string, string> | Hook,
  hook?: Hook
) => void;

/** Applies `swap` everywhere `text` contains its `from`. */
export function applySwap(text: string, { from, to }: Swap): string {
  let out = '';
  let pos = 0;
  for (;;) {
    let start = text.indexOf(from[0] as string, pos);
    if (start < 0) break;
    let end = start + (from[0] as string).length;
    const captures: string[] = [];
    let found = true;
    // Each literal is taken at its first occurrence after the previous one,
    // which is what a lazy regex would capture. When one is missing, no later
    // start can match either, so there is nothing to retry. A regex would
    // retry anyway, and get very slow on a long prompt with many captures.
    for (let i = 2; i < from.length; i += 2) {
      const literal = from[i] as string;
      const at = text.indexOf(literal, end);
      if (at < 0) {
        found = false;
        break;
      }
      if (i === 2) {
        // The first literal can be a common word. Its last occurrence before
        // the capture is the one that belongs to this prompt.
        const first = from[0] as string;
        start = Math.max(start, text.lastIndexOf(first, at - first.length));
        end = start + first.length;
      }
      captures.push(text.slice(end, at));
      end = at + literal.length;
    }
    if (!found) break;

    const original = text.slice(start, end);
    const replacement = to
      .map(token => (typeof token === 'string' ? token : captures[token]))
      .join('');
    // An edit that only adds text still contains the original, so it would be
    // added again each time the same text comes past (a subagent's prompt is
    // seen by more than one hook). Leave text alone that already has the edit.
    const offset = replacement.indexOf(original);
    const alreadyEdited =
      offset >= 0 &&
      start >= offset &&
      text.startsWith(replacement, start - offset);
    out += text.slice(pos, start) + (alreadyEdited ? original : replacement);
    pos = end;
  }
  return out + text.slice(pos);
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
  const { prompts, toolsets, spinner } = TWEAKCC_DATA;
  const appliedPrompts = new Set<string>();

  const rewrite = (text: string, idPrefix = ''): string => {
    for (const { id, attempts } of prompts) {
      if (!id.startsWith(idPrefix)) continue;
      for (const swaps of attempts) {
        const edited = swaps.reduce(applySwap, text);
        if (edited === text) continue;
        appliedPrompts.add(id);
        text = edited;
        break;
      }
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
    on('tool.describe', async ($, e, next) => {
      const answer = await next(e);
      return { ...answer, description: rewrite(answer.description) };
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

    // Subagent prompts, tool parameter descriptions and the compaction prompt
    // have no event of their own, so they are edited in the finished request.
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
        if (editRequest(request, rewrite)) edited = JSON.stringify(request);
      } catch {
        // Not a model request.
      }
      return edited === body
        ? next(e)
        : next({ ...e, init: { ...e.init, body: edited } });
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

  // The toolset picked with /toolset. Changing the permission mode clears it,
  // so that the toolset set for that mode takes over.
  let picked: string | null = null;

  if (toolsets) {
    const names = Object.keys(toolsets.sets);

    on('tool.offer', async ($, e, next) => {
      const allowed =
        toolsets.sets[(await activeToolset($, toolsets, picked)) ?? ''];
      if (!allowed || allowed === '*' || allowed.includes(e.tool)) {
        const answer = await next(e);
        return { ...answer, breakPromptCache: true };
      }
      // breakPromptCache makes a switch count from the next request. Without
      // it, Claude keeps seeing the old tools until a new conversation.
      return { isOffered: false, breakPromptCache: true };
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
      if (!names.includes(name))
        return {
          text: `${name} is not a toolset. Available: ${names.join(', ')}`,
        };
      picked = name;
      $.ui.invalidate('tool.offer');
      return { text: `Toolset: ${name}` };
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

  on('session.start', async ($, e, next: Next) => {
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
  rewrite: (text: string, idPrefix?: string) => string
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

  editBlocks(request, 'system');
  for (const tool of request.tools ?? []) editSchema(tool.input_schema);
  // Claude Code sends some agent prompts, such as the compaction one, as the
  // last message. Other edits stay out of messages, where the same words can
  // be something the user typed or pasted.
  const last = request.messages?.at(-1);
  if (last) editBlocks(last, 'content', 'agent-prompt-');
  return changed;
}
