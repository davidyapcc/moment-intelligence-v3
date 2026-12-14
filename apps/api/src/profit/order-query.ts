import { z } from 'zod';
import { reportQuerySchema } from './profit-report.js';

const MAX_PAGE_SIZE = 100;

export const orderIdSchema = z.coerce.number().pipe(z.int32().positive());

/** The filters and paging of both order lists. */
export const orderListSchema = reportQuerySchema.extend({
  page: orderIdSchema.default(1),
  limit: z.coerce.number().pipe(z.int().min(1).max(MAX_PAGE_SIZE)).default(50),
});
