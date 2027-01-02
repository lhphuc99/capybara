'use server';

import { stockOf } from './stock';

/** What the form on /server calls: its log and its request are the server's, and Capybara shows them with the click's. */
export async function reserve(_previous: string, form: FormData): Promise<string> {
  const sku = String(form.get('sku') ?? 'tea-01');
  console.log('Reserving', { sku });
  const stock = await stockOf(sku);
  if (!stock) {
    console.error('Nothing to reserve', { sku });
    return `${sku} is gone`;
  }
  return `Reserved ${sku}, ${stock.left - 1} left`;
}
