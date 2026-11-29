const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
const WIKI_EMBED = /!\[\[([^\]|#^]+)(?:[|#^][^\]]*)?\]\]/g;
const MARKDOWN_IMAGE = /!\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;

function isLocalImage(target: string): boolean {
  if (!target) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('file:')) return false;
  return IMAGE_EXTENSIONS.test(target.split('?')[0]);
}

function decode(target: string): string {
  const trimmed = target.replace(/^<|>$/g, '').trim();
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

/**
 * Image references inside one prompt, in the order the user wrote them.
 * Remote URLs are deliberately ignored: dsh reads local files only.
 */
export function parseImageEmbeds(text: string): string[] {
  const found: Array<{ index: number; target: string }> = [];
  for (const pattern of [WIKI_EMBED, MARKDOWN_IMAGE]) {
    for (const match of text.matchAll(pattern)) {
      const target = decode(match[1]);
      if (isLocalImage(target)) found.push({ index: match.index ?? 0, target });
    }
  }
  found.sort((left, right) => left.index - right.index);
  return [...new Set(found.map(entry => entry.target))];
}

export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSIONS.test(path);
}
