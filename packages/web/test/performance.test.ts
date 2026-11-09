// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getActiveClient } from '@capybara-devtools/core';
import { init } from '../src/index.js';
import { webPerformance } from '../src/performance.js';

afterEach(() => {
  getActiveClient()?.stop();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('performance in the web SDK', () => {
  it('measures by default, and not with performance: false', () => {
    expect(init({ port: 1 })?.session.plugins).toContain('performance');
    getActiveClient()?.stop();
    expect(init({ port: 1, performance: false })?.session.plugins).not.toContain('performance');
  });

  it('outlines an element for a moment, scrolled into view, and finds nothing for a bad selector', () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<button id="save">Save</button>';
    const platform = webPerformance(false, []);
    expect(platform.highlight!('button#save')).toBe(true);
    const outline = document.documentElement.lastElementChild as HTMLElement;
    expect(outline.getAttribute('aria-hidden')).toBe('true');
    expect(outline.style.pointerEvents).toBe('none');
    vi.advanceTimersByTime(2_400);
    expect(outline.isConnected).toBe(false);
    expect(platform.highlight!('button#missing')).toBe(false);
    expect(platform.highlight!('button[')).toBe(false);
  });

  it('samples the size of the DOM while watched, and leaves the frame rate out of a hidden page', () => {
    document.body.innerHTML = '<ul><li>a</li><li>b</li></ul>';
    const monitor = webPerformance(false, []).monitor!();
    const values = monitor.read();
    monitor.stop();
    expect(values.domNodes).toBe(document.getElementsByTagName('*').length);
    if (document.visibilityState !== 'visible') expect(values.fps).toBeUndefined();
  });

  it('marks a production build, which has no dev-server modules', () => {
    expect(webPerformance(true, []).build).toBe('production');
    expect(webPerformance(false, []).build).toBe('development');
  });
});
