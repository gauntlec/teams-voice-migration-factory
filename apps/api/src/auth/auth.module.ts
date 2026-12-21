import { Module } from '@nestjs/common';
import { AccountSecurityController } from './account-security.controller';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { LoginRateLimitGuard } from './login-rate-limit.guard';
import { SecurityKeysService } from './security-keys.service';
import { TokenService } from './token.service';
import { TotpService } from './totp.service';

@Module({
  controllers: [AuthController, AccountSecurityController],
  providers: [AuthService, TokenService, TotpService, LoginRateLimitGuard, SecurityKeysService],
  exports: [TokenService, AuthService],
})
export class AuthModule {}
