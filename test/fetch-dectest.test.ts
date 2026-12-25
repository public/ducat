// scripts/fetch-dectest.mjs's download, against a stub server: what it tries again, and what not.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

type Download = (
  name: string,
  url: string,
  expectedHash: string,
  options: { get: () => Promise<Response>; wait: (ms: number) => Promise<void> },
) => Promise<Buffer>;

// a plain .mjs script without declarations, so imported by URL and typed here
const script = new URL('../scripts/fetch-dectest.mjs', import.meta.url).href;
const { download } = (await import(script)) as { download: Download };

const HASH = createHash('sha256').update('cases').digest('hex');

/** Downloads from a server that gives `answers` in turn, repeating the last. */
async function run(...answers: (number | Error | string)[]) {
  let requests = 0;
  const waits: number[] = [];
  const get = () => {
    const answer = answers[Math.min(requests++, answers.length - 1)]!;
    if (answer instanceof Error) {
      return Promise.reject(answer);
    }
    return Promise.resolve(
      typeof answer === 'number' ? new Response('', { status: answer }) : new Response(answer),
    );
  };
  const wait = (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  };
  const result = await download('add.decTest', 'https://stub.invalid/add.decTest', HASH, {
    get,
    wait,
  }).then(String, (error: Error) => error.message);
  return { result, requests, waits };
}

const offline = new TypeError('fetch failed', { cause: new Error('connection reset') });

describe('fetch-dectest: download', () => {
  it('succeeds after a network error, a 429 and a 5xx, waiting longer each time', async () => {
    expect(await run(offline, 429, 503, 'cases')).toEqual({
      result: 'cases',
      requests: 4,
      waits: [2000, 8000, 30_000],
    });
  });

  it('tries again when the body fails', async () => {
    const broken = new Response(
      new ReadableStream({ start: (controller) => controller.error(new Error('cut off')) }),
    );
    let requests = 0;
    const body = await download('add.decTest', 'https://stub.invalid/add.decTest', HASH, {
      get: () => Promise.resolve(requests++ === 0 ? broken : new Response('cases')),
      wait: () => Promise.resolve(),
    });
    expect([String(body), requests]).toEqual(['cases', 2]);
  });

  it('gives up after the fourth try, naming the file and the last cause', async () => {
    const { result, requests, waits } = await run(503, 503, 503, offline);
    expect(result).toBe('add.decTest: gave up after 4 tries: fetch failed (connection reset)');
    expect([requests, waits.length]).toEqual([4, 3]);
  });

  it('fails a 4xx at once', async () => {
    expect(await run(404, 'cases')).toEqual({
      result: 'add.decTest: HTTP 404',
      requests: 1,
      waits: [],
    });
  });

  it('fails a wrong SHA-256 at once', async () => {
    const { result, requests, waits } = await run('other', 'cases');
    expect(result).toMatch(/^add\.decTest: sha256 [0-9a-f]{64}, expected /);
    expect([requests, waits]).toEqual([1, []]);
  });
});
