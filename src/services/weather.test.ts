import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchOvernightWeather } from './weather';

// Open-Meteo can accept the request and then say nothing, or send its headers
// and never finish the body. Both fakes answer an abort as real fetch does.

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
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

describe('fetchOvernightWeather names the local calendar days (mw-hdg9lue)', () => {
  /**
   * The archive address asked for '2026-09-03' with the local zone set to
   * `zone`. Node re-reads TZ when it is assigned, so the zone is set here and
   * the case holds whatever zone the run itself is in.
   */
  async function archiveAddressIn(zone: string, minutesBehindUtc: number) {
    vi.stubEnv('TZ', zone);
    // Proves the zone took, or the case would pass by the run's own zone.
    expect(new Date(2026, 8, 3).getTimezoneOffset()).toBe(minutesBehindUtc);
    let asked = '';
    vi.stubGlobal('fetch', async (url: string) => {
      asked = url;
      return new Response(
        JSON.stringify({
          hourly: { time: [], temperature_2m: [], relative_humidity_2m: [] },
        }),
      );
    });
    await fetchOvernightWeather(40, -74, '2026-09-03');
    return asked;
  }

  it('asks east of UTC for the evening and the day after it', async () => {
    const url = new URL(await archiveAddressIn('Europe/Paris', -120));

    expect(url.host).toBe('archive-api.open-meteo.com');
    expect(url.searchParams.get('start_date')).toBe('2026-09-03');
    expect(url.searchParams.get('end_date')).toBe('2026-09-04');
  });

  it('asks west of UTC for the same address as before', async () => {
    expect(await archiveAddressIn('America/New_York', 240)).toBe(
      'https://archive-api.open-meteo.com/v1/archive?latitude=40&longitude=-74&hourly=temperature_2m,relative_humidity_2m&temperature_unit=fahrenheit&timezone=America/New_York&start_date=2026-09-03&end_date=2026-09-04',
    );
  });
});
