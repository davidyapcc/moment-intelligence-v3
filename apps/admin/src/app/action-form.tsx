'use client';

import { startTransition, useActionState, type FormEvent, type ReactNode } from 'react';
import type { FormState } from '@/lib/form-state';
import { useAnnounce } from './notices';

interface ActionFormProps {
  action: (state: FormState, form: FormData) => Promise<FormState>;
  submit: string;
  children?: ReactNode;
}

/** A form over a Server Action that shows the answer and cannot be sent twice while waiting. */
export function ActionForm({ action, submit, children }: ActionFormProps) {
  const announce = useAnnounce();
  const [{ error }, formAction, isPending] = useActionState(async (state: FormState, form: FormData) => {
    const result = await action(state, form);
    announce(result.message ?? '');
    return result;
  }, {});

  // Sent from onSubmit rather than left to `action`: React empties a form after its action, which would put
  // the default back over a refused amount, and the next click would send that.
  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    startTransition(() => formAction(form));
  }

  return (
    <form action={formAction} onSubmit={send} className="inline">
      {children}
      <button disabled={isPending}>{submit}</button>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  );
}
