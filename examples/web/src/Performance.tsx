import { memo, useEffect, useState, useSyncExternalStore } from 'react';

// Each button makes one kind of slowness the Performance tab explains. "Fast version" does the same work the
// cheap way, to compare before and after a fix.

/** Blocks the main thread, standing in for work that takes long. */
function busy(ms: number) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // spin
  }
}

const products = Array.from({ length: 3_000 }, (_, i) => ({ id: i, name: `Tea ${i}`, price: ((i * 7.3) % 40) + 2 }));

function ProductRow({ name, price, slow }: { name: string; price: number; slow: boolean }) {
  // A formatting step that costs a little on every row.
  if (slow) busy(0.05);
  return (
    <li>
      {name} · ${price.toFixed(2)}
    </li>
  );
}

const ProductList = memo(function ProductList({ version, fast }: { version: number; fast: boolean }) {
  const shown = fast ? products.slice(0, 50) : products;
  return (
    <ul className="perf-list" data-version={version}>
      {shown.map((product) => (
        <ProductRow key={product.id} name={product.name} price={product.price} slow={!fast} />
      ))}
    </ul>
  );
});

/** On a page opened with `?perf=lcp`, a large image the mock API sends late is the largest paint. */
const showHero = new URLSearchParams(location.search).get('perf') === 'lcp';

// The banner shows above the buttons, where it pushes what is on screen down. Above the screen it would not: browsers
// keep what is in view in place (scroll anchoring).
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
  );
}

/** The late hero image, at the top of the page where it is the largest thing in view while the page loads. */
export function PerformanceTop() {
  return showHero ? <img className="perf-hero" src="/api/slow-image" alt="Tea fields at sunrise" width={960} height={360} /> : null;
}

export function Performance() {
  const [version, setVersion] = useState(0);
  const [list, setList] = useState(false);
  const [fast, setFast] = useState(false);
  const [note, setNote] = useState('');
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
    setNote(fast ? 'Saved the fast way.' : 'Saved: 300 ms in the handler, then 3,000 rows.');
  }

  function insertBanner() {
    // Past the 500 ms after a click, so the shift counts toward CLS.
    setTimeout(() => showBanner(true), 600);
    setNote('A banner will push the page down.');
  }

  function slowTimer() {
    setTimeout(function crunchNumbers() {
      busy(fast ? 10 : 120);
    }, 0);
    setNote('A timer ran 120 ms of work.');
  }

  function markAndMeasure() {
    performance.mark('example:checkout-start');
    busy(30);
    performance.measure('example:checkout', { start: 'example:checkout-start', detail: { items: 3 } });
    setNote('Marked and measured example:checkout.');
  }

  return (
    <section className="perf">
      <h2>Performance</h2>
      {banner && <div className="perf-banner">Spring sale: 20% off all teas, today only</div>}
      <div className="grid">
        <button type="button" id="slow-save" onClick={onSlowSave}>
          Slow click (300 ms)
        </button>
        <button type="button" onClick={() => setList((value) => !value)}>
          {list ? 'Hide' : 'Show'} 3,000 products
        </button>
        <button type="button" onClick={insertBanner}>
          Insert a banner (layout shift)
        </button>
        <button type="button" onClick={slowTimer}>
          Slow timer (120 ms)
        </button>
        <button type="button" onClick={markAndMeasure}>
          Mark and measure
        </button>
        <label className="perf-toggle">
          <input type="checkbox" checked={fast} onChange={(event) => setFast(event.target.checked)} /> Fast version
        </label>
      </div>
      {!showHero && (
        <p className="perf-hint">
          Open <a href="?perf=lcp">this page with ?perf=lcp</a> for a slow Largest Contentful Paint.
        </p>
      )}
      {note && <p className="perf-note">{note}</p>}
      {list && <ProductList version={version} fast={fast} />}
    </section>
  );
}
