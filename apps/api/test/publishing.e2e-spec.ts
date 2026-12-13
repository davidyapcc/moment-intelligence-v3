import { setTimeout as sleep } from 'node:timers/promises';
import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { ADMIN_API_KEY_HEADER } from '../src/auth/admin-api-key.guard.js';
import { CHANNEL_REGISTRY, type MarketplaceChannel } from '../src/channels/channel-adapters.js';
import { LazadaError } from '../src/channels/lazada/lazada-client.js';
import { ShopeeError } from '../src/channels/shopee/shopee-client.js';
import { StubChannel, stubAdapters } from '../src/channels/stub/stub-channel.js';
import type { Channel } from '../src/generated/prisma/enums.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { queueUnpublished } from '../src/publishing/listing-queue.js';
import { OutboxRelay } from '../src/queue/outbox-relay.js';
import { LISTING_QUEUES } from '../src/queue/outbox.js';

const HELD = "listing breaks Shopee's 7× limit";

const stubs: Record<MarketplaceChannel, StubChannel> = {
  SHOPEE: new StubChannel('SHOPEE', 'shopee-secret'),
  LAZADA: new StubChannel('LAZADA', 'lazada-secret'),
};

let app: INestApplication<App>;
let prisma: PrismaService;
let relay: OutboxRelay;
let queues: Record<MarketplaceChannel, Queue>;
let globalConcurrency: (number | null)[];

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(CHANNEL_REGISTRY)
    .useValue({ SHOPEE: stubAdapters(stubs.SHOPEE), LAZADA: stubAdapters(stubs.LAZADA) })
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  prisma = app.get(PrismaService);
  relay = app.get(OutboxRelay);
  // The tests relay by hand, so nothing happens between two assertions.
  relay.onApplicationShutdown();
  queues = {
    SHOPEE: app.get<Queue>(getQueueToken(LISTING_QUEUES.SHOPEE)),
    LAZADA: app.get<Queue>(getQueueToken(LISTING_QUEUES.LAZADA)),
  };
  globalConcurrency = await Promise.all(Object.values(queues).map((q) => q.getGlobalConcurrency()));
});

afterAll(async () => {
  await app.close();
});

// Every test starts with two products (MYR 6.00 and 12.00) listed once on each channel, unpublished.
let listings: Record<Channel, { id: number; cheap: number; dear: number }>;

beforeEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(Object.values(queues).map((queue) => queue.obliterate({ force: true })));
  for (const stub of Object.values(stubs)) {
    stub.published.clear();
    stub.priceUpdates.length = 0;
  }
  await prisma.outboxMessage.deleteMany();
  await prisma.variation.deleteMany();
  await prisma.listing.deleteMany();
  await prisma.providerProduct.deleteMany();
  const products = await Promise.all(
    [
      { productCode: 'CHEAP', netPriceUsd: '1.00', days: 1 },
      { productCode: 'DEAR', netPriceUsd: '2.00', days: 7 },
    ].map((p) =>
      prisma.providerProduct.create({
        data: { ...p, name: p.productCode, type: 'DATA_PLAN', countryGroup: 'SG', dataTotalMb: 1024, lastSyncedAt: new Date() },
      }),
    ),
  );
  const list = async (channel: Channel) => {
    const listing = await prisma.listing.create({
      data: {
        channel,
        title: `Singapore on ${channel}`,
        tierNames: ['Data', 'Days'],
        variations: { create: products.map((p) => ({ providerProductId: p.id, tierValues: ['1GB', `${p.days} Days`] })) },
      },
      include: { variations: { orderBy: { id: 'asc' } } },
    });
    return { id: listing.id, cheap: listing.variations[0]!.id, dear: listing.variations[1]!.id };
  };
  listings = { SHOPEE: await list('SHOPEE'), LAZADA: await list('LAZADA'), WEBSITE: await list('WEBSITE') };
});

// Helpers -------------------------------------------------------------------

const post = (path: string) =>
  request(app.getHttpServer()).post(path).set(ADMIN_API_KEY_HEADER, process.env.ADMIN_API_KEY!);
const publishAll = () => post('/admin/listings/publish').expect(202);
const publishOne = (id: number, body?: object) => post(`/admin/listings/${id}/publish`).send(body);
const pushPrices = (id: number) => post(`/admin/listings/${id}/push-prices`);
const override = (variationId: number, priceMyr: string) =>
  request(app.getHttpServer())
    .put(`/admin/variations/${variationId}/override`)
    .set(ADMIN_API_KEY_HEADER, process.env.ADMIN_API_KEY!)
    .send({ priceMyr })
    .expect(200);

