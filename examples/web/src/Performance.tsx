import { memo, useEffect, useState, useSyncExternalStore } from 'react';

// Each button makes one kind of slowness the Performance tab explains, and typing in the filter renders the list
// again on every key. "Fast version" does the same work the cheap way, to compare before and after a fix.

/** Blocks the main thread, standing in for work that takes long. */
function busy(ms: number) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // spin
  }
}

/**
 * Formats a price the slow way, about 0.1 ms each. It repeats the work instead of watching the clock: browsers round
 * performance.now() (Safari and Firefox to a millisecond), and a row waiting for the clock to move takes that long.
 */
function slowFormat(price: number): string {
  let text = price.toFixed(2);
  for (let round = 0; round < 2_000; round++) text = Number(text).toFixed(2);
  return text;
}

const products = Array.from({ length: 3_000 }, (_, i) => ({ id: i, name: `Tea ${i}`, price: ((i * 7.3) % 40) + 2 }));

function ProductRow({ name, price, slow }: { name: string; price: number; slow: boolean }) {
  // A formatting step that costs a little on every row.
  return (
    <li>
      {name} · ${slow ? slowFormat(price) : price.toFixed(2)}
    </li>
  );
}

const ProductList = memo(function ProductList({ version, fast, filter }: { version: number; fast: boolean; filter: string }) {
  const all = fast ? products.slice(0, 50) : products;
  const shown = filter ? all.filter((product) => product.name.toLowerCase().includes(filter.toLowerCase())) : all;
  return (
    <ul className="perf-list" data-version={version}>
      {shown.map((product) => (
        <ProductRow key={product.id} name={product.name} price={product.price} slow={!fast} />
      ))}
    </ul>
  );
});

/** Rows taken off the page that a list forgets to let go: a heap snapshot before and after shows them, and what holds them. */
class LeakedRow {
  constructor(
    readonly element: HTMLElement,
    readonly label: string,
  ) {}
}
const leaked: LeakedRow[] = [];

/**
 * What the page is opened with, e.g. `?perf=lcp,lazy`: `lcp` a large image the mock API sends late, the largest paint;
 * the others each make one thing the Performance tab says to fix.
 */
const toggles = new Set((new URLSearchParams(location.search).get('perf') ?? '').split(',').filter(Boolean));
const showHero = toggles.has('lcp') || toggles.has('lazy') || toggles.has('late') || toggles.has('background');
// A page without a viewport tag, which a phone lays out as for a desktop.
if (toggles.has('noviewport')) document.querySelector('meta[name="viewport"]')?.remove();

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
  // `late` and `background`: the page learns which picture to show from its API, and the browser cannot ask for it
  // before then.
  const [found, setFound] = useState(!toggles.has('late') && !toggles.has('background'));
  useEffect(() => {
    if (found) return;
    const timer = setTimeout(() => setFound(true), 600);
    return () => clearTimeout(timer);
  }, [found]);
  return (
    <>
      {toggles.has('animate') && <GrowingBanner />}
      {toggles.has('unsized') && <LatePromotion />}
      {showHero && found ? (
        toggles.has('background') ? (
          <div className="perf-hero perf-hero-bg" role="img" aria-label="Tea fields at sunrise" />
        ) : (
          <img className="perf-hero" src="/api/slow-image" alt="Tea fields at sunrise" width={960} height={360} loading={toggles.has('lazy') ? 'lazy' : undefined} />
        )
      ) : null}
    </>
  );
}

/** `?perf=unsized`: a picture given no size, added a second after load: it takes its room once it has loaded. */
function LatePromotion() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), 1_000);
    return () => clearTimeout(timer);
  }, []);
  return shown ? <img className="perf-late" src="/api/photo?w=800&h=160&delay=300" alt="Spring promotion" /> : null;
}

/** `?perf=animate`: a banner that opens by animating its height, which lays the page out again every frame. */
function GrowingBanner() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setOpen(true), 1_200);
    return () => clearTimeout(timer);
  }, []);
  return <div className={`perf-grow${open ? ' open' : ''}`}>Free shipping on orders over $30</div>;
}

export function Performance() {
  const [version, setVersion] = useState(0);
  // `?perf=dom`: the 3,000 products from the start, a page of many elements.
  const [list, setList] = useState(toggles.has('dom'));
  const [fast, setFast] = useState(false);
  const [filter, setFilter] = useState('');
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

  function leakRows() {
    for (let i = 0; i < 1_000; i++) leaked.push(new LeakedRow(document.createElement('li'), `Row ${i}`));
    setNote(`${leaked.length.toLocaleString('en-US')} rows are kept that no page shows.`);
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
        <button type="button" onClick={leakRows}>
          Leak 1,000 rows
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
      <p className="perf-hint">
        More to fix, one each, together with commas: <a href="?perf=lazy">lazy</a>, <a href="?perf=late">late</a>, <a href="?perf=background">background</a>,{' '}
        <a href="?perf=oversized">oversized</a>, <a href="?perf=unsized">unsized</a>, <a href="?perf=animate">animate</a>,{' '}
        <a href="?perf=lcp,offscreen">offscreen</a>, <a href="?perf=dom">dom</a>, <a href="?perf=noviewport">noviewport</a> (on a phone),{' '}
        <a href="?perf=nostore">nostore</a> (then go elsewhere and back).
      </p>
      {toggles.has('oversized') && (
        <div className="perf-photos">
          <img src="/api/photo?w=800&h=600" alt="Tea leaves" width={200} height={150} />
          <img src="/api/photo?w=800&h=601" alt="A teapot" width={200} height={150} />
        </div>
      )}
      {toggles.has('offscreen') && (
        <div className="perf-below">
          <img src="/api/photo?w=400&h=300" alt="Far below: tea leaves" width={400} height={300} />
          <img src="/api/photo?w=400&h=301" alt="Far below: a teapot" width={400} height={300} />
        </div>
      )}
      {note && <p className="perf-note">{note}</p>}
      {list && (
        <label className="perf-filter">
          Filter products
          <input type="search" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Each key renders the list again" />
        </label>
      )}
      {list && <ProductList version={version} fast={fast} filter={filter} />}
    </section>
  );
}
