import * as argon2 from 'argon2';

/** Argon2id settings for passwords and recovery codes (docs/SECURITY.md, Authentication). */
export const ARGON = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;
