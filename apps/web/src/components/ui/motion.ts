import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

const CLOSING_MS = 220;

/**
 * Lets a dialog, drawer or menu close smoothly without its parent having to keep it mounted. When the element
 * leaves the page, a copy that cannot be used or read takes its place for a moment and fades out.
 */
export function useClosingCopy(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    return () => {
      if (prefersReducedMotion() || document.visibilityState === 'hidden') return;
      const copy = node.cloneNode(true) as HTMLElement;
      const originals = [node, ...node.querySelectorAll<HTMLElement>('*')];
      const scrolled = originals.flatMap((el, i) => (el.scrollTop > 0 ? [[i, el.scrollTop] as const] : []));
      const copies = [copy, ...copy.querySelectorAll<HTMLElement>('*')];
      for (const el of copies) {
        for (const name of ['id', 'data-testid', 'role', 'aria-modal', 'name']) el.removeAttribute(name);
      }
      copy.setAttribute('aria-hidden', 'true');
      copy.inert = true;
      copy.classList.add('closing-copy');
      queueMicrotask(() => {
        // Still here: React only checked the effect, nothing closed.
        if (node.isConnected) return;
        document.body.appendChild(copy);
        for (const [i, top] of scrolled) copies[i].scrollTop = top;
        window.setTimeout(() => copy.remove(), CLOSING_MS);
      });
    };
  }, [ref]);
}

export interface SliderBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Where a mark was last drawn, so it can slide on from there after a page change mounted a new one. */
const lastBox = new Map<string, { box: SliderBox; at: number }>();
const CARRY_OVER_MS = 2000;

/**
 * Position of the selected item inside its list, for a mark that slides from one item to the next.
 * The item is found with `selector`. `memoryKey` keeps the slide going when the list itself is mounted again.
 */
export function useSlider<T extends HTMLElement>(selector: string, dependency: unknown, memoryKey?: string) {
  const ref = useRef<T>(null);
  const [box, setBox] = useState<SliderBox | null>(() => {
    const last = memoryKey ? lastBox.get(memoryKey) : undefined;
    return last && Date.now() - last.at < CARRY_OVER_MS ? last.box : null;
  });

  useLayoutEffect(() => {
    const list = ref.current;
    if (!list) return;
    let frame = 0;
    const measure = () => {
      const item = list.querySelector<HTMLElement>(selector);
      if (!item || item.offsetParent === null) {
        if (!item) setBox(null);
        return;
      }
      const next = { left: item.offsetLeft, top: item.offsetTop, width: item.offsetWidth, height: item.offsetHeight };
      setBox((now) =>
        now && now.left === next.left && now.top === next.top && now.width === next.width && now.height === next.height
          ? now
          : next,
      );
      if (memoryKey) lastBox.set(memoryKey, { box: next, at: Date.now() });
    };
    const last = memoryKey ? lastBox.get(memoryKey) : undefined;
    if (last && Date.now() - last.at < CARRY_OVER_MS) frame = requestAnimationFrame(measure);
    else measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(list);
    return () => {
      if (memoryKey) {
        const seen = lastBox.get(memoryKey);
        if (seen) seen.at = Date.now();
      }
      cancelAnimationFrame(frame);
      watcher.disconnect();
    };
  }, [selector, dependency, memoryKey]);

  return { ref, box };
}

/** Tracks whether a horizontally scrollable strip overflows on the left or right, for soft edge fade cues. */
export function useScrollFade<T extends HTMLElement>(ref: RefObject<T | null>, dependency?: unknown) {
  const [more, setMore] = useState({ left: false, right: false });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const left = el.scrollLeft > 4;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
      setMore((m) => (m.left === left && m.right === right ? m : { left, right }));
    };
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(el);
    el.addEventListener('scroll', measure, { passive: true });
    return () => {
      watcher.disconnect();
      el.removeEventListener('scroll', measure);
    };
  }, [ref, dependency]);
  if (!more.left && !more.right) return undefined;
  return {
    maskImage: `linear-gradient(90deg, ${more.left ? 'transparent, black 24px' : 'black 0'}, ${more.right ? 'black calc(100% - 24px), transparent' : 'black 100%'})`,
  };
}
