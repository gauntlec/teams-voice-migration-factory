import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Renewing the sign-in (api.ts). The refresh cookie changes every time it is used, so many requests that find the access token has
 * run out must share ONE renewal; and a server that is down for a moment must not sign the person out.
 */

type RefreshAnswer = { status: number } | 'network-error';

function fakeServer(refreshAnswers: RefreshAnswer[]) {
  const refreshCalls: number[] = [];
  let issued = 0;
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/refresh') {
      refreshCalls.push(Date.now());
      const answer = refreshAnswers.length > 1 ? refreshAnswers.shift()! : refreshAnswers[0]!;
      if (answer === 'network-error') throw new TypeError('Failed to fetch');
      if (answer.status !== 200) return new Response(JSON.stringify({ message: 'no' }), { status: answer.status });
      issued += 1;
      return new Response(JSON.stringify({ accessToken: `fresh-${issued}`, expiresIn: 900 }), { status: 200 });
    }
    const authz = new Headers(init?.headers).get('Authorization') ?? '';
    if (!authz.startsWith('Bearer fresh-')) return new Response(JSON.stringify({ message: 'Invalid or expired token' }), { status: 401 });
    return new Response(JSON.stringify({ ok: true, url }), { status: 200 });
  });
  return { fetchFn, refreshCalls };
}

async function loadApi() {
  vi.resetModules();
  return import('./api');
}

beforeEach(() => {
  vi.stubGlobal('navigator', {}); // no Web Locks: the in-tab sharing alone
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('renewing the sign-in', () => {
  it('sends one renewal for many requests that find the token has run out at the same moment', async () => {
    const server = fakeServer([{ status: 200 }]);
    vi.stubGlobal('fetch', server.fetchFn);
    const mod = await loadApi();
    const lost = vi.fn();
    mod.auth.onLost(lost);
    mod.auth.setToken('expired');

    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => mod.api<{ ok: boolean }>(`/things/${i}`)));

    expect(results.every((r) => r.ok)).toBe(true);
    expect(server.refreshCalls).toHaveLength(1);
    expect(mod.auth.getToken()).toBe('fresh-1');
    expect(lost).not.toHaveBeenCalled();
  });

  it('shares one renewal between the page start-up and requests (and React running start-up twice)', async () => {
    const server = fakeServer([{ status: 200 }]);
    vi.stubGlobal('fetch', server.fetchFn);
    const mod = await loadApi();
    const [a, b] = await Promise.all([mod.tryRefresh(), mod.tryRefresh()]);
    expect(a).toBe('fresh-1');
    expect(b).toBe('fresh-1');
    expect(server.refreshCalls).toHaveLength(1);
  });

  it('takes turns with other tabs through the browser lock when there is one', async () => {
    const server = fakeServer([{ status: 200 }]);
    vi.stubGlobal('fetch', server.fetchFn);
    const held: string[] = [];
    let queue = Promise.resolve();
    const request = vi.fn((name: string, cb: () => Promise<unknown>) => {
      const run = queue.then(async () => {
        held.push(name);
        return cb();
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    });
    vi.stubGlobal('navigator', { locks: { request } });
    const mod = await loadApi();
    mod.auth.setToken('expired');
    await Promise.all([mod.api('/a'), mod.api('/b'), mod.api('/c')]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(held).toEqual(['tvmf-refresh']);
    expect(server.refreshCalls).toHaveLength(1);
  });

  it('signs the person out when the server refuses the renewal (401)', async () => {
    const server = fakeServer([{ status: 401 }]);
    vi.stubGlobal('fetch', server.fetchFn);
    const mod = await loadApi();
    const lost = vi.fn();
    mod.auth.onLost(lost);
    mod.auth.setToken('expired');

    const results = await Promise.allSettled([mod.api('/a'), mod.api('/b'), mod.api('/c')]);

    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(server.refreshCalls).toHaveLength(1);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(mod.auth.getToken()).toBeNull();
  });

  it('does not sign the person out when the server is down for a moment (5xx, then back)', async () => {
    vi.useFakeTimers();
    const server = fakeServer([{ status: 502 }, { status: 503 }, { status: 200 }]);
    vi.stubGlobal('fetch', server.fetchFn);
    const mod = await loadApi();
    const lost = vi.fn();
    mod.auth.onLost(lost);
    mod.auth.setToken('expired');

    const pending = mod.api<{ ok: boolean }>('/things');
    await vi.advanceTimersByTimeAsync(1000 + 2000);
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(server.refreshCalls).toHaveLength(3);
    expect(lost).not.toHaveBeenCalled();
  });

  it('keeps the person signed in and fails only the request when the server stays down or cannot be reached', async () => {
    vi.useFakeTimers();
    for (const answer of [{ status: 503 }, 'network-error'] as RefreshAnswer[]) {
      const server = fakeServer([answer]);
      vi.stubGlobal('fetch', server.fetchFn);
      const mod = await loadApi();
      const lost = vi.fn();
      mod.auth.onLost(lost);
      mod.auth.setToken('expired');

      const pending = mod.api('/things');
      const settled = pending.then(
        () => null,
        (e: unknown) => e,
      );
      await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);
      const err = await settled;
      expect(err).toBeInstanceOf(mod.ApiError);
      expect((err as InstanceType<typeof mod.ApiError>).status).toBe(503);
      expect(server.refreshCalls).toHaveLength(4); // the first try and three more
      expect(lost).not.toHaveBeenCalled();
      expect(mod.auth.getToken()).toBe('expired');
    }
  });
});
