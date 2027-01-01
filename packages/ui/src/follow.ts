import type { Virtualizer, VirtualItem } from '@tanstack/react-virtual';
import { useCallback, useLayoutEffect, useRef, useState, type RefObject, type WheelEvent } from 'react';
import { keepPlace, keptPlace, useKept } from './keep';

interface Follow {
  follow: boolean;
  setFollow: (follow: boolean) => void;
  onScroll: () => void;
  onWheel: (event: WheelEvent) => void;
}

/**
 * Keeps a scrolling list on its newest rows until the user scrolls up. It pins again only when the
 * content height changes: a virtualizer also re-renders while the user scrolls, and pinning on those
 * renders pulled trackpad scrolls, a few pixels per event, back to the bottom.
 */
export function useFollow(ref: RefObject<HTMLElement | null>, contentHeight: number, slack: number): Follow {
  const [follow, setFollow] = useState(true);
  return useFollowing(ref, contentHeight, slack, follow, setFollow);
}

/** `useFollow` for the list of a tab: left scrolled up, it still is when the user comes back. */
export function useKeptFollow(name: string, ref: RefObject<HTMLElement | null>, contentHeight: number, slack: number): Follow {
  const [follow, setFollow] = useKept(`${name}:follow`, true);
  return useFollowing(ref, contentHeight, slack, follow, setFollow);
}

function useFollowing(ref: RefObject<HTMLElement | null>, contentHeight: number, slack: number, follow: boolean, setFollow: (follow: boolean) => void): Follow {
  useLayoutEffect(() => {
    const element = ref.current;
    if (follow && element) element.scrollTop = element.scrollHeight;
  }, [ref, follow, contentHeight]);

  const onScroll = () => {
    const element = ref.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (follow && distance >= slack) setFollow(false);
    else if (!follow && distance < 1) setFollow(true);
  };

  // Rows that keep arriving would otherwise pin a slow scroll that has not yet left `slack`.
  const onWheel = (event: WheelEvent) => {
    if (follow && event.deltaY < 0 && (ref.current?.scrollTop ?? 0) > 0) setFollow(false);
  };

  return { follow, setFollow, onScroll, onWheel };
}

interface Place {
  /** The row at the top of the list, and how far into it: rows before it may have gone meanwhile. */
  key: VirtualItem['key'];
  into: number;
}

/** The heights of the rows a list had measured when it was left, for `initialMeasurementsCache`. */
export const keptSizes = (name: string): VirtualItem[] => keptPlace<VirtualItem[]>(`${name}:sizes`) ?? [];

/**
 * Puts a virtualized list back where it was left once it is mounted again, unless it follows its newest rows. Returns
 * what notes the place, to call as the list scrolls.
 */
export function useKeptScroll(name: string, ref: RefObject<HTMLElement | null>, virtualizer: Virtualizer<HTMLDivElement, Element>, following = false): () => void {
  const latest = useRef({ virtualizer, following });
  useLayoutEffect(() => {
    latest.current = { virtualizer, following };
  });
  useLayoutEffect(() => {
    const place = keptPlace<Place>(`${name}:place`);
    const element = ref.current;
    if (place && element && !latest.current.following) {
      const { options, measurementsCache } = latest.current.virtualizer;
      for (let index = 0; index < options.count; index++) {
        if (options.getItemKey(index) !== place.key) continue;
        element.scrollTop = (measurementsCache[index]?.start ?? 0) + place.into;
        break;
      }
    }
    return () => keepPlace(`${name}:sizes`, latest.current.virtualizer.takeSnapshot());
  }, [name, ref]);
  return useCallback(() => {
    const top = ref.current?.scrollTop;
    const first = top === undefined ? undefined : latest.current.virtualizer.getVirtualItemForOffset(top);
    if (first) keepPlace(`${name}:place`, { key: first.key, into: top! - first.start } satisfies Place);
  }, [name, ref]);
}
