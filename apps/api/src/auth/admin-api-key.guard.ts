import { CanActivate, ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { ENV, type Env } from '../config/env.js';

export const ADMIN_API_KEY_HEADER = 'x-admin-api-key';

/** Protects admin routes with the static key from ADMIN_API_KEY: @UseGuards(AdminApiKeyGuard). */
@Injectable()
export class AdminApiKeyGuard implements CanActivate {
  private readonly expected: Buffer;

  constructor(@Inject(ENV) env: Env) {
    this.expected = sha256(env.ADMIN_API_KEY);
  }

  canActivate(context: ExecutionContext): boolean {
    const given = context.switchToHttp().getRequest<Request>().header(ADMIN_API_KEY_HEADER);
    // Hashing first gives equal lengths, so the comparison leaks neither content nor length.
    if (given === undefined || !timingSafeEqual(sha256(given), this.expected)) {
      throw new UnauthorizedException('Missing or invalid admin API key');
    }
    return true;
  }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}
