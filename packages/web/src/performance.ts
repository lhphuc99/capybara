import { observePerformance, sampleStacks, type PerformancePlatform } from '@capybara-devtools/core';
import { onCLS, onFCP, onINP, onLCP, onTTFB } from 'web-vitals/attribution';

/** How long an element stays outlined after the UI asks to show it. */
const HIGHLIGHT_MS = 2_000;

/** What the browser measures, for the performance plugin: entries and Web Vitals, samples, and outlining an element. */
export function webPerformance(production: boolean, ignore: RegExp[]): PerformancePlatform {
  return {
    build: production ? 'production' : 'development',
    timeOrigin: () => (typeof performance.timeOrigin === 'number' ? performance.timeOrigin : undefined),
    entryTypes: () => [...(PerformanceObserver.supportedEntryTypes ?? [])],
    // A tab opened or reloaded behind another, or a window fully covered: web-vitals then reports no LCP and no FCP.
    background: () => document.visibilityState === 'hidden' && !(document as Document & { prerendering?: boolean }).prerendering,
    observe: (emit, isConnected, options) =>
      observePerformance(emit, isConnected, {
        threshold: options.threshold,
        resources: options.resources,
        ignore: ignore.map((pattern) => ({ source: pattern.source, flags: pattern.flags })),
        // In a production build the bundle is a few files, none of them dev-server modules.
        devModules: !production,
        vitals: { onCLS, onFCP, onINP, onLCP, onTTFB },
        serialize: options.serialize,
        react: true,
        ...(options.readers && { readers: options.readers }),
      }),
    // A chunk of its own, loaded once the page shows one: pages of React need none of it.
    frameworks: () => import('./frameworks.js'),
    monitor: pageMonitor,
    highlight,
    // 10 ms is the shortest Chrome takes; 3,000 samples is 30 s, and the sampler swaps profilers before that.
    profile: (connected) =>
      sampleStacks(globalThis as unknown as Record<string, unknown>, { interval: 10, buffer: 3_000, active: () => connected() && document.visibilityState === 'visible' }),
  };
}

/** JS heap (Chromium only), DOM size and frame rate while the page is shown, read once a second. */
function pageMonitor(): { read(): Record<string, number>; stop(): void } {
  let frames = 0;
  let since = performance.now();
  let request = 0;
  const tick = () => {
    frames++;
    request = requestAnimationFrame(tick);
  };
  request = requestAnimationFrame(tick);
  return {
    read() {
      const time = performance.now();
      const values: Record<string, number> = { domNodes: document.getElementsByTagName('*').length };
      // Hidden pages get no animation frames, which is not the page being slow.
      if (document.visibilityState === 'visible' && time > since) values.fps = Math.round((frames * 1_000) / (time - since));
      frames = 0;
      since = time;
      const memory = (performance as Performance & { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
      if (memory) {
        values.jsHeap = memory.usedJSHeapSize;
        values.jsHeapTotal = memory.totalJSHeapSize;
      }
      return values;
    },
    stop() {
      cancelAnimationFrame(request);
    },
  };
}

function highlight(selector: string): boolean {
  let element: Element | null;
  try {
    element = document.querySelector(selector);
  } catch {
    return false;
  }
  if (!element) return false;
  const box = element.getBoundingClientRect();
  if (box.bottom < 0 || box.top > innerHeight) element.scrollIntoView({ block: 'center' });
  const placed = element.getBoundingClientRect();
  const outline = document.createElement('div');
  outline.setAttribute('aria-hidden', 'true');
  Object.assign(outline.style, {
    position: 'fixed',
    left: `${placed.left - 4}px`,
    top: `${placed.top - 4}px`,
    width: `${placed.width + 8}px`,
    height: `${placed.height + 8}px`,
    border: '3px solid #e8590c',
    borderRadius: '6px',
    boxShadow: '0 0 0 9999px rgba(232, 89, 12, 0.08)',
    pointerEvents: 'none',
    zIndex: '2147483647',
    transition: 'opacity 300ms',
  });
  document.documentElement.appendChild(outline);
  setTimeout(() => {
    outline.style.opacity = '0';
    setTimeout(() => outline.remove(), 300);
  }, HIGHLIGHT_MS);
  return true;
}
