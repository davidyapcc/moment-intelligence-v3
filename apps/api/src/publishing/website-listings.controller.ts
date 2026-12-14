import { Controller, Get } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { websiteListings } from './listing-views.js';

/**
 * The website's shop page: its own listings, with the variation ids `POST /orders` takes.
 * shortcut: the whole catalogue in one response, with no rate limit or cache; add them before real traffic.
 */
@Controller('listings')
export class WebsiteListingsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  list() {
    return websiteListings(this.prisma);
  }
}
