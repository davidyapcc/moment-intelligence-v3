import { ActionForm } from '@/app/action-form';
import { api, orNotFound, pageId } from '@/lib/api';
import type { ListingDetail } from '@/lib/types';
import { clearOverride, setOverride } from '../actions';

export default async function PricesPage({ params }: { params: Promise<{ id: string }> }) {
  const id = pageId((await params).id);
  const listing = await api<ListingDetail>(`listings/${id}/variations`).catch(orNotFound);
  const isWebsite = listing.channel === 'WEBSITE';

  return (
    <>
      <h1>Prices: {listing.title}</h1>
      <p>
        {listing.channel}
        {!isWebsite && ` · ${listing.publishStatus}`}
      </p>
      {listing.publishError && <p className="error">{listing.publishError}</p>}
      {listing.flaggedReason && <p className="error">Flagged: {listing.flaggedReason}</p>}
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>{listing.tierNames.join(' / ')}</th>
              <th>Product</th>
              <th className="number">Default</th>
              <th className="number">Price (MYR)</th>
              <th>Override</th>
              <th>Push status</th>
            </tr>
          </thead>
          <tbody>
            {listing.variations.map((variation) => {
              const name = variation.tierValues.join(' / ');
              return (
                <tr key={variation.id}>
                  <td>{name}</td>
                  <td>{variation.productCode}</td>
                  <td className="number">{variation.defaultPriceMyr}</td>
                  <td className="number">{variation.priceMyr}</td>
                  <td>
                    <ActionForm action={setOverride.bind(null, variation.id)} submit="Set">
                      {/* Keyed by the stored value, so the field shows it again after a save or a clear. */}
                      <input
                        key={variation.overridePriceMyr}
                        name="priceMyr"
                        inputMode="decimal"
                        required
                        aria-label={`Override price for ${name} (MYR)`}
                        defaultValue={variation.overridePriceMyr ?? ''}
                      />
                    </ActionForm>
                    {variation.overridePriceMyr && <ActionForm action={clearOverride.bind(null, variation.id)} submit="Clear override" />}
                  </td>
                  <td>
                    {isWebsite ? (
                      <span className="muted">Read live</span>
                    ) : (
                      <>
                        {variation.priceSyncStatus}
                        {variation.pushedPriceMyr && <div className="muted">Channel has {variation.pushedPriceMyr}</div>}
                        {variation.priceSyncError && <div className="error">{variation.priceSyncError}</div>}
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
