import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import DOMPurify from 'dompurify';
import { LazyImage } from '../components/LazyImage';
import { routeSegment } from '../routeSegment.mjs';
import type { Timeline } from '../services/timelineService';
import type { TimelineEntry } from '../services/timelineEntryService';
import { getCoverImageUrl } from './timelineDetailDisplay';
import { BackToTimelines } from './TimelineNavigation';
import { orderLabels, type TimelineOrder } from './timelineOrder';

export function TimelineMetadata({ timeline, order }: { timeline: Timeline; order?: TimelineOrder }) {
  return (
    <div style={{ marginTop: 24, display: 'flex', flexWrap: 'wrap', gap: '8px 24px', fontSize: 14, color: 'rgba(255,255,255,0.9)' }}>
      <div>
        <strong>Sort Order:</strong> {order ? orderLabels[order] : timeline.sort_order === 'chronological' ? 'Chronological' : 'Release Order'}
      </div>
      {timeline.created_at && (
        <div>
          <strong>Created:</strong> {new Date(timeline.created_at).toLocaleDateString()}
        </div>
      )}
    </div>
  );
}

export function TimelineIntro({ description }: { description?: string }) {
  return (
    <>
      <BackToTimelines />
      {description && <Description text={description} />}
    </>
  );
}

const DESCRIPTION_ROW_LIMIT = 3;

