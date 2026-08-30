// Copyright 2026 Tocharian OÜ
// SPDX-License-Identifier: Elastic-2.0

import { useLayoutEffect, useRef } from 'react';

const MIN_HEIGHT = 480;

/** the element that scrolls around `el`, or null when that is the page itself */
export function scroller(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    if (/^(auto|scroll)$/.test(getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

/** `top`: where the element starts on the screen; `scrolled`: how far its surroundings are scrolled */
export function fitHeight(top: number, scrolled: number, bottom: number): number {
  return Math.max(MIN_HEIGHT, Math.floor(bottom - (top + scrolled)));
}

/**
 * The height from the top of `el` to the bottom of the visible area. Measured, because Kibana's
 * layout differs per version: up to 9.2 the page scrolls under fixed headers, from 9.3 on an inner
 * element scrolls and the CSS variable for the header height is 0.
 */
export function availableHeight(el: HTMLElement): number {
  const s = scroller(el);
  const { top } = el.getBoundingClientRect();
  if (!s) return fitHeight(top, window.scrollY, window.innerHeight);
  return fitHeight(top, s.scrollTop, s.getBoundingClientRect().top + s.clientHeight);
}

/** keeps the element as high as the visible area allows; the style sheet has the first value */
export function useAvailableHeight<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      const height = `${availableHeight(el)}px`;
      if (el.style.height !== height) el.style.height = height;
    };
    fit();
    window.addEventListener('resize', fit);
    // a banner or a header that appears later moves the app without a window resize
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(fit);
    const around = scroller(el);
    if (around) observer?.observe(around);
    observer?.observe(document.body);
    return () => {
      window.removeEventListener('resize', fit);
      observer?.disconnect();
    };
  }, []);
  return ref;
}
