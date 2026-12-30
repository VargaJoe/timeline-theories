import { useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { orderLabels, orderParams, readerLink, timelineListSearch, type TimelineOrder } from './timelineOrder';

export function BackToTimelines() {
  const { state, search } = useLocation();
  const navigate = useNavigate();
  return (
    <Link
      to={{ pathname: '/timelines', search: timelineListSearch(state) }}
      className="tt-back"
      onClick={event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (!state?.filter || state.fromCombined || new URLSearchParams(search).has('with') || !(window.history.state?.idx > 0)) return;
        event.preventDefault();
        navigate(-1);
      }}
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
  return (
    <>
      <label>
        View by
        <select value={order}
          onChange={event => setParams(orderParams(params, event.target.value as TimelineOrder), { replace: true, state })}>
          {publisherSeries && <option value="publisher">{orderLabels.publisher}</option>}
          <option value="manual">{orderLabels.manual}</option>
          <option value="story">{orderLabels.story}</option>
          <option value="release">{orderLabels.release}</option>
        </select>
      </label>
      <CopyReaderLink key={url} url={url} />
    </>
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
      <button type="button" onClick={copy} className="tt-button">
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
