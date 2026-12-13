import { esimUsage } from './esim-usage.js';

const usage = (providerOrderStatus: string | null, profileStatus: string | null) => esimUsage({ providerOrderStatus, profileStatus });

describe('esimUsage', () => {
  it.each([
    ['INUSE', null],
    ['USED', null],
    ['NOTACTIVE', 'Installed'],
    [null, 'Enabled'],
    [null, 'Deleted'],
    [null, 'downloaded'],
  ])('order status %s, profile %s: in use', (order, profile) => {
    expect(usage(order, profile)).toBe('IN_USE');
  });

  it.each([
    ['NOTACTIVE', null],
    [null, 'Released'],
    [null, 'nodownload'],
  ])('order status %s, profile %s: not installed', (order, profile) => {
    expect(usage(order, profile)).toBe('NOT_INSTALLED');
  });

  it.each([
    [null, null],
    ['EXPIRED', null],
    ['ABANDON', 'Unavailable'],
  ])('order status %s, profile %s: unknown', (order, profile) => {
    expect(usage(order, profile)).toBe('UNKNOWN');
  });
});
