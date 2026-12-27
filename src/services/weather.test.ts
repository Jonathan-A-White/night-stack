import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchOvernightWeather } from './weather';

// Open-Meteo can accept the request and then say nothing, or send its headers
// and never finish the body. Both fakes answer an abort as real fetch does.

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A server that accepts the request and stays silent. */
function silentFetch() {
  const seen: { signal?: AbortSignal } = {};
  vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
    seen.signal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      seen.signal?.addEventListener('abort', () => reject(seen.signal?.reason));
    });
  });
  return seen;
}

/** A server that sends its headers and never finishes the body. */
function unfinishedBodyFetch() {
  const seen: { signal?: AbortSignal } = {};
  vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
    seen.signal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"hourly":'));
        seen.signal?.addEventListener('abort', () => controller.error(seen.signal?.reason));
      },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
  });
  return seen;
}

describe('fetchOvernightWeather gives up after 30 s (mw-besdfil)', () => {
  it.each([
    ['the fetch never answers', silentFetch],
    ['the headers arrive and the body never finishes', unfinishedBodyFetch],
  ])('rejects and aborts the request when %s', async (_what, server) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const seen = server();
    let outcome = 'still waiting';
    fetchOvernightWeather(40, -74).then(
      () => (outcome = 'answered'),
      () => (outcome = 'rejected'),
    );

    await vi.advanceTimersByTimeAsync(29_999);
    expect(outcome).toBe('still waiting');
    expect(seen.signal?.aborted).not.toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe('rejected');
    expect(seen.signal?.aborted).toBe(true);
  });

  it('reads an ordinary answer as before and leaves no timer running', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const time = [
      '2026-09-03T20:00',
      '2026-09-03T21:00',
      '2026-09-04T02:00',
      '2026-09-04T07:00',
      '2026-09-04T08:00',
    ];
    vi.stubGlobal('fetch', async () =>
      new Response(
        JSON.stringify({
          hourly: {
            time,
            temperature_2m: [70, 68, 55, 58, 62],
            relative_humidity_2m: [40, 45, 80, 75, 60],
          },
        }),
      ),
    );

    const weather = await fetchOvernightWeather(40, -74, '2026-09-03');

    expect(weather.overnightTemps).toEqual([
      { hour: '2026-09-03T21:00', value: 68 },
      { hour: '2026-09-04T02:00', value: 55 },
      { hour: '2026-09-04T07:00', value: 58 },
    ]);
    expect(weather.overnightHumidity).toEqual([
      { hour: '2026-09-03T21:00', value: 45 },
      { hour: '2026-09-04T02:00', value: 80 },
      { hour: '2026-09-04T07:00', value: 75 },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
