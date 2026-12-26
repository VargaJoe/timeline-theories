import { useEffect, useState } from 'react';
import type { MediaItemRef } from '../services/timelineEntryService';
import { repositoryUrl, siteConfig } from '../configuration';
import { loadBackgroundImage } from '../services/displayRepository';

export function useTimelineBackground() {
  const [background, setBackground] = useState<string>();
  useEffect(() => {
    let current = true;
    void loadBackgroundImage(siteConfig.headerBackgroundImagePath).then(url => {
      if (current && url) setBackground(url);
    });
    return () => { current = false; };
  }, []);
  return background;
}

// The detail page uses only local binary covers.
export function getCoverImageUrl(mediaItem: MediaItemRef): string | null {
  const resource = mediaItem.CoverImageBin?.__mediaresource;
  if (!resource?.media_src || resource.content_type === '') return null;
  try {
    const url = new URL(resource.media_src, repositoryUrl);
    return url.origin === new URL(repositoryUrl).origin ? url.href : null;
  } catch {
    return null;
  }
}
