import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { captureOperationContext, subscribePermissions } from '../services/displayRepository';
import { useSharedAuth } from '../context/useSharedAuth';
import { fetchImageBlob, imageRequestQueue } from '../utils/imageLoading';
import { selectImageUrl, type ImageDescriptor } from '../utils/imageVariants';

// Multiple visible entries can reference the same media. Share a download only
// while a matching caller still has a mounted slot; release bytes on unmount.
type ImageRead = { controller: AbortController; users: number; bytes: Promise<Blob>; check: () => void };
const reads = new Map<string, ImageRead>();
function acquireImage(key: string, url: string, accessToken: string | undefined, check: () => void) {
  let read = reads.get(key);
  try { read?.check(); } catch { read = undefined; }
  if (!read) {
    const controller = new AbortController();
    const { signal } = controller;
    const bytes = imageRequestQueue.run(() => fetchImageBlob(url, { signal, accessToken, assertContext: check }), signal);
    read = { controller, users: 0, bytes, check };
    reads.set(key, read);
    void bytes.catch(() => { if (reads.get(key) === read) reads.delete(key); });
  }
  const current = read;
  current.users++;
  return {
    bytes: current.bytes,
    release() {
      if (--current.users === 0) {
        current.controller.abort();
        if (reads.get(key) === current) reads.delete(key);
      }
    },
  };
}

export interface LazyImageProps extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src' | 'loading' | 'srcSet' | 'sizes'> {
  src?: string;
  image?: ImageDescriptor;
  placeholder?: string;
  renderImage?: (source: string) => React.ReactNode;
  /** Reserve raster resolution for the largest visual state before interaction. */
  resolutionScale?: number;
}

