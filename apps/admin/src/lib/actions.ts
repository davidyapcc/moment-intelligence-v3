import 'server-only';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { ApiError } from './api';
import type { FormState } from './form-state';

/** Server Actions are public endpoints: an id bound into one is checked like any other input. */
export const actionId = (value: number): number => z.int().positive().parse(value);

/** Runs one write and says how it went. Only a success reloads: a reload could remove the row a refusal belongs to. */
export async function run(write: () => Promise<string>): Promise<FormState> {
  try {
    const message = await write();
    revalidatePath('/', 'layout');
    return { message };
  } catch (error: unknown) {
    if (error instanceof ApiError) return { error: error.message };
    console.error(error);
    return { error: 'Could not reach the API; see the admin log' };
  }
}

/** Validates a form with the schema the API uses for the same body, then sends it. Empty fields are left out. */
export async function submit<T>(schema: z.ZodType<T>, form: FormData, write: (body: T) => Promise<string>): Promise<FormState> {
  // React adds its own "$ACTION" entries, which the strict schemas would refuse.
  const fields = Object.fromEntries([...form].filter(([name, value]) => !name.startsWith('$') && value !== ''));
  const parsed = schema.safeParse(fields);
  return parsed.success ? run(() => write(parsed.data)) : { error: z.prettifyError(parsed.error) };
}
