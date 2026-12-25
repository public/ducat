// scripts/fetch-dectest.mjs's download, against a stub server: what it tries again, and what not.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

type Download = (
  name: string,
  url: string,
  expectedHash: string,
  options: {
    get: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
    wait: (ms: number) => Promise<void>;
    timeout?: number;
  },
) => Promise<Buffer>;

// a plain .mjs script without declarations, so imported by URL and typed here
const script = new URL('../scripts/fetch-dectest.mjs', import.meta.url).href;
const { download, annotation } = (await import(script)) as {
  download: Download;
  annotation: (message: string) => string;
};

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

/** Rejects, or fails `body`, when the request's signal aborts, as fetch does; else does nothing. */
const stalled = {
  headers: (signal: AbortSignal) =>
    new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason as Error));
    }),
  body: (signal: AbortSignal) =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start: (controller) => {
            signal.addEventListener('abort', () => controller.error(signal.reason));
          },
        }),
      ),
    ),
};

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

  it.each(['headers', 'body'] as const)(
    'tries again when the %s take too long, then gives up',
    async (part) => {
      let requests = 0;
      const waits: number[] = [];
      const result = await download('add.decTest', 'https://stub.invalid/add.decTest', HASH, {
        get: (_, { signal }) => {
          requests++;
          return stalled[part](signal);
        },
        wait: (ms) => {
          waits.push(ms);
          return Promise.resolve();
        },
        timeout: 10,
      }).then(String, (failure: Error) => failure.message);
      expect(result).toBe('add.decTest: gave up after 4 tries: no complete answer in 0.01 s');
      expect([requests, waits]).toEqual([4, [2000, 8000, 30_000]]);
    },
  );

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

  it('writes a failure as a GitHub error annotation, on one line', () => {
    expect(annotation('add.decTest: 100% cut\r\noff')).toBe(
      '::error title=fetch-dectest::add.decTest: 100%25 cut%0D%0Aoff',
    );
  });

  it('fails a wrong SHA-256 at once', async () => {
    const { result, requests, waits } = await run('other', 'cases');
    expect(result).toMatch(/^add\.decTest: sha256 [0-9a-f]{64}, expected /);
    expect([requests, waits]).toEqual([1, []]);
  });
});
