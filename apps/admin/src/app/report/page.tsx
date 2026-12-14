import { Filters } from '@/app/filters';
import { api } from '@/lib/api';
import { pickQuery, type SearchParams } from '@/lib/query';
import type { ReportRow } from '@/lib/types';

export default async function ReportPage({ searchParams }: { searchParams: SearchParams }) {
  const query = pickQuery(await searchParams, ['channel', 'from', 'to']);
  const { rows } = await api<{ rows: ReportRow[] }>(`reports/profit?${query}`);

  return (
    <>
      <h1>Profit report</h1>
      <p className="muted">By Malaysian day, channel and destination, in MYR.</p>
      <Filters query={query} />
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Day</th>
              <th>Channel</th>
              <th>Destination</th>
              <th className="number">Orders</th>
              <th className="number">Not final</th>
              <th className="number">Income</th>
              <th className="number">eSIM cost</th>
              <th className="number">Buyer refunds</th>
              <th className="number">Provider credit</th>
              <th className="number">Fees</th>
              <th className="number">Profit</th>
              <th className="number">Refunded / bought</th>
              <th className="number">Refund rate</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.day} ${row.channel} ${row.destination}`}>
                <td className="nowrap">{row.day}</td>
                <td>{row.channel}</td>
                <td>{row.destination}</td>
                <td className="number">{row.orders}</td>
                <td className="number">{row.notFinalOrders}</td>
                <td className="number">{row.totals.CHANNEL_INCOME}</td>
                <td className="number">{row.totals.ESIM_COST}</td>
                <td className="number">{row.totals.BUYER_REFUND}</td>
                <td className="number">{row.totals.PROVIDER_CREDIT}</td>
                <td className="number">{row.totals.FEE}</td>
                <td className="number">{row.profitMyr}</td>
                <td className="number">
                  {row.esimsRefunded} / {row.esimsBought}
                </td>
                <td className="number">{row.refundRate === null ? '—' : `${(row.refundRate * 100).toFixed(2)}%`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && <p>No orders in this range.</p>}
    </>
  );
}
