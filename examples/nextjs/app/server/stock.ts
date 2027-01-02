import { headers } from 'next/headers';

export async function stockOf(sku: string, cache: RequestCache = 'no-store'): Promise<{ sku: string; left: number } | undefined> {
  const host = (await headers()).get('host');
  const response = await fetch(`http://${host}/api/stock?sku=${sku}`, { cache });
  return response.ok ? response.json() : undefined;
}
