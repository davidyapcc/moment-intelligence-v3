import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AdminApiKeyGuard } from '../auth/admin-api-key.guard.js';
import { parseRequest } from '../http/parse-request.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { profitReport, reportQuerySchema } from './profit-report.js';

@Controller('admin/reports')
@UseGuards(AdminApiKeyGuard)
export class AdminReportController {
  constructor(private readonly prisma: PrismaService) {}

  /** Profit and refund rate by day × channel × destination; `from` and `to` are Malaysian days, both included. */
  @Get('profit')
  async profit(@Query() query: unknown) {
    return { rows: await profitReport(this.prisma, parseRequest(reportQuerySchema, query)) };
  }
}
