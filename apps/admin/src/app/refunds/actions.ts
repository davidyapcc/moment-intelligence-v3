'use server';

import { providerCreditSchema, refundApprovalSchema } from 'contracts';
import { actionId, run, submit } from '@/lib/actions';
import { api } from '@/lib/api';
import type { FormState } from '@/lib/form-state';
import type { Refund } from '@/lib/types';

export async function approveRefund(refundId: number, _state: FormState, form: FormData): Promise<FormState> {
  return submit(refundApprovalSchema, form, async (body) => {
    const { buyerRefundMyr } = await api<Refund>(`refunds/${actionId(refundId)}/approve`, 'POST', body);
    return `Approved MYR ${buyerRefundMyr}`;
  });
}

export async function rejectRefund(refundId: number): Promise<FormState> {
  return run(async () => {
    await api(`refunds/${actionId(refundId)}/reject`, 'POST');
    return 'Rejected';
  });
}

export async function recordCredit(itemId: number, _state: FormState, form: FormData): Promise<FormState> {
  return submit(providerCreditSchema, form, async (body) => {
    await api(`refund-items/${actionId(itemId)}/provider-credit`, 'PUT', body);
    return 'Credit recorded';
  });
}
