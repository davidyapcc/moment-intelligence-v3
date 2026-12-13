import { z } from 'zod';
import type { ProviderProductType } from '../generated/prisma/enums.js';

/** A provider product in our terms, ready to write to ProviderProduct (CONTEXT.md). */
export interface NormalisedProduct {
  productCode: string;
  name: string;
  type: ProviderProductType;
  /** countryCodeList sorted and joined with "|", e.g. "HK|MO". */
  countryGroup: string;
  /** Exactly one of dataPerDayMb, dataTotalMb, isUnlimited is set, as the table's CHECK requires. */
  dataPerDayMb: number | null;
  dataTotalMb: number | null;
  isUnlimited: boolean;
  days: number;
  /** netPrice as a 2-decimal string, so it reaches the Decimal(12,2) column without float error. */
  netPriceUsd: string;
}

export interface RejectedRow {
  /** Position in the provider's list. */
  index: number;
  productCode: string | undefined;
  reason: string;
}

export interface NormalisedCatalogue {
  products: NormalisedProduct[];
  rejected: RejectedRow[];
}

const MB_PER_GB = 1024;
// Bounds keep every row inside the column limits (Int MB, Decimal(12,2)), so a bad row is rejected here
// instead of failing the whole import transaction in the database.
const MAX_AMOUNT = 999_999;
const MAX_USAGE_DAYS = 365;
const MAX_NET_PRICE_USD = 9_999_999_999.99;
const AMOUNT = /^([1-9]\d{0,5})(MB|GB)$/;
/**
 * The unlimited rule: a day pass is unlimited when it has no highSpeed (per-day cap) and its ruleDesc
 * starts with "Unlimited" (the provider sends "Unlimited data every day"). A day pass with no cap and
 * any other ruleDesc is rejected rather than guessed. HK & MO's top tier sends highSpeed "100GB", so it
 * is a capped day pass.
 */
const UNLIMITED_RULE_DESC = /^unlimited\b/i;

const toMb = (amount: number, unit: 'MB' | 'GB'): number => (unit === 'GB' ? amount * MB_PER_GB : amount);

/** ProductInfo from products/list (provider-api.md §4.1); fields we do not use are dropped. */
const productInfoSchema = z.object({
  productCode: z.string().trim().min(1),
  productName: z.string().trim().min(1),
  productType: z.enum(['DAILY_PACK', 'DATA_PACK']),
  countryCodeList: z.array(z.string().regex(/^[A-Z]{2}$/, 'expected an ISO 3166 alpha-2 code')).min(1),
  netPrice: z
    .number()
    .nonnegative()
    .max(MAX_NET_PRICE_USD)
    .refine((price) => Number(price.toFixed(2)) === price, 'more than 2 decimal places'),
  usagePeriod: z.number().int().positive().max(MAX_USAGE_DAYS),
  dataTotal: z.number().int().positive().max(MAX_AMOUNT).optional(),
  dataUnit: z.enum(['MB', 'GB']).optional(),
  highSpeed: z.string().regex(AMOUNT, 'expected an amount above 0 like 1GB or 500MB').optional(),
  ruleDesc: z.string().optional(),
});

type ProductInfo = z.infer<typeof productInfoSchema>;
type Allowance = Pick<NormalisedProduct, 'dataPerDayMb' | 'dataTotalMb' | 'isUnlimited'>;

/** The data allowance, or why the row has none we can trust. */
function allowanceOf(info: ProductInfo): Allowance | string {
  if (info.productType === 'DATA_PACK') {
    if (info.dataTotal === undefined || info.dataUnit === undefined) return 'dataTotal and dataUnit: required for a DATA_PACK';
    return { dataPerDayMb: null, dataTotalMb: toMb(info.dataTotal, info.dataUnit), isUnlimited: false };
  }
  const match = info.highSpeed?.match(AMOUNT);
  if (match) return { dataPerDayMb: toMb(Number(match[1]), match[2] as 'MB' | 'GB'), dataTotalMb: null, isUnlimited: false };
  if (UNLIMITED_RULE_DESC.test(info.ruleDesc ?? '')) return { dataPerDayMb: null, dataTotalMb: null, isUnlimited: true };
  return 'highSpeed: required for a DAILY_PACK unless ruleDesc says it is unlimited';
}

const providerProductSchema = productInfoSchema.transform((info, ctx): NormalisedProduct => {
  const allowance = allowanceOf(info);
  if (typeof allowance === 'string') {
    ctx.addIssue({ code: 'custom', message: allowance });
    return z.NEVER;
  }
  return {
    productCode: info.productCode,
    name: info.productName,
    type: info.productType === 'DAILY_PACK' ? 'DAY_PASS' : 'DATA_PLAN',
    countryGroup: info.countryCodeList.toSorted().join('|'),
    ...allowance,
    days: info.usagePeriod,
    netPriceUsd: info.netPrice.toFixed(2),
  };
});

/** The `data` of a products/list response, all pages joined. */
const catalogueSchema = z
  // An empty list would discontinue the whole catalogue, so it is refused like an incomplete one.
  .object({ total: z.number().int().nonnegative(), list: z.array(z.unknown()).min(1, 'catalogue is empty') })
  .refine(({ total, list }) => total === list.length, 'catalogue is incomplete: list length differs from total');

const codeOf = (row: unknown): string | undefined =>
  typeof row === 'object' && row !== null && 'productCode' in row && typeof row.productCode === 'string'
    ? row.productCode
    : undefined;

const describe = (error: z.ZodError): string =>
  error.issues.map((issue) => `${issue.path.join('.') || 'row'}: ${issue.message}`).join('; ');

/**
 * Pure: validates a products/list `data` ({ total, list }) and maps each ProductInfo to a provider product.
 * Bad rows are returned in `rejected`, never dropped silently. Throws if the catalogue itself is malformed
 * or incomplete, since a missing product would otherwise look discontinued.
 */
export function normaliseCatalogue(data: unknown): NormalisedCatalogue {
  const { list } = catalogueSchema.parse(data);
  const seen = new Set<string>();
  const products: NormalisedProduct[] = [];
  const rejected: RejectedRow[] = [];

  list.forEach((row, index) => {
    const result = providerProductSchema.safeParse(row);
    if (!result.success) {
      rejected.push({ index, productCode: codeOf(row), reason: describe(result.error) });
    } else if (seen.has(result.data.productCode)) {
      rejected.push({ index, productCode: result.data.productCode, reason: 'productCode: duplicate in this list' });
    } else {
      seen.add(result.data.productCode);
      products.push(result.data);
    }
  });

  return { products, rejected };
}
