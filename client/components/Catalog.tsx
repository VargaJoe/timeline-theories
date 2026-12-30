import type { ReactNode } from 'react';
import type { useCatalogFilter } from '../hooks/useCatalogFilter';
import { CollectionPlaceholder } from './CollectionPlaceholder';

type CatalogProps = {
  kind: 'timeline' | 'media';
  filter: ReturnType<typeof useCatalogFilter>;
  actions?: ReactNode;
  sort?: ReactNode;
  loading: boolean;
  loadingMore: boolean;
  error: string;
  count: number;
  hasMore: boolean;
  onRetry: () => void;
  onMore: () => void;
  children: ReactNode;
};

export function Catalog({ kind, filter, actions, sort, loading, loadingMore, error, count,
  hasMore, onRetry, onMore, children }: CatalogProps) {
  const timelines = kind === 'timeline';
  const heading = timelines ? 'Timeline Library' : 'Media Library';
  const noun = timelines ? 'timelines' : 'media items';
  const { query, letter, draft, allowAll } = filter;
  const pending = loading || loadingMore;
  return <section className="tt-catalog" aria-labelledby="catalog-title">
    <div className="tt-heading">
      <h1 id="catalog-title">{heading}</h1>
      {actions}
    </div>
    <div className="tt-tools">
      <form role="search" aria-label={heading} onSubmit={filter.submit}>
        <label className="tt-search">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" />
          </svg>
          <input type="search" maxLength={200} value={draft} onChange={event => filter.setDraft(event.target.value)}
            aria-label={timelines ? 'Search all timeline titles' : 'Search all media titles and descriptions'}
            placeholder={timelines ? 'Search all timeline titles' : 'Search titles, descriptions...'} />
        </label>
        <button type="submit" className="tt-button tt-primary">Search</button>
      </form>
      {filter.letters && <select className="tt-button" aria-label="First letter" value={query ? 'search' : letter}
        onChange={event => filter.choose(event.target.value)}>
        {query && <option value="search" disabled>A–Z</option>}
        {(allowAll || !letter && !query) && <option value="" disabled={!allowAll}>All letters</option>}
        {Array.from('#ABCDEFGHIJKLMNOPQRSTUVWXYZ', value =>
          <option key={value} value={value.toLowerCase()}>{'Starts with ' + value}</option>)}
      </select>}
      {sort}
      {(draft || query || (allowAll && letter)) && <button type="button" className="tt-button tt-clear" onClick={filter.clear}>Clear</button>}
    </div>
    <div className="tt-status" role="status">
      {pending ? (count ? 'Updating ' : 'Loading ') + noun + '…' : !error && <>
        {hasMore && 'Showing '}{count} {count === 1 ? 'result' : 'results'}
        {query ? ' for “' + query + '”' : letter ? ' starting with ' + letter.toUpperCase() : ''}
      </>}
    </div>
    {error && <div role="alert" className="tt-alert">
      <span>{error}{count > 0 && ' Previous results are still shown.'}</span>
      <button className="tt-button" type="button" onClick={onRetry}>Try Again</button>
    </div>}
    <div aria-label={timelines ? 'Timelines' : 'Media items'} aria-busy={pending}>
      {!count && loading && <CollectionPlaceholder kind={kind} />}
      {!count && !loading && !error && <div className="tt-empty">
        <h2>No {noun} found</h2>
        <p>Try a different search{filter.letters ? ' or choose another first letter' : ''}.</p>
      </div>}
      <div className={'tt-grid tt-' + kind}>{children}</div>
      {hasMore && <button className="tt-button tt-more" type="button" disabled={pending || !!error} onClick={onMore}>
        {loadingMore ? 'Loading…' : timelines ? 'Load More Timelines' : 'Load More'}
      </button>}
    </div>
  </section>;
}
