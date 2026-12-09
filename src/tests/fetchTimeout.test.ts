import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadStringsFile } from '../systemPromptDownload';
import {
  fetchCommunityTheme,
  fetchCommunityThemeIndex,
} from '../communityThemes';

// A server that accepts the connection and never answers is simulated by a
// fetch that only settles when the caller's AbortSignal fires.
const stubStalledFetch = () => {
  const seen: (AbortSignal | null | undefined)[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: unknown, init?: RequestInit) => {
      seen.push(init?.signal);
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason)
        );
      });
    })
  );
  return seen;
};

describe('network requests carry a timeout', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('downloadStringsFile', async () => {
    const seen = stubStalledFetch();
    void downloadStringsFile('0.0.0-timeout-test').catch(() => {});
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toBeInstanceOf(AbortSignal);
  });

  it('fetchCommunityThemeIndex', async () => {
    const seen = stubStalledFetch();
    void fetchCommunityThemeIndex().catch(() => {});
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toBeInstanceOf(AbortSignal);
  });

  it('fetchCommunityTheme', async () => {
    const seen = stubStalledFetch();
    void fetchCommunityTheme('x').catch(() => {});
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toBeInstanceOf(AbortSignal);
  });
});
