'use client';

import { memo, useEffect, useState, useSyncExternalStore } from 'react';

// Each button makes one kind of slowness the Performance tab explains. "Fast version" does the same work the cheap
// way, to compare before and after a fix.

function busy(ms: number) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // spin: stands in for work that takes long
  }
}

const products = Array.from({ length: 3_000 }, (_, i) => ({ id: i, name: `Tea ${i}`, price: ((i * 7.3) % 40) + 2 }));

function ProductRow({ name, price, slow }: { name: string; price: number; slow: boolean }) {
  if (slow) busy(0.05);
  return (
    <li>
      {name} · ${price.toFixed(2)}
    </li>
  );
}

const ProductList = memo(function ProductList({ version, fast }: { version: number; fast: boolean }) {
  return (
    <ul data-version={version} style={{ maxHeight: 260, overflow: 'auto', fontSize: 12 }}>
      {(fast ? products.slice(0, 50) : products).map((product) => (
        <ProductRow key={product.id} name={product.name} price={product.price} slow={!fast} />
      ))}
    </ul>
  );
});

// Above the buttons, where it pushes what is on screen down; above the screen, scroll anchoring would hold it still.
const listeners = new Set<() => void>();
let bannerShown = false;
function showBanner(shown: boolean) {
  bannerShown = shown;
  for (const listener of listeners) listener();
}
function useBanner() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => bannerShown,
    () => false,
  );
}

/** The late hero image of ?perf=lcp, at the top where it is the largest thing in view while the page loads. */
export function PerformanceTop({ hero }: { hero: boolean }) {
  // biome-ignore lint/performance/noImgElement: the plain img is the point, as next/image would change how it loads
  return hero ? <img src="/api/slow-image" alt="Tea fields at sunrise" width={960} height={360} style={{ display: 'block', width: '100%', height: 'auto', borderRadius: 8 }} /> : null;
}

export function Performance() {
  const [version, setVersion] = useState(0);
  const [list, setList] = useState(false);
  const [fast, setFast] = useState(false);
  const banner = useBanner();

  useEffect(() => {
    if (!banner) return;
    const timer = setTimeout(() => showBanner(false), 4_000);
    return () => clearTimeout(timer);
  }, [banner]);

  function onSlowSave() {
    busy(fast ? 20 : 300);
    setList(true);
    setVersion((value) => value + 1);
  }

  return (
    <section>
      <h2>Performance</h2>
      {banner && <div style={{ padding: '120px 16px', marginBottom: 16, borderRadius: 8, background: '#ffe9a8' }}>Spring sale: 20% off all teas, today only</div>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <button type="button" id="slow-save" onClick={onSlowSave}>
          Slow click (300 ms)
        </button>
        <button type="button" onClick={() => setList((value) => !value)}>
          {list ? 'Hide' : 'Show'} 3,000 products
        </button>
        {/* Past the 500 ms after a click, so the shift counts toward CLS. */}
        <button type="button" onClick={() => setTimeout(() => showBanner(true), 600)}>
          Insert a banner (layout shift)
        </button>
        <button
          type="button"
          onClick={() =>
            setTimeout(function crunchNumbers() {
              busy(fast ? 10 : 120);
            }, 0)
          }
        >
          Slow timer (120 ms)
        </button>
        <button
          type="button"
          onClick={() => {
            performance.mark('example:checkout-start');
            busy(30);
            performance.measure('example:checkout', { start: 'example:checkout-start', detail: { items: 3 } });
          }}
        >
          Mark and measure
        </button>
        <label>
          <input type="checkbox" checked={fast} onChange={(event) => setFast(event.target.checked)} /> Fast version
        </label>
      </div>
      {list && <ProductList version={version} fast={fast} />}
    </section>
  );
}
