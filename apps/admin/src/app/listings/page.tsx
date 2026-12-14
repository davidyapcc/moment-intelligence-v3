import Link from 'next/link';
import { ActionForm } from '@/app/action-form';
import { api } from '@/lib/api';
import { pickQuery, type SearchParams } from '@/lib/query';
import { CHANNELS, type ListingSummary, type PricingConfig } from '@/lib/types';
import { updatePricingConfig } from './actions';

export default async function ListingsPage({ searchParams }: { searchParams: SearchParams }) {
  const query = pickQuery(await searchParams, ['channel']);
  const [listings, pricing] = await Promise.all([
    api<ListingSummary[]>(`listings?${query}`),
    api<PricingConfig>('pricing-config'),
  ]);

  return (
    <>
      <h1>Listings</h1>
      <p className="inline">
        <Link href="/listings">All</Link>
        {CHANNELS.map((channel) => (
          <Link key={channel} href={`/listings?channel=${channel}`}>
            {channel}
          </Link>
        ))}
      </p>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Listing</th>
              <th>Channel</th>
              <th>Tiers</th>
              <th className="number">Variations</th>
              <th className="number">Price (MYR)</th>
              <th className="number">Highest ÷ lowest</th>
              <th>Publishing</th>
            </tr>
          </thead>
          <tbody>
            {listings.map((listing) => (
              <tr key={listing.id}>
                <td>
                  <Link href={`/listings/${listing.id}`}>{listing.title}</Link>
                </td>
                <td>{listing.channel}</td>
                <td>
                  {listing.tiers.map((tier) => (
                    <div key={tier.name}>
                      {tier.name}: {tier.values.join(', ')}
                    </div>
                  ))}
                </td>
                <td className="number">{listing.variationCount}</td>
                <td className="number">{listing.minPriceMyr ? `${listing.minPriceMyr} to ${listing.maxPriceMyr}` : '—'}</td>
                <td className="number">{listing.priceRatio ? `${listing.priceRatio}×` : '—'}</td>
                <td>
                  {listing.channel === 'WEBSITE' ? '—' : listing.publishStatus}
                  {listing.publishError && <div className="error">{listing.publishError}</div>}
                  {listing.flaggedReason && <div className="error">Flagged: {listing.flaggedReason}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {listings.length === 0 && <p>No listings yet: run pnpm db:seed.</p>}

      <section aria-labelledby="pricing">
        <h2 id="pricing">Default pricing</h2>
        <p className="muted">Default price = provider net price (USD) × markup × MYR per USD. Saving changes every price without an override.</p>
        <ActionForm action={updatePricingConfig} submit="Save pricing">
          <label>
            Markup
            <input key={pricing.markup} name="markup" inputMode="decimal" required defaultValue={pricing.markup} />
          </label>
          <label>
            MYR per USD
            <input key={pricing.fxRateUsdMyr} name="fxRateUsdMyr" inputMode="decimal" required defaultValue={pricing.fxRateUsdMyr} />
          </label>
        </ActionForm>
      </section>
    </>
  );
}