/** Waits until no job is waiting or running; jobs waiting out a backoff stay delayed. */
async function settle(): Promise<void> {
  await vi.waitFor(
    async () => {
      for (const queue of Object.values(queues)) {
        expect(await queue.getJobCounts('wait', 'active', 'prioritized')).toEqual({ wait: 0, active: 0, prioritized: 0 });
      }
    },
    { timeout: 10_000, interval: 20 },
  );
}

async function run(): Promise<void> {
  while ((await relay.relayBatch()) > 0);
  await settle();
}

/** Ends every backoff now and runs the retries. */
async function retryNow(): Promise<void> {
  for (const queue of Object.values(queues)) {
    for (const job of await queue.getDelayed()) await job.promote();
  }
  await settle();
}

async function publishEverything(): Promise<void> {
  await publishAll();
  await run();
}

const listingRow = (id: number) =>
  prisma.listing.findUniqueOrThrow({ where: { id }, include: { variations: { orderBy: { id: 'asc' } } } });

const variationStates = async (listingId: number) =>
  (await listingRow(listingId)).variations.map((v) => ({
    status: v.priceSyncStatus,
    pushed: v.pushedPriceMyr?.toFixed(2) ?? null,
    error: v.priceSyncError,
  }));

const synced = (...prices: string[]) => prices.map((pushed) => ({ status: 'SYNCED', pushed, error: null }));

const delayedJobs = async () =>
  (await Promise.all(Object.values(queues).map((queue) => queue.getDelayed()))).flat();

// Tests ---------------------------------------------------------------------

describe('queueing a publish', () => {
  const publishMessages = () => prisma.outboxMessage.count({ where: { type: 'publish-listing' } });

  it('queues each unpublished marketplace listing once, and nothing for the website', async () => {
    const { body } = await publishAll();

    expect(body).toEqual({ queued: 2 });
    expect(await publishMessages()).toBe(2);
    expect((await listingRow(listings.SHOPEE.id)).publishStatus).toBe('PENDING');
    expect((await listingRow(listings.WEBSITE.id)).publishStatus).toBe('UNPUBLISHED');
    // What the command and the seed call: running it again queues nothing.
    expect(await queueUnpublished(prisma)).toBe(0);
    expect(await publishMessages()).toBe(2);
  });

  it('queues one channel with ?channel=, and refuses a channel without a publisher', async () => {
    const { body } = await post('/admin/listings/publish?channel=LAZADA').expect(202);

    expect(body).toEqual({ queued: 1 });
    expect((await listingRow(listings.SHOPEE.id)).publishStatus).toBe('UNPUBLISHED');
    await post('/admin/listings/publish?channel=WEBSITE').expect(400);
    await post('/admin/listings/publish?chanel=SHOPEE').expect(400); // a typo must not publish both
  });

  it('answers 404, 409 and 400 on the single-listing routes', async () => {
    await publishOne(999_999).expect(404);
    await publishOne(listings.WEBSITE.id).expect(409);
    await pushPrices(listings.WEBSITE.id).expect(409);
    await pushPrices(listings.SHOPEE.id).expect(409); // not published yet
    await publishOne(listings.SHOPEE.id, { externalItemID: '123' }).expect(400); // a typo must not create a second item
    await publishOne(listings.SHOPEE.id, { externalItemId: 'no spaces allowed' }).expect(400);
    await post('/admin/listings/abc/publish').expect(400);
    await publishEverything();
    await publishOne(listings.SHOPEE.id).expect(409); // already published
  });

  it('needs the admin key', async () => {
    const server = app.getHttpServer();
    await request(server).post('/admin/listings/publish').expect(401);
    await request(server).post(`/admin/listings/${listings.SHOPEE.id}/publish`).expect(401);
    await request(server).post(`/admin/listings/${listings.SHOPEE.id}/push-prices`).expect(401);
  });
});

