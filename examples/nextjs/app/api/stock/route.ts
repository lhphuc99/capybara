/** Stands for another service the server asks: a little slow, and not always well. */
export async function GET(request: Request) {
  const sku = new URL(request.url).searchParams.get('sku') ?? 'tea-01';
  await new Promise((resolve) => setTimeout(resolve, 60));
  if (sku === 'gone') return Response.json({ error: `No product ${sku}` }, { status: 404 });
  return Response.json({ sku, left: sku.length * 7 }, { headers: { 'server-timing': 'db;dur=42;desc="stock"' } });
}
