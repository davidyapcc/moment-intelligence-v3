import 'server-only';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { z } from 'zod';

// The only place the admin key is read; `server-only` keeps this module out of the browser bundle.
const envSchema = z.object({
  API_URL: z.url().default('http://127.0.0.1:3000'),
  ADMIN_API_KEY: z.string().min(32),
});

const TIMEOUT_MS = 30_000;

/** A refusal from the API, with the reason it gave. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Calls one of the API's admin routes; `path` is what follows /admin/. */
export async function api<T>(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET', body?: unknown): Promise<T> {
  // Rendered per request: the build has no API, and a page must never be a stored copy.
  await connection();
  const env = envSchema.parse(process.env);
  const response = await fetch(`${env.API_URL.replace(/\/$/, '')}/admin/${path}`, {
    method,
    headers: { 'x-admin-api-key': env.ADMIN_API_KEY, ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const reason: unknown = await response.json().then(
      (error: { message?: unknown }) => error.message,
      () => undefined,
    );
    throw new ApiError(response.status, typeof reason === 'string' ? reason : `The API answered ${response.status}`);
  }
  return (await response.json()) as T;
}

/** A page's id from its URL, so nothing else can be put into an API path. */
export function pageId(value: string): number {
  if (!/^\d{1,9}$/.test(value)) notFound();
  return Number(value);
}

export function orNotFound(error: unknown): never {
  if (error instanceof ApiError && error.status === 404) notFound();
  throw error;
}