export function Description({ text, compact }: { text: string; compact?: boolean }) {
  const html = useMemo(() => DOMPurify.sanitize(text, { USE_PROFILES: { html: true } }), [text]);
  const content = useRef<HTMLDivElement>(null);
  const [showFullDescription, setShowFullDescription] = useState(false);
  const [isDescriptionLong, setDescriptionLong] = useState(false);
  useLayoutEffect(() => {
    const element = content.current;
    if (!element || showFullDescription) return;
    const measure = () => setDescriptionLong(element.scrollHeight > element.clientHeight);
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : undefined;
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [html, showFullDescription]);

  if (compact) return <div className="tt-description">
    <div className={showFullDescription ? '' : 'tt-excerpt'} dangerouslySetInnerHTML={{ __html: html }} ref={content} />
    {isDescriptionLong && <button className="tt-text" aria-expanded={showFullDescription} onClick={() => setShowFullDescription(v => !v)}>
      {showFullDescription ? 'Show less' : 'Show more'}
    </button>}
  </div>;

  return (
    <div style={{ margin: '0 auto 32px auto', padding: '0' }}>
      <div style={{
        background: 'rgba(255, 255, 255, 0.95)',
        border: '1px solid rgba(0, 0, 0, 0.1)',
        borderRadius: 12,
        padding: 24,
        fontSize: 16,
        lineHeight: 1.6,
        color: '#374151',
        boxShadow: '0 1px 3px rgba(0, 0, 0, 0.1)',
        backdropFilter: 'blur(10px)'
      }}>
        <div style={{
          fontSize: 14,
          fontWeight: 600,
          color: '#6b7280',
          marginBottom: 8,
          textTransform: 'uppercase',
          letterSpacing: '0.5px'
        }}>
          Description
        </div>
        <div
          ref={content}
          className="timeline-description-content"
          style={
            showFullDescription
              ? {}
              : {
                  display: '-webkit-box',
                  WebkitLineClamp: DESCRIPTION_ROW_LIMIT,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }
          }
          dangerouslySetInnerHTML={{ __html: html }}
        />
        {isDescriptionLong && (
          <button
            type="button"
            onClick={() => setShowFullDescription(v => !v)}
            style={{
              marginTop: 12,
              background: '#e5e7eb',
              color: '#374151',
              border: 'none',
              borderRadius: 6,
              padding: '6px 16px',
              cursor: 'pointer',
              fontSize: 14,
              fontWeight: 500
            }}
          >
            {showFullDescription ? 'Show less' : 'Show more'}
          </button>
        )}
      </div>
    </div>
  );
}

export function TimelineEntryGrid({ children }: { children: ReactNode }) {
  return (
    <div className="timeline-list-grid" style={{
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
      gap: 20,
      maxWidth: '1200px',
      margin: '0 auto',
      padding: 0
    }}>
      {children}
    </div>
  );
}

export const TimelineEntryCard = memo(function TimelineEntryCard({ entry, rank, children }: {
  entry: TimelineEntry; rank?: number; children?: ReactNode;
}) {
  const cover = entry.mediaItem && getCoverImageUrl(entry.mediaItem);
  return (
    <div className="entry-card" style={{ position: 'relative', background: 'transparent', border: 'none', boxShadow: 'none', padding: 0, borderRadius: 16, overflow: 'visible', cursor: 'pointer' }}>
      <div style={{ background: '#fff', borderRadius: 16, boxShadow: '0 2px 8px rgba(42,77,143,0.10)', overflow: 'hidden', display: 'flex', flexDirection: 'column', alignItems: 'center', minHeight: 320, border: '1px solid #e9ecef', transition: 'box-shadow 0.2s', position: 'relative' }}>
        {children}
        {/* Position Badge */}
        <div style={{
          position: 'absolute',
          top: 12,
          left: 12,
          background: 'linear-gradient(135deg, #3b82f6, #1e40af)',
          color: '#fff',
          fontSize: 12,
          fontWeight: 600,
          padding: '4px 8px',
          borderRadius: 6,
          minWidth: 24,
          textAlign: 'center',
          zIndex: 1,
          boxShadow: '0 2px 4px rgba(59, 130, 246, 0.3)'
        }}>
          {rank ?? entry.position}
        </div>
        {/* Cover image top, portrait aspect ratio */}
        <div className="entry-card-image" style={{ width: 120, height: 180, position: 'relative', overflow: 'hidden', margin: '24px auto 0 auto', borderRadius: 12, boxShadow: '0 2px 8px rgba(42,77,143,0.10)', background: '#f8f9fa' }}>
          {entry.mediaItem && (entry.mediaItem.image && entry.mediaItem.image.state !== 'legacy' || cover) ? (
            <Link
              to={`/media-library/${routeSegment(entry.mediaItem.Name)}`}
              style={{ display: 'block', width: '100%', height: '100%' }}
              title={entry.mediaItem.DisplayName}
            >
              <LazyImage
                src={cover || ''}
                image={entry.mediaItem.image}
                alt={entry.mediaItem.DisplayName}
                style={{
                  width: '100%',
                  height: '100%',
                  objectFit: 'cover',
                  borderRadius: 12,
                  transition: 'transform 0.3s ease'
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.transform = 'scale(1.05)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.transform = 'scale(1)';
                }}
              />
            </Link>
          ) : (
            <div style={{
              width: '100%',
              height: '100%',
              background: 'linear-gradient(135deg, #f3f4f6, #e5e7eb)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#9ca3af',
              borderRadius: 12
            }}>
              <svg width="48" height="48" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
              </svg>
            </div>
          )}
        </div>
        {/* Content below image */}
        <div className="entry-card-info" style={{ padding: '16px 12px 12px 12px', width: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'center', flex: 1 }}>
          <h3 style={{
            marginBottom: 6,
            color: '#2a4d8f',
            fontSize: 16,
            fontWeight: 700,
            textAlign: 'center',
            marginTop: 0,
            wordBreak: 'break-word',
            lineHeight: 1.2
          }}>
            {entry.mediaItem ? (
              <Link
                to={`/media-library/${routeSegment(entry.mediaItem.Name)}`}
                style={{ color: '#2a4d8f', textDecoration: 'none' }}
                title={entry.mediaItem.DisplayName}
              >
                {entry.mediaItem.DisplayName}
              </Link>
            ) : entry.displayName || 'Unknown Media'}
          </h3>
          {entry.notes && (
            <div style={{ fontSize: 14, color: '#444', marginBottom: 8, textAlign: 'center', maxWidth: '100%', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', lineHeight: 1.45 }}>
              {entry.notes}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
