// Renewing a sign-in with the refresh cookie (docs/SECURITY.md): the cookie changes at every renewal, and an old cookie used again
// ends the whole sign-in, except just after a renewal, when the same browser can still be sending the old one (several requests at
// once, or two tabs).
import { describe, expect, it } from 'vitest';
import { platformDb } from '@tvmf/db';
import { useDb } from '../helpers';
import { META, makeAuth, seedLocalUser } from '../sso/helpers';
import { REFRESH_REUSE_GRACE_SECONDS } from '../../../../apps/api/src/auth/token.service';

const handle = useDb();
const db = platformDb(handle.db);
const { auth, tokens } = makeAuth(handle);

async function signedIn() {
  const user = await seedLocalUser(handle, 'ENGINEER');
  const session = await tokens.issueSession(user.id, META);
  const [id] = session.cookieValue.split('.');
  const row = await db.selectFrom('auth_sessions').select('family_id').where('id', '=', id!).executeTakeFirstOrThrow();
  return { user, cookie: session.cookieValue, familyId: row.family_id };
}

const liveInFamily = async (familyId: string) =>
  (await db.selectFrom('auth_sessions').select('id').where('family_id', '=', familyId).where('revoked_at', 'is', null).execute()).length;

describe('renewing a sign-in', () => {
  it('gives a new cookie each time, and the new one keeps working', async () => {
    const s = await signedIn();
    const first = await auth.refresh(s.cookie, META);
    expect(first.refreshCookieValue).toBeTruthy();
    expect(first.refreshCookieValue).not.toBe(s.cookie);
    const second = await auth.refresh(first.refreshCookieValue!, META);
    expect(second.accessToken).toBeTruthy();
    expect(await liveInFamily(s.familyId)).toBe(1);
  });

  it(`accepts the old cookie for ${REFRESH_REUSE_GRACE_SECONDS} seconds after it was renewed, without a new cookie and without signing out`, async () => {
    const s = await signedIn();
    const first = await auth.refresh(s.cookie, META);
    const again = await auth.refresh(s.cookie, META); // a second request from the same page, a moment later
    expect(again.accessToken).toBeTruthy();
    expect(tokens.verifyAccess(again.accessToken).sub).toBe(s.user.id);
    expect(again.refreshCookieValue).toBeNull(); // the browser keeps the cookie the first answer gave it
    expect(await liveInFamily(s.familyId)).toBe(1); // nothing revoked, nothing extra made
    expect((await auth.refresh(first.refreshCookieValue!, META)).refreshCookieValue).toBeTruthy(); // and that cookie still works
  });

  it('lets two renewals that race with the same cookie both succeed, leaving one live session', async () => {
    const s = await signedIn();
    const results = await Promise.all([auth.refresh(s.cookie, META), auth.refresh(s.cookie, META), auth.refresh(s.cookie, META)]);
    for (const r of results) expect(r.accessToken).toBeTruthy();
    const withCookie = results.filter((r) => r.refreshCookieValue);
    expect(withCookie).toHaveLength(1);
    expect(await liveInFamily(s.familyId)).toBe(1);
    expect((await auth.refresh(withCookie[0]!.refreshCookieValue!, META)).accessToken).toBeTruthy();
  });

  it('treats the old cookie as stolen once the grace has passed, and ends the whole sign-in', async () => {
    const s = await signedIn();
    const first = await auth.refresh(s.cookie, META);
    const [oldId] = s.cookie.split('.');
    await db
      .updateTable('auth_sessions')
      .set({ revoked_at: new Date(Date.now() - (REFRESH_REUSE_GRACE_SECONDS + 1) * 1000).toISOString() })
      .where('id', '=', oldId!)
      .execute();
    await expect(auth.refresh(s.cookie, META)).rejects.toThrow(/invalidated/i);
    expect(await liveInFamily(s.familyId)).toBe(0);
    await expect(auth.refresh(first.refreshCookieValue!, META)).rejects.toThrow(); // the new cookie is ended too
  });

  it('refuses the old cookie straight after signing out, even inside the grace', async () => {
    const s = await signedIn();
    const first = await auth.refresh(s.cookie, META);
    await auth.logout(first.refreshCookieValue!);
    await expect(auth.refresh(s.cookie, META)).rejects.toThrow();
    await expect(auth.refresh(first.refreshCookieValue!, META)).rejects.toThrow();
  });

  it('refuses a cookie that was signed out rather than renewed, and a cookie with the wrong secret ends the sign-in', async () => {
    const s = await signedIn();
    await auth.logout(s.cookie);
    await expect(auth.refresh(s.cookie, META)).rejects.toThrow(/invalidated/i);

    const t = await signedIn();
    const [id] = t.cookie.split('.');
    await expect(auth.refresh(`${id}.not-the-secret`, META)).rejects.toThrow(/invalidated/i);
    expect(await liveInFamily(t.familyId)).toBe(0);
    await expect(auth.refresh(t.cookie, META)).rejects.toThrow();
  });
});