describe('publishing', () => {
  it('sends current prices and stores the ids, SYNCED, on both marketplaces', async () => {
    await override(listings.LAZADA.cheap, '7.00');

    await publishEverything();

    for (const [channel, cheap] of [['SHOPEE', '6.00'], ['LAZADA', '7.00']] as const) {
      const listing = await listingRow(listings[channel].id);
      const item = stubs[channel].published.get(listing.externalItemId!)!;
      expect(listing).toMatchObject({ publishStatus: 'PUBLISHED', publishError: null });
      expect(item.tierNames).toEqual(['Data', 'Days']);
      expect(item.variations).toEqual(
        listing.variations.map((v, i) => ({
          sellerSku: ['CHEAP', 'DEAR'][i],
          externalSkuId: v.externalSkuId,
          tierValues: v.tierValues,
          priceMyr: [cheap, '12.00'][i],
        })),
      );
      expect(await variationStates(listing.id)).toEqual(synced(cheap, '12.00'));
    }
    expect((await listingRow(listings.WEBSITE.id)).externalItemId).toBeNull();
  });

  it('retries a retryable failure with backoff and then succeeds', async () => {
    stubs.SHOPEE.failNext(new ShopeeError('rate limited', true));

    await publishEverything();

    expect(await listingRow(listings.SHOPEE.id)).toMatchObject({ publishStatus: 'PENDING', publishError: 'rate limited' });
    const [job] = await delayedJobs();
    expect(job!.opts).toMatchObject({ attempts: 8, backoff: { type: 'exponential', delay: 30_000 } });

    await retryNow();

    expect(await listingRow(listings.SHOPEE.id)).toMatchObject({ publishStatus: 'PUBLISHED', publishError: null });
    expect(stubs.SHOPEE.published.size).toBe(1);
  });

  it('fails at once on a permanent error, until an admin queues it again', async () => {
    stubs.LAZADA.failNext(new LazadaError('bad category', false));

    await publishEverything();

    expect(await listingRow(listings.LAZADA.id)).toMatchObject({ publishStatus: 'FAILED', publishError: 'bad category' });
    expect(await delayedJobs()).toEqual([]);
    expect(await queueUnpublished(prisma)).toBe(0);

    await publishOne(listings.LAZADA.id).expect(202);
    await run();

    expect(await listingRow(listings.LAZADA.id)).toMatchObject({ publishStatus: 'PUBLISHED', publishError: null });
  });

  it('gives up after 8 attempts', async () => {
    const publish = vi.spyOn(stubs.SHOPEE, 'publish').mockRejectedValue(new ShopeeError('still down', true));

    await publishEverything();
    for (let retry = 0; retry < 7; retry++) await retryNow();

    expect(publish).toHaveBeenCalledTimes(8);
    expect(await delayedJobs()).toEqual([]);
    expect(await listingRow(listings.SHOPEE.id)).toMatchObject({ publishStatus: 'FAILED', publishError: 'still down' });
  });

  it('skips a published listing when the job runs again', async () => {
    await publishEverything();
    const publish = vi.spyOn(stubs.SHOPEE, 'publish');
    await prisma.outboxMessage.updateMany({ where: { type: 'publish-listing' }, data: { status: 'PENDING' } });
    await queues.SHOPEE.obliterate({ force: true });

    await run();

    expect(publish).not.toHaveBeenCalled();
    expect(stubs.SHOPEE.published.size).toBe(1);
  });

  it('stores the id of a half-made Shopee item and finishes it on the retry', async () => {
    const publish = stubs.SHOPEE.publish.bind(stubs.SHOPEE);
    vi.spyOn(stubs.SHOPEE, 'publish').mockImplementationOnce(async (draft) => {
      const made = await publish(draft);
      // As the real client reports it: permanent without the id, carrying the item it made.
      throw new ShopeeError('init_tier_variation failed', false, 'error_busy', made.externalItemId);
    });

    await publishEverything();

    const half = await listingRow(listings.SHOPEE.id);
    expect(half.publishStatus).toBe('PENDING');
    expect([...stubs.SHOPEE.published.keys()]).toEqual([half.externalItemId]);

    await retryNow();

    expect((await listingRow(listings.SHOPEE.id)).publishStatus).toBe('PUBLISHED');
    expect([...stubs.SHOPEE.published.keys()]).toEqual([half.externalItemId]);
  });

  it('keeps the new item id when saving the rest fails, so the retry does not create another', async () => {
    const publish = stubs.LAZADA.publish.bind(stubs.LAZADA);
    vi.spyOn(stubs.LAZADA, 'publish').mockImplementationOnce(async (draft) => {
      const made = await publish(draft);
      // Two variations with one SKU id break a unique index, so the write of the ids fails.
      return { ...made, skus: made.skus.map((sku) => ({ ...sku, externalSkuId: 'SAME' })) };
    });

    await publishEverything();

    const half = await listingRow(listings.LAZADA.id);
    expect(half).toMatchObject({ publishStatus: 'PENDING', externalItemId: [...stubs.LAZADA.published.keys()][0] });

    await retryNow();

    expect((await listingRow(listings.LAZADA.id)).publishStatus).toBe('PUBLISHED');
    expect(stubs.LAZADA.published.size).toBe(1);
  });

  it('fails a half-made Lazada item, and publishes it once an admin links it, without a second create', async () => {
    const publish = stubs.LAZADA.publish.bind(stubs.LAZADA);
    vi.spyOn(stubs.LAZADA, 'publish').mockImplementationOnce(async (draft) => {
      const made = await publish(draft);
      throw new LazadaError(`Lazada item ${made.externalItemId} has no SKU after publishing`, false);
    });

    await publishEverything();

    expect(await listingRow(listings.LAZADA.id)).toMatchObject({ publishStatus: 'FAILED', externalItemId: null });
    await publishAll(); // e.g. the seed again
    await run();
    expect(stubs.LAZADA.published.size).toBe(1);

    const [itemId] = stubs.LAZADA.published.keys();
    await publishOne(listings.LAZADA.id, { externalItemId: itemId }).expect(202);
    await run();

    expect(await listingRow(listings.LAZADA.id)).toMatchObject({ publishStatus: 'PUBLISHED', externalItemId: itemId });
    expect(stubs.LAZADA.published.size).toBe(1);
  });

  it('refuses to link an item another listing already has', async () => {
    await publishEverything();
    const { externalItemId } = await listingRow(listings.LAZADA.id);
    const other = await prisma.listing.create({ data: { channel: 'LAZADA', title: 'Other', tierNames: ['Data'] } });

    await publishOne(other.id, { externalItemId }).expect(409);
  });
});

