import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { ListingDraft, ListingPublisher, PriceUpdate, PublishedListing } from '../channel-adapters.js';
import type { ShopeeListingDefaults } from '../listing-defaults.js';
import { parseResponse, RETRYABLE_ERRORS, type ShopeeClient, ShopeeError } from './shopee-client.js';
import { type ShopeeTiers, shopeeTiers } from './shopee-listing-limits.js';

const PATHS = {
  uploadImage: '/api/v2/media_space/upload_image',
  addItem: '/api/v2/product/add_item',
  initTierVariation: '/api/v2/product/init_tier_variation',
  updateTierVariation: '/api/v2/product/update_tier_variation',
  addModel: '/api/v2/product/add_model',
  deleteModel: '/api/v2/product/delete_model',
  getModelList: '/api/v2/product/get_model_list',
  updatePrice: '/api/v2/product/update_price',
} as const;

const uploadSchema = z.object({ image_info: z.object({ image_id: z.string().min(1) }) });
const addItemSchema = z.object({ item_id: z.number().int().positive() });
const modelListSchema = z.object({
  standardise_tier_variation: z.array(z.unknown()),
  model: z.array(z.object({ model_id: z.number().int(), model_sku: z.string(), tier_index: z.array(z.number().int()) })),
});
const updatePriceSchema = z.object({
  failure_list: z.array(z.object({ model_id: z.number(), failed_reason: z.string() })).default([]),
});

/** update_price takes 1 to 50 models of one item per call. */
const PRICE_BATCH_SIZE = 50;
/** eSIMs have no real stock, but every model needs one; nothing tops it up. */
const MODEL_STOCK = 999;
/** add_item's item must settle before init_tier_variation (docs/research/shopee-open-platform.md). */
const DEFAULT_ITEM_SETTLE_MS = 5_000;
const NO_BRAND_ID = 0;
const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

/** Shopee listings: one item per listing, one model per variation, model_sku = provider productCode (ADR 0010). */
export class ShopeeListingPublisher implements ListingPublisher {
  private imageId?: Promise<string>;

  constructor(
    private readonly client: ShopeeClient,
    private readonly defaults: ShopeeListingDefaults,
    private readonly itemSettleMs = DEFAULT_ITEM_SETTLE_MS,
  ) {}

  async publish(listing: ListingDraft): Promise<PublishedListing> {
    const tiers = shopeeTiers(listing);
    if (listing.externalItemId) {
      const itemId = Number(listing.externalItemId);
      await this.syncModels(itemId, listing, tiers);
      return this.published(itemId, listing);
    }

    const itemId = await this.addItem(listing);
    // Once the item exists, any failure is permanent and carries its id: a retry with externalItemId
    // still null would create a second item, while storing this id and publishing again finishes it.
    try {
      await sleep(this.itemSettleMs);
      await this.initTiers(itemId, listing, tiers);
      return await this.published(itemId, listing);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const code = error instanceof ShopeeError ? error.code : undefined;
      const message = `Shopee item ${itemId} was created but not finished; store externalItemId ${itemId} and publish again. ${reason}`;
      throw new ShopeeError(message, false, code, String(itemId));
    }
  }

  async updatePrices(externalItemId: string, prices: PriceUpdate[]): Promise<void> {
    for (let start = 0; start < prices.length; start += PRICE_BATCH_SIZE) {
      const batch = prices.slice(start, start + PRICE_BATCH_SIZE);
      const body = {
        item_id: Number(externalItemId),
        price_list: batch.map((price) => ({ model_id: Number(price.externalSkuId), original_price: Number(price.priceMyr) })),
      };
      const response = await this.client.shopCall(PATHS.updatePrice, { method: 'POST', body });
      const { failure_list } = parseResponse(updatePriceSchema, response, PATHS.updatePrice);
      if (failure_list.length > 0) {
        const reasons = failure_list.map((failure) => `model ${failure.model_id}: ${failure.failed_reason}`).join('; ');
        throw new ShopeeError(`Shopee refused prices of item ${externalItemId}: ${reasons}`, false);
      }
    }
  }

  /**
   * An add_item whose outcome is unknown (timeout, 5xx) may have made the item, so it is not retried: an
   * admin looks it up and links it. A rate limit refused it before doing anything.
   */
  private async addItem(listing: ListingDraft): Promise<number> {
    const prices = listing.variations.map((variation) => Number(variation.priceMyr));
    const { package: box } = this.defaults;
    const body = {
      item_name: listing.title,
      description: listing.description,
      // Each model has its own price; the item's is required, so it gets the lowest.
      original_price: Math.min(...prices),
      weight: box.weightKg,
      dimension: {
        package_length: Math.ceil(box.lengthCm),
        package_width: Math.ceil(box.widthCm),
        package_height: Math.ceil(box.heightCm),
      },
      category_id: this.defaults.categoryId,
      logistic_info: [{ logistic_id: this.defaults.logisticId, enabled: true }],
      image: { image_id_list: [await this.uploadedImageId()] },
      item_status: 'NORMAL',
      // shortcut: only "No Brand" is sent; a real brand also needs its original_brand_name in LISTING_DEFAULTS.
      ...(this.defaults.brandId === NO_BRAND_ID && { brand: { brand_id: NO_BRAND_ID, original_brand_name: 'No Brand' } }),
    };
    // Fetched first: a failed refresh sent nothing to add_item, so it stays retryable.
    const token = await this.client.accessToken();
    const response = await this.client.shopCall(PATHS.addItem, { method: 'POST', body }, token).catch((error: unknown) => {
      if (!(error instanceof ShopeeError) || !error.retryable || RETRYABLE_ERRORS.has(error.code ?? '')) throw error;
      throw new ShopeeError(`${error.message}; the item may exist: check Shopee for "${listing.title}" before retrying`, false, error.code);
    });
    return parseResponse(addItemSchema, response, PATHS.addItem).item_id;
  }

