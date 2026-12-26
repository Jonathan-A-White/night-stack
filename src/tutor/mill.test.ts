import { afterEach, describe, expect, it, vi } from 'vitest';
import { door } from 'bsv-kit/bsv';
import { grist } from 'bsv-kit/grist';
import { MILL_KEY, fakePostern } from 'bsv-kit/testing';
import { FORM_TALK, MillRefusedError, askMill, currentMill, setMillSource, type MillConnection } from './mill';

const TXID = 'direct:' + 'a'.repeat(64);

function connect() {
  const fake = fakePostern();
  fake.postResult = { txid: TXID, seq: 1 };
  const conn: MillConnection = { door: new door.Door({ baseUrl: fake.base, key: fake.appKey, fetch: fake.fetch }), key: fake.appKey, intervalMs: 1 };
  return { fake, conn };
}

/** the grist the fake saw posted, opened with the mill's key */
function postedGrist(fake: ReturnType<typeof fakePostern>) {
  const post = fake.seen.find((s) => s.method === 'POST' && s.path === '/messages');
  if (!post?.body) throw new Error('no grist was posted');
  const { scriptHex } = JSON.parse(new TextDecoder().decode(post.body)) as { scriptHex: string };
  const { envelope } = grist.readRecordScript(scriptHex);
  return JSON.parse(grist.openCt(envelope.ct, MILL_KEY)) as { grist: { app: string; kind: string; v: string }; input: unknown; attachments: unknown[] };
}

afterEach(() => setMillSource(null));

describe('the mill client', () => {
  it('posts a form-talk grist with the request as its input and reads the answer back', async () => {
    const { fake, conn } = connect();
    fake.onPoll = () => {
      fake.reply({ re: TXID, status: 'answered', answer: { answer: 'When did you go to sleep?', form_ask: 'sleepTime' }, grind: FORM_TALK });
    };
    const request = { question: 'Help me fill this in.', form: { name: 'Morning sleep data (1 of 3)', fields: [] } };
    const answer = await askMill(conn, request);
    expect(answer).toEqual({ answer: 'When did you go to sleep?', form_ask: 'sleepTime' });
    const sent = postedGrist(fake);
    expect(sent.grist).toEqual({ app: 'night-stack', kind: 'form-talk', v: '1' });
    expect(sent.input).toEqual(request);
    expect(sent.attachments).toEqual([]);
  });

  it('starts reading at the grist, not at the start of a long history (mw-026yqg.6)', async () => {
    const { fake, conn } = connect();
    // fifty older answers to other grists, then this grist at seq 51, then the mill's answer to it at seq 52
    for (let i = 0; i < 50; i++) fake.reply({ re: 'direct:' + 'c'.repeat(64), status: 'answered', answer: { answer: 'older' }, grind: FORM_TALK });
    const older = fake.records[0];
    fake.records.push({ ...older, seq: 51, txid: TXID, from: older.to, to: older.from, signer: older.to });
    fake.postResult = { txid: TXID, seq: 51 };
    fake.reply({ re: TXID, status: 'answered', answer: { answer: 'When did you go to sleep?' }, grind: FORM_TALK });
    const answer = await askMill(conn, { question: 'x' });
    expect(answer).toEqual({ answer: 'When did you go to sleep?' });
    const pages = fake.seen.filter((s) => s.path.startsWith('/messages?since=')).map((s) => s.path);
    expect(pages.length).toBeGreaterThan(0);
    expect(pages).not.toContain('/messages?since=0');
    expect(pages[0]).toBe('/messages?since=51');
  });

  it('refuses with the mill\'s reason when the mill refuses or fails the grist', async () => {
    const { fake, conn } = connect();
    fake.onPoll = () => {
      fake.reply({ re: TXID, status: 'refused', reason: 'No licence', grind: FORM_TALK });
    };
    await expect(askMill(conn, { question: 'x' })).rejects.toThrow(MillRefusedError);
    await expect(askMill(conn, { question: 'x' })).rejects.toThrow('No licence');
  });

  it('stops waiting when the signal aborts', async () => {
    const { conn } = connect();
    const stop = new AbortController();
    const asked = askMill(conn, { question: 'x' }, stop.signal);
    setTimeout(() => stop.abort(), 20);
    await expect(asked).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('has no mill until an app says where it is: nothing leaves the phone by default', () => {
    expect(currentMill()).toBeNull();
    const { conn } = connect();
    setMillSource(() => conn);
    expect(currentMill()).toBe(conn);
    setMillSource(null);
    expect(currentMill()).toBeNull();
  });
});

describe('a server that begins an answer and never finishes it (mw-372pu0v)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A connection whose reply to the matching request has its headers, and a body that never comes. */
  function connectStalling(stalls: (method: string, url: string) => boolean, status = 200) {
    const { fake } = connect();
    const seen = { stalled: false };
    const fetch: typeof globalThis.fetch = (url, init) => {
      if (!stalls(init?.method ?? 'GET', String(url))) return fake.fetch(url, init);
      seen.stalled = true;
      return Promise.resolve(new Response(new ReadableStream(), { status }));
    };
    const conn: MillConnection = { door: new door.Door({ baseUrl: fake.base, key: fake.appKey, fetch }), key: fake.appKey, intervalMs: 1 };
    return { conn, seen };
  }

  /** How the wait stands a minute after the silent reply arrived: the error's name, or 'still waiting'. */
  async function outcomeAfterAMinute(conn: MillConnection, seen: { stalled: boolean }) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let outcome = 'still waiting';
    askMill(conn, { question: 'x' }).then(
      () => (outcome = 'answered'),
      (e: Error) => (outcome = e.name),
    );
    await vi.waitFor(() => expect(seen.stalled).toBe(true));
    await vi.advanceTimersByTimeAsync(60_000);
    return outcome;
  }

  it.each([
    ['the lookup of the mill\'s key', (_method: string, url: string) => url.endsWith('/me')],
    ['the post of the question', (method: string, url: string) => method === 'POST' && url.endsWith('/messages')],
    ['the page the answer is read from', (_method: string, url: string) => url.includes('/messages?since=')],
  ])('ends the tutor\'s wait when %s never finishes', async (_what, stalls) => {
    const { conn, seen } = connectStalling(stalls);
    expect(await outcomeAfterAMinute(conn, seen)).toBe('ApiTimeoutError');
  });

  it('refuses the question when the refusal itself never finishes', async () => {
    const { conn, seen } = connectStalling((method, url) => method === 'POST' && url.endsWith('/messages'), 403);
    expect(await outcomeAfterAMinute(conn, seen)).toBe('RefusedError');
  });
});
