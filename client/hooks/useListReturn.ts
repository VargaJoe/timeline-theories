import { useEffect, useRef, type MouseEvent } from 'react';

// Only navigation state travels with a browser history entry.
// Content and permissions are always read again as the current user.
export function useListReturn(size: number, loaded: number, loading: boolean) {
  const saved = useRef<{ url: string; top: number; y: number; href?: string } | undefined>(globalThis.window?.history?.state?.listReturn);
  const restored = useRef(false);
  const position = saved.current;
  const top = position && position.url === window.location?.href && Number.isSafeInteger(position.top)
    ? Math.max(size, Math.min(500, position.top)) : size;

  useEffect(() => {
    if (loading || !loaded || !position || restored.current) return;
    restored.current = true;
    if (position.url !== window.location.href || !Number.isFinite(position.y)) return;
    if (position.href) {
      Array.from(document.querySelectorAll<HTMLAnchorElement>('.tt-card a, a.tt-card'))
        .find(link => link.href === position.href)?.focus({ preventScroll: true });
    }
    window.scrollTo(0, position.y);
  }, [loading, loaded, position]);

  function remember(event: MouseEvent<HTMLAnchorElement>) {
    if (loading || !loaded || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const listReturn = { url: window.location.href, href: event.currentTarget.href, y: window.scrollY, top: Math.ceil(loaded / size) * size };
    window.history.replaceState({ ...window.history.state, listReturn }, '');
  }
  return { top, remember };
}
