import { useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { orderLabels, orderParams, readerLink, timelineListSearch, type TimelineOrder } from './timelineOrder';

export function BackToTimelines() {
  const { state } = useLocation();
  return (
    <Link
      to={{ pathname: '/timelines', search: timelineListSearch(state) }}
      style={{ color: '#234d85', textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 8, minHeight: 44 }}
    >
      <span aria-hidden="true">←</span> Back to Timelines
    </Link>
  );
}

export function TimelineOrderControls({ order, publisherSeries, shareUrl }: {
  order: TimelineOrder; publisherSeries: boolean; shareUrl?: string;
}) {
  const [params, setParams] = useSearchParams();
  const url = shareUrl ?? readerLink(window.location.href, order);
  const { state } = useLocation();
  const style = { borderRadius: 8, minHeight: 44, padding: '8px 14px', font: 'inherit', cursor: 'pointer' };
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, margin: '8px 0 24px', alignItems: 'center' }}>
      <label style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', color: '#234d85', fontWeight: 600 }}>
        View by
        <select value={order} style={{ ...style, border: '1px solid #90a5bc', color: 'inherit', background: '#fff' }}
          onChange={event => setParams(orderParams(params, event.target.value as TimelineOrder), { replace: true, state })}>
          {publisherSeries && <option value="publisher">{orderLabels.publisher}</option>}
          <option value="manual">{orderLabels.manual}</option>
          <option value="story">{orderLabels.story}</option>
          <option value="release">{orderLabels.release}</option>
        </select>
      </label>
      <CopyReaderLink key={url} url={url} />
    </div>
  );
}

function CopyReaderLink({ url }: { url: string }) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'manual'>('idle');
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setStatus('copied');
    } catch {
      setStatus('manual');
    }
  }
  return (
    <>
      <button type="button" onClick={copy} style={{ padding: '8px 16px', minHeight: 44, font: 'inherit', fontWeight: 600,
        borderRadius: 8, border: 0, background: '#2a4d8f', color: '#fff', cursor: 'pointer' }}>
        Copy view link
      </button>
      <span role="status">{status === 'copied' ? 'Link copied' : status === 'manual' ? 'Copy the link below.' : ''}</span>
      {status === 'manual' && (
        <input aria-label="View link" readOnly value={url} onFocus={event => event.currentTarget.select()}
          style={{ width: '100%', minWidth: 0, padding: 8, boxSizing: 'border-box' }} />
      )}
    </>
  );
}
