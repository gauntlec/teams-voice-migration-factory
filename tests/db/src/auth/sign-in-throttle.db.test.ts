import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AuthController } from '../../../../apps/api/src/auth/auth.controller';
import { LoginRateLimitGuard } from '../../../../apps/api/src/auth/login-rate-limit.guard';

// Security key sign-in attempts must use the same per-address throttle as the password form (docs/SECURITY.md, "Security keys and
// recovery codes"): otherwise the key routes would be a way round it. Recovery codes go through POST /auth/login, which has it already.
describe('sign-in throttle', () => {
  for (const route of ['login', 'keySignInStart', 'keySignInFinish'] as const) {
    it(`${route} is throttled per address`, () => {
      const guards = Reflect.getMetadata(GUARDS_METADATA, AuthController.prototype[route]) as unknown[];
      expect(guards).toContain(LoginRateLimitGuard);
    });
  }
});
