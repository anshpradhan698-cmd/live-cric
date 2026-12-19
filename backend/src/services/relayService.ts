/**
 * Built-in relay helpers: the studio appends WebM chunks to a per-epoch file;
 * a small sidecar remembers the current MIME type so the public relay reader
 * can label the stream correctly after a restart.
 */
import fs from 'node:fs';
import path from 'node:path';

export function sidecarPath(filePath: string): string {
  return `${filePath}.meta.json`;
}

export async function syncRelaySidecar(filePath: string, mime: string | null): Promise<void> {
  if (!mime) return;
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const payload = JSON.stringify({ mime, updatedAt: Date.now() });
  await fs.promises.writeFile(sidecarPath(filePath), payload, 'utf8').catch(() => undefined);
}

export async function readRelaySidecar(filePath: string): Promise<{ mime: string | null }> {
  try {
    const raw = await fs.promises.readFile(sidecarPath(filePath), 'utf8');
    const parsed = JSON.parse(raw) as { mime?: unknown };
    return { mime: typeof parsed.mime === 'string' ? parsed.mime : null };
  } catch {
    return { mime: null };
  }
}
