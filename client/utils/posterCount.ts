import { MAX_POSTER_SOURCES, posterStripLayout } from './posterStripLayout.mjs';

// poster-strip-v1 draws an outline around each source. Its top edge sits
// one design pixel above the artwork, even for transparent source images.
// Match the edge runs on the decoded bitmap, without fetching a recipe.
export function detectPosterCount(image: HTMLImageElement): number | undefined {
  if (image.naturalWidth !== image.naturalHeight * 2) return;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 200;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.drawImage(image, 0, 0, 400, 200);
    const pixels = context.getImageData(0, 0, 400, 200).data;
    const edge = (x: number, y: number) => pixels[4 * (y * 400 + x) + 3] >= 24;
    for (let count = MAX_POSTER_SOURCES; count > 0; count--) {
      const slots = posterStripLayout(count);
      if (slots.every(({ x, y, width, radius }) => {
        const left = Math.ceil(x + radius + 1), right = Math.floor(x + width - radius - 1);
        for (let column = left; column < right; column += 3) {
          if (!edge(column, y - 1)) return false;
        }
        // Multi-row strips have no shadows. Reject candidates with a missing
        // outer slot, even if a shorter row happens to share its center.
        return count <= 4 || (!edge(Math.floor(x - 3), y + 8) && !edge(Math.ceil(x + width + 3), y + 8));
      })) return count;
    }
  } catch {
    // When canvas access is unavailable the original flat strip stays visible.
  }
}
