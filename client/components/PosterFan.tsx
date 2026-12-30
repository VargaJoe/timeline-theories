import type { CSSProperties } from 'react';
import { MAX_POSTER_SOURCES, posterStripLayout } from '../utils/posterStripLayout.mjs';
import './PosterFan.css';

export interface PosterFanProps {
  source: string;
  count: number;
  label: string;
}

type PosterStyle = CSSProperties & { [name: `--${string}`]: string | number };

/** Edge-to-edge panels share the one authorized poster-strip bitmap. */
export function PosterFan({ source, count, label }: PosterFanProps) {
  if (!source || !Number.isSafeInteger(count) || count < 1 || count > MAX_POSTER_SOURCES) return null;
  const style: PosterStyle = {
    '--poster-fan-source': `url(${JSON.stringify(source)})`,
    '--poster-count': count,
  };

  return <div className="poster-fan" data-poster-fan="" role="img" aria-label={label} style={style}>
    {posterStripLayout(count).map((slot, index) => {
      // Exclude the two-pixel border baked into each saved poster.
      const width = slot.width - 4, height = slot.height - 4;
      const face: PosterStyle = {
        '--poster-ratio': width / height,
        backgroundSize: `${400 / width * 100}% ${200 / height * 100}%`,
        backgroundPosition: `${(slot.x + 2) / (400 - width) * 100}% ${(slot.y + 2) / (200 - height) * 100}%`,
      };
      // Expand the two outside panels inward, and the middle panels around their centers.
      const panel: PosterStyle = { '--anchor': count === 1 ? '50%' : `${index * 100 / (count - 1)}%` };
      return <span className="poster-fan__card" key={index} aria-hidden="true" data-poster-index={index}>
        <span className="poster-fan__panel" style={panel}>
          <span className="poster-fan__surface" style={face} />
        </span>
      </span>;
    })}
  </div>;
}

export default PosterFan;