export const LazyImage: React.FC<LazyImageProps> = ({ src = '', image: descriptor, alt, placeholder, renderImage, resolutionScale = 1, className, style, onLoad, onError, ...restProps }) => {
  const { accessToken, user, isLoading } = useSharedAuth();
  const element = useRef<HTMLDivElement>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => subscribePermissions(() => setRevision(value => value + 1)), []);
  const requestKey = JSON.stringify([src, descriptor, accessToken, user?.Id, user?.sub, isLoading, revision]);
  const [slot, setSlot] = useState<{ key: string; width: number; dpr: number; visible: boolean }>();
  const [image, setImage] = useState<{ key: string; source?: string; loaded: boolean; error: boolean; retryHost?: Element | null; retry?: () => void }>();
  const [attempt, setAttempt] = useState(0);
  const retryImage = useRef<(() => void) | undefined>(undefined);
  const currentSource = useRef<string | undefined>(undefined);
  const current = image?.key === requestKey ? image : undefined;
  const blocked = !!descriptor && !['active', 'legacy'].includes(descriptor.state);

  useEffect(() => {
    const target = element.current;
    if (!target || isLoading || blocked) return;
    let visible = false, disposed = false;
    const measure = () => {
      if (disposed) return;
      if (!visible) { setSlot(previous => previous?.key === requestKey && previous.visible ? { ...previous, visible: false } : previous); return; }
      const width = target.getBoundingClientRect().width;
      const dpr = window.devicePixelRatio || 1;
      if (width > 0) setSlot(previous => previous?.key === requestKey && previous.width === width && previous.dpr === dpr && previous.visible ? previous : { key: requestKey, width, dpr, visible: true });
    };
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : undefined;
    resize?.observe(target);
    let observer: IntersectionObserver | undefined;
    const checkViewport = () => {
      if (disposed) return;
      const rect = target.getBoundingClientRect();
      visible = rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
      measure();
    };
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(entries => {
        visible = entries.some(entry => entry.isIntersecting);
        measure();
      }, { rootMargin: '0px', threshold: 0 });
      observer.observe(target);
      window.addEventListener('resize', measure);
    } else {
      checkViewport();
      window.addEventListener('scroll', checkViewport, true);
      window.addEventListener('resize', checkViewport);
    }
    return () => {
      disposed = true;
      observer?.disconnect(); resize?.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', checkViewport, true);
      window.removeEventListener('resize', checkViewport);
    };
  }, [requestKey, isLoading, blocked]);

  const scale = Number.isFinite(resolutionScale) ? Math.max(1, Math.min(resolutionScale, 2)) : 1;
  const selectedUrl = slot?.key === requestKey ? selectImageUrl(descriptor, src, slot.width * scale, slot.dpr) : undefined;
  const selectedWidth = descriptor?.state === 'active' ? descriptor.variants?.find(variant => variant.url === selectedUrl)?.width ?? 0 : Infinity;
  // One initial fetch. Growing slots may upgrade an insufficient raster; shrinking never refetches.
  const [selection, setSelection] = useState<{ key: string; url: string; width: number }>();
  useEffect(() => {
    if (selectedUrl) setSelection(previous => previous?.key === requestKey && (previous.url === selectedUrl || previous.width >= selectedWidth)
      ? previous : { key: requestKey, url: selectedUrl, width: selectedWidth });
  }, [selectedUrl, selectedWidth, requestKey]);

  useEffect(() => {
    if (!selection || selection.key !== requestKey || isLoading || blocked) return;
    const checkContext = captureOperationContext();
    let disposed = false;
    const read = acquireImage(JSON.stringify([requestKey, selection.url, attempt]), selection.url, accessToken || undefined, checkContext);
    let objectUrl: string | undefined;
    const release = () => {
      disposed = true;
      read.release();
      if (retryImage.current === retry) retryImage.current = undefined;
      if (objectUrl) {
        if (currentSource.current === objectUrl) currentSource.current = undefined;
        URL.revokeObjectURL(objectUrl); objectUrl = undefined;
      }
    };
    const active = () => {
      if (disposed) return false;
      try { checkContext(); return true; } catch { return false; }
    };
    // Linked cards provide a sibling location for the retry control.
    const retryHost = element.current?.closest?.('[data-image-retries]');
    const retry = () => {
      if (retryImage.current !== retry || !active()) return;
      retryImage.current = undefined;
      setImage(undefined); setAttempt(value => value + 1);
    };
    void read.bytes.then(blob => {
      if (!active()) return;
      objectUrl = URL.createObjectURL(blob);
      currentSource.current = objectUrl;
      setImage({ key: requestKey, source: objectUrl, loaded: false, error: false, retry, retryHost });
    }).catch(() => {
      if (active()) { retryImage.current = retry; setImage({ key: requestKey, loaded: false, error: true, retry, retryHost }); }
    });
    return release;
  }, [selection, requestKey, isLoading, blocked, accessToken, attempt]);

  const isLoaded = current?.loaded === true;
  const imageStyle: React.CSSProperties = { display: 'block', width: '100%', height: '100%', objectFit: style?.objectFit ?? 'cover', transition: 'opacity 0.3s ease-in-out', opacity: isLoaded ? 1 : 0 };
  const wrapperStyle: React.CSSProperties = { width: '100%', height: '100%', overflow: 'hidden', ...style,
    ...(renderImage ? { display: 'grid', placeItems: 'center' } : {}), position: style?.position ?? 'relative' };
  const placeholderStyle: React.CSSProperties = { position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#999', fontSize: 14, background: style?.background ?? style?.backgroundColor ?? '#f0f0f0' };
  return <div ref={element} style={wrapperStyle} data-image-state={blocked ? descriptor?.state : current?.error ? 'error' : isLoaded ? 'loaded' : 'pending'}>
    {!isLoaded && <div style={placeholderStyle} role="img" aria-label={alt}>{placeholder || '📷'}</div>}
    {current?.source && <img key={current.source} {...restProps} src={current.source} alt={renderImage ? '' : alt} aria-hidden={renderImage ? true : undefined} className={className}
      style={renderImage ? { ...imageStyle, position: 'absolute', opacity: 0, pointerEvents: 'none' } : imageStyle}
      onLoad={event => {
        if (currentSource.current !== current.source) return;
        if (retryImage.current === current.retry) retryImage.current = undefined;
        setImage(previous => previous?.key === requestKey && previous.source === current.source ? { ...previous, loaded: true, error: false } : previous);
        onLoad?.(event);
      }}
      onError={event => {
        if (currentSource.current !== current.source) return;
        retryImage.current = current.retry;
        setImage(previous => previous?.key === requestKey && previous.source === current.source ? { ...previous, error: true, loaded: false } : previous);
        onError?.(event);
      }} />}
    {current?.error && current.retry && !blocked && !isLoading && (current.retryHost
      ? createPortal(<button type="button" aria-label={'Retry image for ' + alt} onClick={current.retry}>Retry image</button>, current.retryHost)
      : <button type="button"
      style={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)', zIndex: 1, padding: '6px 10px', border: '1px solid #999', borderRadius: 4, background: '#fff', color: '#333', cursor: 'pointer' }}
      onClick={event => { event.preventDefault(); event.stopPropagation(); current.retry?.(); }}>Retry image</button>)}
    {isLoaded && current?.source && renderImage?.(current.source)}
  </div>;
};

export default LazyImage;
