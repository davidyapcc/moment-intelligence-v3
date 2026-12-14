import Link from 'next/link';
import { Filters } from '@/app/filters';
import { api } from '@/lib/api';
import { formatTime } from '@/lib/format';
import { pickQuery, type SearchParams } from '@/lib/query';
import type { OrderList } from '@/lib/types';

export default async function OrdersPage({ searchParams }: { searchParams: SearchParams }) {
  const query = pickQuery(await searchParams, ['channel', 'from', 'to', 'page']);
  const { orders, total, page, limit } = await api<OrderList>(`orders?${query}`);
  const pageHref = (to: number) => `/orders?${new URLSearchParams({ ...Object.fromEntries(query), page: String(to) })}`;

  return (
    <>
      <h1>Orders</h1>
      <Filters query={query} />
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Order</th>
              <th>Channel</th>
              <th>Placed (Malaysia)</th>
              <th>Buyer</th>
              <th>Channel status</th>
              <th>eSIMs</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr key={order.id}>
                <td>
                  <Link href={`/orders/${order.id}`}>{order.orderNo}</Link>
                </td>
                <td>{order.channel}</td>
                <td>{formatTime(order.placedAt)}</td>
                <td>{order.buyerName ?? '—'}</td>
                <td>{order.channelStatus ?? '—'}</td>
                <td>{order.esimStatuses.join(', ') || 'Not paid yet'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="inline">
        {total} orders
        {page > 1 && <Link href={pageHref(page - 1)}>Newer</Link>}
        {page * limit < total && <Link href={pageHref(page + 1)}>Older</Link>}
      </p>
    </>
  );
}
