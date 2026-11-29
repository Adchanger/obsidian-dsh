import { normalizePath, type App } from 'obsidian';

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
};

/** Images carried by a paste or drop, ignoring text/plain and other clipboard payloads. */
export function imageFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const files: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  if (files.length === 0) {
    for (const file of Array.from(data.files ?? [])) {
      if (file.type.startsWith('image/')) files.push(file);
    }
  }
  return files;
}

function stamp(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * Writes a pasted image into the vault attachment folder and returns the
 * `![[...]]` embed to insert at the caret.
 */
export async function saveClipboardImage(app: App, file: File, sourcePath?: string): Promise<string> {
  const extension = EXTENSIONS[file.type] ?? 'png';
  const filename = `Pasted image ${stamp()}.${extension}`;
  let path = normalizePath(filename);
  if (typeof app.fileManager?.getAvailablePathForAttachment === 'function') {
    try {
      path = normalizePath(await app.fileManager.getAvailablePathForAttachment(filename, sourcePath));
    } catch {
      // Older hosts or a bad attachment setting: keep the vault-root name.
    }
  }
  await app.vault.createBinary(path, await file.arrayBuffer());
  return `![[${path}]]`;
}