  private async initTiers(itemId: number, listing: ListingDraft, tiers: ShopeeTiers): Promise<void> {
    const model = listing.variations.map((variation, i) => this.newModel(variation.sellerSku, variation.priceMyr, tiers.tierIndex[i]));
    await this.client.shopCall(PATHS.initTierVariation, {
      method: 'POST',
      body: { item_id: itemId, standardise_tier_variation: tierVariation(listing.tierNames, tiers), model },
    });
  }

  /** The platform ids of the draft's variations, read back from the item. */
  private async published(itemId: number, listing: ListingDraft): Promise<PublishedListing> {
    const { model: models } = await this.modelList(itemId);
    const ids = new Map(models.map((model) => [model.model_sku, String(model.model_id)]));
    const skus = listing.variations.map(({ sellerSku }) => {
      const externalSkuId = ids.get(sellerSku);
      if (!externalSkuId) throw new ShopeeError(`Shopee item ${itemId} has no model for ${sellerSku} after publishing`, false);
      return { sellerSku, externalSkuId };
    });
    return { externalItemId: String(itemId), skus };
  }

  /**
   * Brings an item's models in line with the draft, matching them by model_sku: removes the
   * models no longer listed, sets the options (moving kept models to their new indexes), adds new
   * models and sets the kept models' prices. An item left without variations by a failed create
   * gets them as on create.
   */
  private async syncModels(itemId: number, listing: ListingDraft, tiers: ShopeeTiers): Promise<void> {
    const current = await this.modelList(itemId);
    if (current.standardise_tier_variation.length === 0 && current.model.length === 0) {
      await this.initTiers(itemId, listing, tiers);
      return;
    }
    if (current.standardise_tier_variation.length !== listing.tierNames.length) {
      throw new ShopeeError(`Shopee item ${itemId} has ${current.standardise_tier_variation.length} tiers; the number of tiers cannot change`, false);
    }
    const wanted = new Map(listing.variations.map((variation, i) => [variation.sellerSku, { variation, tierIndex: tiers.tierIndex[i] }]));
    const kept = current.model.filter((model) => wanted.has(model.model_sku));
    if (kept.length === 0) {
      throw new ShopeeError(`Shopee item ${itemId} keeps none of its models; Shopee cannot delete them all, create a new listing`, false);
    }

    for (const model of current.model.filter((m) => !wanted.has(m.model_sku))) {
      await this.client.shopCall(PATHS.deleteModel, { method: 'POST', body: { item_id: itemId, model_id: model.model_id } });
    }
    await this.client.shopCall(PATHS.updateTierVariation, {
      method: 'POST',
      body: {
        item_id: itemId,
        standardise_tier_variation: tierVariation(listing.tierNames, tiers),
        model_list: kept.map((model) => ({ model_id: model.model_id, tier_index: wanted.get(model.model_sku)!.tierIndex })),
      },
    });

    // Kept prices first: with them final, adding new models never meets a stale price past 7x.
    await this.updatePrices(
      String(itemId),
      kept.map((model) => {
        const { variation } = wanted.get(model.model_sku)!;
        return { externalSkuId: String(model.model_id), sellerSku: variation.sellerSku, priceMyr: variation.priceMyr };
      }),
    );
    const keptSkus = new Set(kept.map((model) => model.model_sku));
    const added = [...wanted.values()].filter(({ variation }) => !keptSkus.has(variation.sellerSku));
    if (added.length > 0) {
      const modelList = added.map(({ variation, tierIndex }) => this.newModel(variation.sellerSku, variation.priceMyr, tierIndex));
      await this.client.shopCall(PATHS.addModel, { method: 'POST', body: { item_id: itemId, model_list: modelList } });
    }
  }

  private newModel(sellerSku: string, priceMyr: string, tierIndex: number[]): object {
    return { tier_index: tierIndex, original_price: Number(priceMyr), model_sku: sellerSku, seller_stock: [{ stock: MODEL_STOCK }] };
  }

  private async modelList(itemId: number): Promise<z.infer<typeof modelListSchema>> {
    const response = await this.client.shopCall(PATHS.getModelList, { method: 'GET', query: { item_id: itemId } });
    return parseResponse(modelListSchema, response, PATHS.getModelList);
  }

  /** Uploads the configured image once per process; a failed upload is tried again next time. */
  private uploadedImageId(): Promise<string> {
    this.imageId ??= this.uploadImage().catch((error: unknown) => {
      this.imageId = undefined;
      throw error;
    });
    return this.imageId;
  }

  private async uploadImage(): Promise<string> {
    const path = this.defaults.imagePath;
    const type = IMAGE_TYPES[extname(path).toLowerCase()];
    if (!type) throw new ShopeeError(`Shopee listing image ${path} must be a JPG or PNG`, false);
    const form = new FormData();
    form.append('image', new Blob([await readFile(path)], { type }), basename(path));
    form.append('scene', 'normal');
    const response = await this.client.publicCall(PATHS.uploadImage, { method: 'POST', form });
    return parseResponse(uploadSchema, response, PATHS.uploadImage).image_info.image_id;
  }
}

/** Custom tiers: variation and option ids 0 with our own names (FAQ #288). */
function tierVariation(tierNames: string[], tiers: ShopeeTiers): object[] {
  return tierNames.map((name, tier) => ({
    variation_id: 0,
    variation_name: name,
    variation_option_list: tiers.options[tier].map((option) => ({ variation_option_id: 0, variation_option_name: option })),
  }));
}
