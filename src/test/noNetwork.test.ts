import { describe, expect, it, vi } from 'vitest';

// No test reaches the network (mw-b858s1f): the shared setup file replaces
// fetch, so a test that needs an answer stubs its own. The .invalid names never
// resolve, so a real fetch here could reach nothing either.

describe('an unreplaced fetch in a test', () => {
  it.each([
    ['a string', 'https://weather.invalid/v1/forecast?latitude=1', 'https://weather.invalid/v1/forecast?latitude=1'],
    ['a URL', new URL('https://weather.invalid/as-url'), 'https://weather.invalid/as-url'],
    ['a Request', new Request('https://weather.invalid/as-request'), 'https://weather.invalid/as-request'],
  ])('rejects with an error that names the address, given %s', async (_what, input, address) => {
    await expect(fetch(input)).rejects.toThrow(address);
  });

  it('stays refused after vi.restoreAllMocks() takes a spy off it', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('stubbed'));
    expect(await (await fetch('https://weather.invalid/spied')).text()).toBe('stubbed');

    vi.restoreAllMocks();

    await expect(window.fetch('https://weather.invalid/after-restore')).rejects.toThrow(
      'https://weather.invalid/after-restore',
    );
  });

  it('is what vi.unstubAllGlobals() puts back after a test stubs its own', async () => {
    vi.stubGlobal('fetch', async () => new Response('stubbed'));
    vi.unstubAllGlobals();

    await expect(fetch('https://weather.invalid/after-unstub')).rejects.toThrow(
      'https://weather.invalid/after-unstub',
    );
  });
});
