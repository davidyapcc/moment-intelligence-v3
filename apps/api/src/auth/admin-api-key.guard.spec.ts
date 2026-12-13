import { type ExecutionContext, UnauthorizedException } from '@nestjs/common';
import type { Env } from '../config/env.js';
import { ADMIN_API_KEY_HEADER, AdminApiKeyGuard } from './admin-api-key.guard.js';

const KEY = 'k'.repeat(32);

function contextWithHeaders(headers: Record<string, string>): ExecutionContext {
  const request = { header: (name: string) => headers[name] };
  return { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
}

describe('AdminApiKeyGuard', () => {
  const guard = new AdminApiKeyGuard({ ADMIN_API_KEY: KEY } as Env);

  it('lets a request with the admin key through', () => {
    expect(guard.canActivate(contextWithHeaders({ [ADMIN_API_KEY_HEADER]: KEY }))).toBe(true);
  });

  it.each([
    ['a missing key', {}],
    ['a wrong key', { [ADMIN_API_KEY_HEADER]: 'x'.repeat(32) }],
    ['a prefix of the key', { [ADMIN_API_KEY_HEADER]: KEY.slice(0, 8) }],
  ])('rejects %s', (_, headers) => {
    expect(() => guard.canActivate(contextWithHeaders(headers))).toThrow(UnauthorizedException);
  });
});
