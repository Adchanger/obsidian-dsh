import { describe, expect, it } from 'vitest';
import { isImagePath, parseImageEmbeds } from '../src/context/image-embeds';

describe('image references in one prompt', () => {
  it('finds wiki embeds with size and heading suffixes', () => {
    expect(parseImageEmbeds('看这张 ![[attachments/a.png]] 和 ![[b.jpg|300]]')).toEqual([
      'attachments/a.png',
      'b.jpg',
    ]);
  });

  it('finds Markdown images and decodes escaped paths', () => {
    expect(parseImageEmbeds('![alt](attachments/截%20图.png)')).toEqual(['attachments/截 图.png']);
    expect(parseImageEmbeds('![alt](<attachments/my shot.png> "title")')).toEqual(['attachments/my shot.png']);
  });

  it('keeps the order the user wrote and removes duplicates', () => {
    expect(parseImageEmbeds('![[b.png]] ![[a.png]] ![[b.png]]')).toEqual(['b.png', 'a.png']);
  });

  it('ignores remote images, plain links and non-image embeds', () => {
    expect(parseImageEmbeds('![x](https://example.com/a.png) ![[note.md]] ![](data:image/png;base64,AA)')).toEqual([]);
  });

  it('recognizes image paths and rejects other files', () => {
    expect(isImagePath('a/b.webp')).toBe(true);
    expect(isImagePath('a/b.canvas')).toBe(false);
  });
});
