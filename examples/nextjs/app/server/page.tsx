import Link from 'next/link';
import { Suspense } from 'react';
import { ReserveForm } from './reserve-form';
import { stockOf } from './stock';

export const metadata = { title: 'Rendered on the server' };

async function Stock({ sku, cache }: { sku: string; cache?: RequestCache }) {
  const stock = await stockOf(sku, cache);
  // After an await, and inside a boundary that streams in later: still this request's.
  console.log('Stock read', { sku, left: stock?.left });
  return (
    <li>
      {sku}: {stock ? `${stock.left} left` : 'gone'}
    </li>
  );
}

export default function ServerPage() {
  console.log('Rendering /server');
  return (
    <main>
      <h1>Rendered on the server</h1>
      <p>
        Its logs, its requests and what answers them are the server's. Open a request of this page in Capybara's Network tab and press Server.
      </p>
      <ul>
        <Stock sku="tea-01" />
        <Stock sku="mug-02" cache="force-cache" />
        <Suspense fallback={<li>gone: looking…</li>}>
          <Stock sku="gone" />
        </Suspense>
      </ul>
      <ReserveForm />
      <p>
        <a href="/api/broken">A route handler that throws</a> · <Link href="/">Back to the client examples</Link>
      </p>
    </main>
  );
}
