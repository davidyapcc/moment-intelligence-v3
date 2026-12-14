import { z } from 'zod';

/**
 * The bodies of the admin's write routes (ADR 0018): the API validates requests with these and the
 * admin app validates its forms with them, so the two cannot drift.
 */

// Decimals arrive as strings, as entered, and must fit their columns and be above 0.
const positiveDecimal = (integerDigits: number, places: number) =>
  z
    .string()
    .regex(new RegExp(`^\\d{1,${integerDigits}}(\\.\\d{1,${places}})?$`), `a decimal string with at most ${places} decimal places`)
    .refine((value) => Number(value) > 0, 'must be above 0');

// Money arrives as a string, as entered, and must fit Decimal(12,2).
const money = z.string().regex(/^\d{1,10}(\.\d{1,2})?$/, 'a decimal string of 0 or more with at most 2 decimal places');

/** PUT /admin/variations/:id/override */
export const overrideSchema = z.object({ priceMyr: positiveDecimal(10, 2) });

/** PUT /admin/pricing-config */
export const pricingConfigSchema = z.object({ markup: positiveDecimal(4, 4), fxRateUsdMyr: positiveDecimal(6, 6) });

/** POST /admin/refunds/:id/approve; without an amount the buyer gets back the eSIMs' unit prices. */
export const refundApprovalSchema = z.strictObject({ buyerRefundMyr: money.optional() });

/** PUT /admin/refund-items/:id/provider-credit; 0 is allowed. */
export const providerCreditSchema = z.strictObject({ creditUsd: money });
