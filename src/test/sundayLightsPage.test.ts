// The Sunday lights program's own index page (a Go template in
// tools/sunday-lights/server/page.html): its script is run here as it is.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pageHTML from '../../tools/sunday-lights/server/page.html?raw';

const LIMIT_MS = 150_000;
const NO_ANSWER =
  'The Sunday lights program has not answered. Look at the lights: they may have changed. Then try again.';
const NOT_REACHED = 'Could not reach the Sunday lights program. Is its window still open?';

const index = pageHTML.slice(pageHTML.indexOf('{{define "index"}}'), pageHTML.indexOf('{{define "lights"}}'));
const markup = index
  .slice(index.indexOf('<form'), index.indexOf('{{template "nav"}}'))
  .replace('{{.LimitMS}}', String(LIMIT_MS))
  .replace(/\{\{.*?\}\}/g, '');
const script = index.slice(index.indexOf('<script>') + '<script>'.length, index.indexOf('</script>'));

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<unknown>>();

const button = () => document.getElementById('go') as HTMLButtonElement;
const status = () => document.getElementById('status') as HTMLElement;
const never = () => new Promise<never>(() => {});

function tap() {
  document.getElementById('run')!.dispatchEvent(new Event('submit', { cancelable: true }));
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  document.body.innerHTML = markup;
  new Function(script)();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('the Sunday lights page gives up on a run that is not answered', () => {
  async function expectGivenUpAtTheLimit() {
    tap();
    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1);
    expect(button().disabled).toBe(true);
    expect(status().textContent).toBe('Setting the lights…');

    await vi.advanceTimersByTimeAsync(1);
    expect(button().disabled).toBe(false);
    expect(status().textContent).toBe(NO_ANSWER);
    expect(status().className).toBe('error');
    expect(fetchMock.mock.calls[0][1].signal?.aborted).toBe(true);
  }

  it('when the fetch never answers', async () => {
    fetchMock.mockImplementation(never);
    await expectGivenUpAtTheLimit();
  });

  it('when the headers arrive and the body never finishes', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: never });
    await expectGivenUpAtTheLimit();
  });

  it('on an iPad with no AbortController', async () => {
    vi.stubGlobal('AbortController', undefined);
    fetchMock.mockImplementation(never);
    tap();
    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    expect(button().disabled).toBe(false);
    expect(status().textContent).toBe(NO_ANSWER);
  });
});

describe('the Sunday lights page with an answer', () => {
  it('shows the results and leaves no timer pending', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          finishedAt: '9:30:15 AM',
          results: [{ name: 'Left front track row 1', wanted: 35, read: 35, ok: true }],
        }),
    });
    tap();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.getElementById('last')!.textContent).toContain('Finished at 9:30:15 AM: 1 of 1 lights read back right.');
    expect(document.getElementById('last')!.textContent).toContain('Left front track row 1: wanted 35%, read 35%');
    expect(status().textContent).toBe('');
    expect(button().disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says the program could not be reached when the fetch is rejected', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    tap();
    await vi.advanceTimersByTimeAsync(0);
    expect(status().textContent).toBe(NOT_REACHED);
    expect(status().className).toBe('error');
    expect(button().disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
