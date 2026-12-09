import { afterEach, describe, expect, it, vi } from 'vitest';
import { appPlugin, RELOAD_DELAY_MS } from '../src/plugins/app.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('app plugin', () => {
  it('answers before it reloads, so the answer can leave first', () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    expect(appPlugin(reload).commands!.reload!(undefined)).toEqual({ reloading: true });
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(RELOAD_DELAY_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('leaves the app running when the platform cannot reload it', () => {
    vi.useFakeTimers();
    appPlugin(() => {
      throw new Error('no reload here');
    }).commands!.reload!(undefined);
    expect(() => vi.advanceTimersByTime(RELOAD_DELAY_MS)).not.toThrow();
  });
});
