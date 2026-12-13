import { Prisma } from '../generated/prisma/client.js';
import { defaultPriceMyr, priceOf } from './price.js';

const RATES = { markup: '1.5', fxRateUsdMyr: '4' };

describe('defaultPriceMyr', () => {
  it.each([
    ['2.88', '17.28'],
    ['18.98', '113.88'],
  ])("prices the brief's China example: USD %s is MYR %s", (cost, price) => {
    expect(defaultPriceMyr(cost, RATES)).toBe(price);
  });

  it.each([
    // In floating point 1.005 is 1.00499…, so these two come out a cent low.
    ['1.00', '1.005', '1', '1.01'],
    ['0.29', '1.5', '1', '0.44'],
    ['1.00', '1.0049', '1', '1.00'],
    ['3.33', '1.5', '4.123456', '20.60'],
  ])('rounds USD %s × %s × %s half-up to %s', (cost, markup, fxRateUsdMyr, price) => {
    expect(defaultPriceMyr(cost, { markup, fxRateUsdMyr })).toBe(price);
  });

  it('follows the markup and rate it is given', () => {
    expect(defaultPriceMyr('2.88', { markup: '2', fxRateUsdMyr: '4.5' })).toBe('25.92');
  });
});

describe('priceOf', () => {
  const providerProduct = { netPriceUsd: new Prisma.Decimal('2.88') };

  it('is the default price without an override', () => {
    expect(priceOf({ overridePriceMyr: null, providerProduct }, RATES)).toEqual({ priceMyr: '17.28', source: 'DEFAULT' });
  });

  it('is the override when one is set, whatever the rates say', () => {
    const variation = { overridePriceMyr: new Prisma.Decimal('19.9'), providerProduct };

    expect(priceOf(variation, RATES)).toEqual({ priceMyr: '19.90', source: 'OVERRIDE' });
    expect(priceOf(variation, { markup: '3', fxRateUsdMyr: '5' })).toEqual({ priceMyr: '19.90', source: 'OVERRIDE' });
  });
});
