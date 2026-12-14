import type { NextRequest } from 'next/server';

// The admin has no login and listens on 127.0.0.1 only (ADR 0018). Refusing other Host names stops a
// web page from reaching it through a name of its own that resolves to this machine (DNS rebinding).
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export function proxy(request: NextRequest): Response | undefined {
  if (!LOOPBACK_HOST.test(request.headers.get('host') ?? '')) return new Response('Forbidden', { status: 403 });
  return undefined;
}
