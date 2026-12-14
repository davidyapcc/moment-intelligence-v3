import { api, orNotFound, pageId } from '@/lib/api';
import { formatTime } from '@/lib/format';
import type { OrderDetail, OrderProfit } from '@/lib/types';

export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const id = pageId((await params).id);
  const [order, profit] = await Promise.all([
    api<OrderDetail>(`orders/${id}`).catch(orNotFound),
    api<OrderProfit>(`orders/${id}/profit`).catch(orNotFound),
  ]);
  const esims = order.items.flatMap((item) => item.esims.map((esim) => ({ item, esim })));

  return (
    <>
      <h1>Order {order.orderNo}</h1>
      <p>
        {order.channel} · placed {formatTime(order.placedAt)} · {order.channelStatus ?? 'no channel status'}
        <br />
        {order.buyerName ?? 'Buyer not shared'} {order.buyerEmail}
      </p>

      <section aria-labelledby="items">
        <h2 id="items">Items</h2>
        <ul>
          {order.items.map((item) => (
            <li key={item.id}>
              {item.quantity} × {item.productCode} ({item.tierValues.join(' / ')}) at MYR {item.unitPriceMyr}
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="esims">
        <h2 id="esims">eSIMs</h2>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>eSIM</th>
                <th>Product</th>
                <th>Status</th>
                <th>ICCID</th>
                <th>Provider</th>
                <th>Purchase</th>
              </tr>
            </thead>
            <tbody>
              {esims.map(({ item, esim }) => (
                <tr key={esim.id}>
                  <td>#{esim.id}</td>
                  <td>{item.productCode}</td>
                  <td>
                    {esim.status}
                    {esim.flaggedReason && <div className="error">{esim.flaggedReason}</div>}
                  </td>
                  <td>{esim.iccid ?? '—'}</td>
                  <td>{[esim.providerOrderStatus, esim.profileStatus].filter(Boolean).join(', ') || '—'}</td>
                  <td>
                    {esim.purchaseStatus ?? '—'}
                    {esim.purchaseError && <div className="error">{esim.purchaseError}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {esims.length === 0 && <p>No eSIMs: the order is not paid yet.</p>}
      </section>

      <section aria-labelledby="profit">
        <h2 id="profit">Profit</h2>
        <p>
          <strong>MYR {profit.profitMyr}</strong> {profit.isFinal ? '(final)' : '(not final yet)'} · {order.fxRateUsdMyr} MYR per USD
        </p>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Entry</th>
                <th>Source</th>
                <th>eSIM</th>
                <th className="number">Amount</th>
                <th className="number">MYR</th>
                <th>Figure</th>
              </tr>
            </thead>
            <tbody>
              {profit.entries.map((entry, index) => (
                <tr key={index}>
                  <td>
                    {entry.label ?? entry.kind}
                    <div className="muted">{entry.kind}</div>
                  </td>
                  <td>{entry.source}</td>
                  <td>{entry.esimId === null ? '—' : `#${entry.esimId}`}</td>
                  <td className="number">
                    {entry.currency} {entry.amount}
                  </td>
                  <td className="number">{entry.amountMyr}</td>
                  <td>{entry.isFinal ? 'Final' : 'Estimate'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {profit.infoLines.map((line) => (
          <p key={line.refundId} className="muted">
            Buyer got back MYR {line.buyerRefundMyr}, not subtracted here: {line.note}
          </p>
        ))}
      </section>
    </>
  );
}
