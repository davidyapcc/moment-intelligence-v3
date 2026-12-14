'use server';

import { overrideSchema, pricingConfigSchema } from 'contracts';
import { actionId, run, submit } from '@/lib/actions';
import { api } from '@/lib/api';
import type { FormState } from '@/lib/form-state';

export async function setOverride(variationId: number, _state: FormState, form: FormData): Promise<FormState> {
  return submit(overrideSchema, form, async (body) => {
    await api(`variations/${actionId(variationId)}/override`, 'PUT', body);
    return 'Override saved';
  });
}

export async function clearOverride(variationId: number): Promise<FormState> {
  return run(async () => {
    await api(`variations/${actionId(variationId)}/override`, 'DELETE');
    return 'Override cleared';
  });
}

export async function updatePricingConfig(_state: FormState, form: FormData): Promise<FormState> {
  return submit(pricingConfigSchema, form, async (body) => {
    const { markup, fxRateUsdMyr, flaggedListings } = await api<{
      markup: string;
      fxRateUsdMyr: string;
      flaggedListings: { title: string; reason: string }[];
    }>('pricing-config', 'PUT', body);
    const flagged = flaggedListings.map(({ title, reason }) => `\nFlagged: ${title}: ${reason}`).join('');
    return `Saved: markup ${markup}, ${fxRateUsdMyr} MYR per USD.${flagged}`;
  });
}
