import { useEffect, type RefObject } from 'react';

const BAND = '[data-page-strips]';
const CONTROL = 'button, a, input, label, [role="tab"], [role="button"]';

function bandOffset(scroller: HTMLElement, band: HTMLElement): number {
  if (getComputedStyle(band).position !== 'sticky') return scroller.scrollTop;
  const heading = scroller.querySelector<HTMLElement>('[data-page-heading]');
  return Math.min(scroller.scrollTop, heading?.offsetHeight ?? 0);
}

export function scrollToPanelStart(root: HTMLElement | null) {
  const band = root?.querySelector<HTMLElement>(BAND);
  const scroller = band?.closest<HTMLElement>('[data-main-column]');
  if (band && scroller) scroller.scrollTop = bandOffset(scroller, band);
}

const documentTop = (scroller: HTMLElement, target: HTMLElement) =>
  target.getBoundingClientRect().top + scroller.scrollTop;

export function useHeldScroll(
  scrollerRef: RefObject<HTMLElement | null>,
  pageRef: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    const scroller = scrollerRef.current;
    const page = pageRef.current;
    if (!scroller || !page || typeof ResizeObserver === 'undefined') return;
    let held = 0;
    let pressed: { control: HTMLElement; top: number; scrollTop: number } | null = null;
    const watched = new WeakSet<Element>();
    const hold = (height: number) => {
      held = height;
      page.style.minHeight = height > scroller.clientHeight ? `${height}px` : '';
    };
    const resized = new ResizeObserver(() => {
      watchBody();
      if (!pressed || pressed.control.closest(BAND)) return;
      const { control, top, scrollTop } = pressed;
      const rise = control.isConnected ? top - documentTop(scroller, control) : 0;
      if (control.isConnected && Math.abs(rise) <= 1) return;
      pressed = null;
      if (rise > 0 && scroller.scrollTop === scrollTop) scroller.scrollTop -= rise;
      hold(0);
    });
    const watchBody = () => {
      for (const part of page.querySelectorAll('[data-page-body] > *')) {
        if (watched.has(part)) continue;
        watched.add(part);
        resized.observe(part);
      }
    };
    const anchor = () => {
      scroller.style.overflowAnchor = '';
    };
    const press = ({ target }: Event) => {
      const control = target instanceof Element ? target.closest<HTMLElement>(CONTROL) : null;
      if (!control || !page.contains(control)) return;
      const band = control.closest<HTMLElement>(BAND);
      scroller.style.overflowAnchor = band ? 'none' : '';
      hold((band ? bandOffset(scroller, band) : scroller.scrollTop) + scroller.clientHeight);
      pressed = {
        control,
        top: documentTop(scroller, control),
        scrollTop: scroller.scrollTop,
      };
      watchBody();
    };
    const follow = () => {
      if (held) hold(Math.min(held, scroller.scrollTop + scroller.clientHeight));
    };
    scroller.addEventListener('pointerdown', press, true);
    scroller.addEventListener('keydown', press, true);
    scroller.addEventListener('scroll', follow, { passive: true });
    scroller.addEventListener('wheel', anchor, { passive: true });
    return () => {
      resized.disconnect();
      scroller.removeEventListener('pointerdown', press, true);
      scroller.removeEventListener('keydown', press, true);
      scroller.removeEventListener('scroll', follow);
      scroller.removeEventListener('wheel', anchor);
    };
  }, [scrollerRef, pageRef]);
}
