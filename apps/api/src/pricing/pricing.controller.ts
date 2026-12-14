import { Body, Controller, Delete, Get, Param, Put, UseGuards } from '@nestjs/common';
import { overrideSchema, pricingConfigSchema } from 'contracts';
import { z } from 'zod';
import { AdminApiKeyGuard } from '../auth/admin-api-key.guard.js';
import { parseRequest } from '../http/parse-request.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { loadRates, setOverride, updatePricingConfig } from './price-changes.js';
import type { Price } from './price.js';

const variationIdSchema = z.coerce.number().pipe(z.int32().positive());

@Controller('admin')
@UseGuards(AdminApiKeyGuard)
export class PricingController {
  constructor(private readonly prisma: PrismaService) {}

  @Put('variations/:id/override')
  setOverride(@Param('id') id: string, @Body() body: unknown): Promise<Price & { variationId: number }> {
    return this.override(id, parseRequest(overrideSchema, body).priceMyr);
  }

  @Delete('variations/:id/override')
  clearOverride(@Param('id') id: string): Promise<Price & { variationId: number }> {
    return this.override(id, null);
  }

  @Get('pricing-config')
  async config(): Promise<{ markup: string; fxRateUsdMyr: string }> {
    const { markup, fxRateUsdMyr } = await loadRates(this.prisma);
    return { markup: markup.toString(), fxRateUsdMyr: fxRateUsdMyr.toString() };
  }

  @Put('pricing-config')
  updateConfig(@Body() body: unknown): ReturnType<typeof updatePricingConfig> {
    return updatePricingConfig(this.prisma, parseRequest(pricingConfigSchema, body));
  }

  private async override(id: string, priceMyr: string | null): Promise<Price & { variationId: number }> {
    const variationId = parseRequest(variationIdSchema, id);
    return { variationId, ...(await setOverride(this.prisma, variationId, priceMyr)) };
  }
}
