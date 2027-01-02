'use client';

import { useActionState } from 'react';
import { reserve } from './actions';

export function ReserveForm() {
  const [result, act, pending] = useActionState(reserve, '');
  return (
    <form action={act}>
      <button type="submit" name="sku" value="tea-01" disabled={pending}>
        Reserve tea (server action)
      </button>{' '}
      <button type="submit" name="sku" value="gone" disabled={pending}>
        Reserve what is gone (404 on the server)
      </button>
      <pre>{result || 'Nothing reserved yet.'}</pre>
    </form>
  );
}
