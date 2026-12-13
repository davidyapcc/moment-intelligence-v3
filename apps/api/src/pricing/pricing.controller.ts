import { BadRequestException, Body, Controller, Delete, Param, Put, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminApiKeyGuard } from '../auth/admin-api-key.guard.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { setOverride, updatePricingConfig } from './price-changes.js';
import type { Price } from './price.js';

// Decimals arrive as strings, as entered, and must fit their columns and be above 0.
const positiveDecimal = (integerDigits: number, places: number) =>
  z
    .string()
    .regex(new RegExp(`^\\d{1,${integerDigits}}(\\.\\d{1,${places}})?$`), `a decimal string with at most ${places} decimal places`)
    .refine((value) => Number(value) > 0, 'must be above 0');

const variationIdSchema = z.coerce.number().pipe(z.int32().positive());
const overrideSchema = z.object({ priceMyr: positiveDecimal(10, 2) });
const pricingConfigSchema = z.object({ markup: positiveDecimal(4, 4), fxRateUsdMyr: positiveDecimal(6, 6) });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestException(z.prettifyError(result.error));
  return result.data;
}

@Controller('admin')
@UseGuards(AdminApiKeyGuard)
export class PricingController {
  constructor(private readonly prisma: PrismaService) {}

  @Put('variations/:id/override')
  setOverride(@Param('id') id: string, @Body() body: unknown): Promise<Price & { variationId: number }> {
    return this.override(id, parse(overrideSchema, body).priceMyr);
  }

  @Delete('variations/:id/override')
  clearOverride(@Param('id') id: string): Promise<Price & { variationId: number }> {
    return this.override(id, null);
  }

  @Put('pricing-config')
  updateConfig(@Body() body: unknown): ReturnType<typeof updatePricingConfig> {
    return updatePricingConfig(this.prisma, parse(pricingConfigSchema, body));
  }

  private async override(id: string, priceMyr: string | null): Promise<Price & { variationId: number }> {
    const variationId = parse(variationIdSchema, id);
    return { variationId, ...(await setOverride(this.prisma, variationId, priceMyr)) };
  }
}
