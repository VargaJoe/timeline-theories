export function CollectionPlaceholder({ kind }: { kind: 'timeline' | 'media' }) {
  return <div aria-hidden="true" className={'tt-grid tt-' + kind}>
    {Array.from({ length: kind === 'timeline' ? 3 : 6 }, (_, index) =>
      <div key={index} className="tt-card tt-skeleton">
        <div className="tt-art" />
        <div className="tt-caption"><span /><span /></div>
      </div>)}
  </div>;
}
