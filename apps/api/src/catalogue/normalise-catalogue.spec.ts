import { normaliseCatalogue } from './normalise-catalogue.js';

const dayPass = {
  productCode: 'A-0136-ES-AU-ab2-D-13D/60D-1GB',
  productName: '[eSIM] Hong Kong & Macau 1GB/Day 13 Days (60-Day Validity)',
  productType: 'DAILY_PACK',
  countryCodeList: ['MO', 'HK'],
  netPrice: 6.72,
  usagePeriod: 13,
  validityPeriod: 60,
  dataLimited: 'N',
  highSpeed: '1GB',
  ruleDesc: '1GB high-speed data per day, then reduced speed',
  activeType: 'AUTO_ACTIVATE',
};

const unlimited = {
  ...dayPass,
  productCode: 'A-0051-ES-AU-D-7D/60D-UNL',
  productName: '[eSIM] Thailand Unlimited 7 Days (60-Day Validity)',
  countryCodeList: ['TH'],
  netPrice: 9.1,
  usagePeriod: 7,
  highSpeed: undefined,
  ruleDesc: 'Unlimited data every day',
};

const dataPlan = {
  productCode: 'A-0047-ES-AU-MQ-T-K7-3D/60D-5GB',
  productName: '[eSIM] China 5GB/3 Days (60-Day Validity)',
  productType: 'DATA_PACK',
  countryCodeList: ['CN'],
  netPrice: 4.64,
  usagePeriod: 3,
  validityPeriod: 60,
  dataLimited: 'Y',
  dataTotal: 5,
  dataUnit: 'GB',
  ruleDesc: '5GB high-speed data in total, valid until used up or expired',
  activeType: 'AUTO_ACTIVATE',
};

const catalogue = (...list: unknown[]) => ({ total: list.length, list });

describe('normaliseCatalogue', () => {
  it('turns a day pass into a per-day allowance in MB, with a sorted country group', () => {
    const { products, rejected } = normaliseCatalogue(catalogue(dayPass));

    expect(rejected).toEqual([]);
    expect(products).toEqual([
      {
        productCode: 'A-0136-ES-AU-ab2-D-13D/60D-1GB',
        name: '[eSIM] Hong Kong & Macau 1GB/Day 13 Days (60-Day Validity)',
        type: 'DAY_PASS',
        countryGroup: 'HK|MO',
        dataPerDayMb: 1024,
        dataTotalMb: null,
        isUnlimited: false,
        days: 13,
        netPriceUsd: '6.72',
      },
    ]);
  });

  it('reads a 100GB/Day top tier as a capped day pass, not unlimited', () => {
    const { products } = normaliseCatalogue(catalogue({ ...dayPass, highSpeed: '100GB' }));

    expect(products[0]).toMatchObject({ dataPerDayMb: 102_400, isUnlimited: false });
  });

  it('reads a day pass with no highSpeed and an "Unlimited" ruleDesc as unlimited', () => {
    const { products, rejected } = normaliseCatalogue(catalogue(unlimited));

    expect(rejected).toEqual([]);
    expect(products[0]).toMatchObject({
      type: 'DAY_PASS',
      countryGroup: 'TH',
      dataPerDayMb: null,
      dataTotalMb: null,
      isUnlimited: true,
      days: 7,
      netPriceUsd: '9.10',
    });
  });

  it('turns a data plan into a total allowance in MB', () => {
    const { products } = normaliseCatalogue(catalogue(dataPlan, { ...dataPlan, productCode: 'MB', dataTotal: 500, dataUnit: 'MB' }));

    expect(products.map((p) => [p.type, p.dataTotalMb, p.dataPerDayMb, p.isUnlimited])).toEqual([
      ['DATA_PLAN', 5120, null, false],
      ['DATA_PLAN', 500, null, false],
    ]);
  });

  it('reports bad rows with their index and productCode and keeps the good ones', () => {
    const { products, rejected } = normaliseCatalogue(
      catalogue(
        dataPlan,
        { ...dataPlan, productCode: 'NO-TOTAL', dataTotal: undefined },
        { ...unlimited, productCode: 'NO-CAP', ruleDesc: 'Fair usage applies' },
        { ...dayPass, productCode: 'BAD-PRICE', netPrice: 1.234 },
        { ...dayPass, productCode: 'ZERO-CAP', highSpeed: '0GB' },
        { ...dataPlan, productCode: 'HUGE', dataTotal: 3_000_000, usagePeriod: 100_000 },
        { ...dayPass, productCode: undefined },
        'not a product',
        dataPlan,
      ),
    );

    expect(products.map((p) => p.productCode)).toEqual([dataPlan.productCode]);
    expect(rejected.map(({ index, productCode }) => [index, productCode])).toEqual([
      [1, 'NO-TOTAL'],
      [2, 'NO-CAP'],
      [3, 'BAD-PRICE'],
      [4, 'ZERO-CAP'],
      [5, 'HUGE'],
      [6, undefined],
      [7, undefined],
      [8, dataPlan.productCode],
    ]);
    expect(rejected[0]?.reason).toMatch(/dataTotal/);
    expect(rejected[1]?.reason).toMatch(/highSpeed/);
    expect(rejected[3]?.reason).toMatch(/highSpeed/);
    expect(rejected[4]?.reason).toMatch(/usagePeriod.*dataTotal/);
    expect(rejected[5]?.reason).toMatch(/productCode/);
    expect(rejected[7]?.reason).toMatch(/duplicate/i);
  });

  it('refuses a list shorter than its total, since absent products would look discontinued', () => {
    expect(() => normaliseCatalogue({ total: 2, list: [dataPlan] })).toThrow(/incomplete/);
  });

  it('refuses an empty list, which would discontinue every product', () => {
    expect(() => normaliseCatalogue({ total: 0, list: [] })).toThrow(/empty/);
  });
});
