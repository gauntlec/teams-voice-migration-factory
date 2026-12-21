import { randomInt } from 'node:crypto';
import * as argon2 from 'argon2';
import { platformDb } from '@tvmf/db';
import type { Db } from '../db/db.module';
import { ARGON } from './argon';

/**
 * Recovery codes (docs/SECURITY.md, "Security keys and recovery codes"): ten single-use codes a person keeps somewhere safe, for
 * when they have lost their phone or their security key. Shown once when made; only Argon2id hashes are stored, like passwords.
 * Making a new set replaces the old one, used or not.
 */
export const RECOVERY_CODE_COUNT = 10;

/** No 0/O, 1/I/L, so a code read off paper is typed right. 31 letters and digits, 10 of them: about 49 bits per code. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 10;

/** One new code, shown as `ABCDE-FGHJK`. */
export function newRecoveryCode(): string {
  let s = '';
  for (let i = 0; i < CODE_LENGTH; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

/** What is compared: upper case, without spaces or dashes, so `abcde fghjk` and `ABCDE-FGHJK` are the same code. */
export function normaliseRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '');
}

/** Replaces the person's codes with a new set and returns the new codes (the only time they are ever seen). */
export async function replaceRecoveryCodes(db: Db, userId: string): Promise<{ codes: string[]; replaced: number }> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
  const hashes = await Promise.all(codes.map((c) => argon2.hash(normaliseRecoveryCode(c), ARGON)));
  const replaced = await db.transaction().execute(async (trx) => {
    const gone = await platformDb(trx).deleteFrom('recovery_codes').where('user_id', '=', userId).executeTakeFirst();
    await platformDb(trx)
      .insertInto('recovery_codes')
      .values(hashes.map((code_hash) => ({ user_id: userId, code_hash })))
      .execute();
    return Number(gone.numDeletedRows ?? 0);
  });
  return { codes, replaced };
}

/** Unused codes left, and when the current set was made. */
export async function recoveryCodeStatus(db: Db, userId: string): Promise<{ remaining: number; generatedAt: string | null }> {
  const rows = await platformDb(db).selectFrom('recovery_codes').select(['used_at', 'created_at']).where('user_id', '=', userId).execute();
  const made = rows.map((r) => new Date(r.created_at as unknown as string).getTime()).filter(Number.isFinite);
  return {
    remaining: rows.filter((r) => !r.used_at).length,
    generatedAt: made.length ? new Date(Math.max(...made)).toISOString() : null,
  };
}

/**
 * Uses one code: true if it matched an unused code, which is then spent (a second use of the same code fails, also when two
 * sign-ins race with it). Every unused hash is checked, so the time taken does not say which one matched.
 */
export async function spendRecoveryCode(db: Db, userId: string, code: string): Promise<{ ok: boolean; remaining: number }> {
  const want = normaliseRecoveryCode(code);
  const rows = await platformDb(db).selectFrom('recovery_codes').select(['id', 'code_hash']).where('user_id', '=', userId).where('used_at', 'is', null).execute();
  let match: string | null = null;
  for (const r of rows) {
    const ok = await argon2.verify(r.code_hash, want).catch(() => false);
    if (ok && !match) match = r.id;
  }
  if (!match) return { ok: false, remaining: rows.length };
  const spent = await platformDb(db)
    .updateTable('recovery_codes')
    .set({ used_at: new Date().toISOString() })
    .where('id', '=', match)
    .where('used_at', 'is', null)
    .executeTakeFirst();
  const ok = Number(spent.numUpdatedRows ?? 0) === 1;
  return { ok, remaining: ok ? rows.length - 1 : rows.length };
}
