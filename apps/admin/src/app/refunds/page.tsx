import { ActionForm } from '@/app/action-form';
import { api } from '@/lib/api';
import { formatTime } from '@/lib/format';
import type { Refund } from '@/lib/types';
import { approveRefund, recordCredit, rejectRefund } from './actions';

export default async function RefundsPage() {
  const [requested, awaiting] = await Promise.all([
    api<Refund[]>('refunds?status=REQUESTED'),
    api<Refund[]>('refunds?awaitingCredit=true'),
  ]);
  const items = awaiting.flatMap((refund) => refund.items.filter((item) => item.awaitingCredit).map((item) => ({ refund, item })));

  return (
    <>
      <h1>Refunds</h1>

      <section aria-labelledby="requested">
        <h2 id="requested">Waiting for a decision</h2>
        {requested.length === 0 ? (
          <p>Nothing is waiting.</p>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Requested</th>
                  <th>eSIMs</th>
                  <th>Decision</th>
                </tr>
              </thead>
              <tbody>
                {requested.map((refund) => (
                  <tr key={refund.id}>
                    <td>
                      {refund.orderNo}
                      <div className="muted">{refund.channel}</div>
                    </td>
                    <td>{formatTime(refund.createdAt)}</td>
                    <td>
                      {refund.items.map((item) => (
                        <div key={item.id}>
                          #{item.esimId} {item.productCode}: {item.usage}, cost USD {item.costUsd}
                          {item.flaggedReason && <span className="error"> {item.flaggedReason}</span>}
                        </div>
                      ))}
                    </td>
                    <td>
                      {refund.channel === 'WEBSITE' ? (
                        <>
                          <ActionForm action={approveRefund.bind(null, refund.id)} submit="Approve">
                            <label>
                              Buyer gets back (MYR)
                              <input name="buyerRefundMyr" inputMode="decimal" required defaultValue={refund.buyerRefundMyr} />
                            </label>
                          </ActionForm>
                          <ActionForm action={rejectRefund.bind(null, refund.id)} submit="Reject" />
                        </>
                      ) : (
                        <span className="muted">{refund.channel} decides its own returns</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section aria-labelledby="credits">
        <h2 id="credits">Awaiting provider credit</h2>
        {items.length === 0 ? (
          <p>Nothing is waiting.</p>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Order</th>
                  <th>eSIM</th>
                  <th className="number">Cost (USD)</th>
                  <th>Credit from the provider</th>
                </tr>
              </thead>
              <tbody>
                {items.map(({ refund, item }) => (
                  <tr key={item.id}>
                    <td>
                      {refund.orderNo}
                      <div className="muted">{refund.channel}</div>
                    </td>
                    <td>
                      #{item.esimId} {item.productCode}: {item.usage}
                    </td>
                    <td className="number">{item.costUsd}</td>
                    <td>
                      <ActionForm action={recordCredit.bind(null, item.id)} submit="Record credit">
                        <label>
                          Provider credit (USD)
                          <input name="creditUsd" inputMode="decimal" required />
                        </label>
                      </ActionForm>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