describe('pushing prices', () => {
  it('sends only the changed prices of a listing in one call', async () => {
    await publishEverything();
    await override(listings.SHOPEE.cheap, '7.00');

    await run();

    const { variations, externalItemId } = await listingRow(listings.SHOPEE.id);
    expect(stubs.SHOPEE.priceUpdates).toEqual([
      { externalItemId, prices: [{ externalSkuId: variations[0]!.externalSkuId, sellerSku: 'CHEAP', priceMyr: '7.00' }] },
    ]);
    expect(await variationStates(listings.SHOPEE.id)).toEqual(synced('7.00', '12.00'));
    expect(stubs.LAZADA.priceUpdates).toEqual([]);
  });

  it('pushes nothing for the website', async () => {
    await override(listings.WEBSITE.cheap, '7.00');

    await run();

    expect([...stubs.SHOPEE.priceUpdates, ...stubs.LAZADA.priceUpdates]).toEqual([]);
  });

  it('leaves an unpublished listing PENDING, and the publish syncs it', async () => {
    await override(listings.SHOPEE.cheap, '7.00');

    await run();

    expect(stubs.SHOPEE.priceUpdates).toEqual([]);
    expect((await variationStates(listings.SHOPEE.id)).map((v) => v.status)).toEqual(['PENDING', 'PENDING']);

    await publishEverything();

    expect(await variationStates(listings.SHOPEE.id)).toEqual(synced('7.00', '12.00'));
  });

  it('records the error, retries and then marks the variation SYNCED', async () => {
    await publishEverything();
    await override(listings.LAZADA.cheap, '7.00');
    stubs.LAZADA.failNext(new LazadaError('timeout', true));

    await run();

    expect((await variationStates(listings.LAZADA.id))[0]).toEqual({ status: 'PENDING', pushed: null, error: 'timeout' });

    await retryNow();

    expect(await variationStates(listings.LAZADA.id)).toEqual(synced('7.00', '12.00'));
  });

  it('marks the variation FAILED on a permanent error, and push-prices queues it again', async () => {
    await publishEverything();
    await override(listings.LAZADA.cheap, '7.00');
    stubs.LAZADA.failNext(new LazadaError('price refused', false));

    await run();

    expect(await variationStates(listings.LAZADA.id)).toEqual([
      { status: 'FAILED', pushed: null, error: 'price refused' },
      ...synced('12.00'),
    ]);

    await pushPrices(listings.LAZADA.id).expect(202);
    await run();

    expect(await variationStates(listings.LAZADA.id)).toEqual(synced('7.00', '12.00'));
  });

  it('keeps a price changed during a push PENDING until the next push sends it', async () => {
    await publishEverything();
    await override(listings.SHOPEE.cheap, '7.00');
    const updatePrices = stubs.SHOPEE.updatePrices.bind(stubs.SHOPEE);
    let statusAfterFirstPush: string | undefined;
    vi.spyOn(stubs.SHOPEE, 'updatePrices')
      .mockImplementationOnce(async (itemId, prices) => {
        await override(listings.SHOPEE.cheap, '8.00');
        await updatePrices(itemId, prices);
      })
      .mockImplementationOnce(async (itemId, prices) => {
        statusAfterFirstPush = (await variationStates(listings.SHOPEE.id))[0]!.status;
        await updatePrices(itemId, prices);
      });

    await run();
    await run(); // the message written during the first push

    expect(statusAfterFirstPush).toBe('PENDING');
    expect(await variationStates(listings.SHOPEE.id)).toEqual(synced('8.00', '12.00'));
  });

  it('runs the jobs for one listing one at a time', async () => {
    expect(globalConcurrency).toEqual([1, 1]);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const publish = stubs.SHOPEE.publish.bind(stubs.SHOPEE);
    const events: string[] = [];
    vi.spyOn(stubs.SHOPEE, 'publish').mockImplementationOnce(async (draft) => {
      await blocked;
      events.push('publish done');
      return publish(draft);
    });
    await publishAll();
    await relay.relayBatch();
    await override(listings.SHOPEE.cheap, '7.00');
    await relay.relayBatch();
    await sleep(300);

    expect(await queues.SHOPEE.getJobCounts('wait', 'active')).toEqual({ wait: 1, active: 1 });
    release();
    await settle();

    // The push ran after the publish, so it found the listing published.
    expect(events).toEqual(['publish done']);
    expect(await variationStates(listings.SHOPEE.id)).toEqual(synced('7.00', '12.00'));
  });
});

