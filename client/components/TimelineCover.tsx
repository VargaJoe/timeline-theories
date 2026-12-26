import { useState } from 'react';
import { detectPosterCount } from '../utils/posterCount';
import { LazyImage } from './LazyImage';
import { PosterFan } from './PosterFan';
import { posterStripCount, type ImageDescriptor } from '../utils/imageVariants';

export function TimelineCover({ image, label }: { image: ImageDescriptor; label: string }) {
  const [decoded, setDecoded] = useState<{ generation?: string; count?: number }>();
  const layout = posterStripCount(image);
  const count = layout ?? (decoded?.generation === image.generationId ? decoded?.count : undefined);
  return <LazyImage src="" image={image} alt={label}
    resolutionScale={1.5}
    onLoad={event => {
      if (!layout) setDecoded({ generation: image.generationId, count: detectPosterCount(event.currentTarget) });
    }}
    renderImage={count ? source => <PosterFan source={source} count={count} label={label} /> : undefined}
    style={{ width: '100%', height: '100%', objectFit: 'contain' }} />;
}
