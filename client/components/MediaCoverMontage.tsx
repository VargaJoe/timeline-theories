import { LazyImage } from './LazyImage';

interface MediaCoverMontageProps {
  coverUrls: string[];
  timelineName: string;
}

export function MediaCoverMontage({ coverUrls, timelineName }: MediaCoverMontageProps) {
  if (!coverUrls.length) return <span className="tt-monogram" aria-hidden="true">{Array.from(timelineName.trim())[0]}</span>;
  return <div className="tt-montage">
    {coverUrls.slice(0, 4).map((src, index) =>
      <LazyImage key={src + index} src={src} alt={timelineName + ' media ' + (index + 1)} />)}
  </div>;
}
