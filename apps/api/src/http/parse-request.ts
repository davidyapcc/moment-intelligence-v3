import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

/** A request value in the shape the schema wants, or a 400 saying what is wrong. */
export function parseRequest<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestException(z.prettifyError(result.error));
  return result.data;
}