describe('a flagged Shopee listing', () => {
  const flag = () => prisma.listing.update({ where: { id: listings.SHOPEE.id }, data: { flaggedReason: 'too wide' } });
  const heldState = (pushed: string | null) => ({ status: 'FAILED', pushed, error: HELD });

  it('is not sent, and an override that fixes it clears the flag and pushes', async () => {
    await publishEverything();
    // USD 0.10 sells at 0.60 against 12.00: 20×.
    await prisma.providerProduct.update({ where: { productCode: 'CHEAP' }, data: { netPriceUsd: '0.10' } });
    await flag();
    await pushPrices(listings.SHOPEE.id).expect(202);

    await run();

    expect(stubs.SHOPEE.priceUpdates).toEqual([]);
    expect(await variationStates(listings.SHOPEE.id)).toEqual([heldState('6.00'), heldState('12.00')]);

    await override(listings.SHOPEE.cheap, '2.00');
    await run();

    expect((await listingRow(listings.SHOPEE.id)).flaggedReason).toBeNull();
    expect(await variationStates(listings.SHOPEE.id)).toEqual(synced('2.00', '12.00'));
  });

  it('keeps the flag while an override still leaves it past 7×', async () => {
    await prisma.providerProduct.update({ where: { productCode: 'CHEAP' }, data: { netPriceUsd: '0.10' } });
    await flag();

    await override(listings.SHOPEE.cheap, '1.00'); // narrower, still 12×

    expect((await listingRow(listings.SHOPEE.id)).flaggedReason).toBe('too wide');
  });

  it('is not published either, and is published once fixed', async () => {
    await prisma.providerProduct.update({ where: { productCode: 'CHEAP' }, data: { netPriceUsd: '0.10' } });
    await flag();
    const publish = vi.spyOn(stubs.SHOPEE, 'publish');

    await publishEverything();

    expect(publish).not.toHaveBeenCalled();
    expect(await listingRow(listings.SHOPEE.id)).toMatchObject({ publishStatus: 'FAILED', publishError: HELD });

    await override(listings.SHOPEE.cheap, '2.00');
    await run();

    expect((await listingRow(listings.SHOPEE.id)).publishStatus).toBe('PUBLISHED');
    expect(await variationStates(listings.SHOPEE.id)).toEqual(synced('2.00', '12.00'));
  });
});
