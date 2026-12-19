/**
 * Built-in relay helpers: the studio appends WebM chunks to a per-epoch file;
 * a small sidecar remembers the current MIME type so the public relay reader
 * can label the stream correctly after a restart.
 *
 * Also contains a WebM (Matroska) cluster scanner used to deliver a live edge
 * to viewers joining mid-broadcast: they receive the EBML/Segment header
 * (Info + Tracks) followed by the newest clusters instead of the entire file
 * from byte 0. Development-oriented: single-process, local disk.
 */
import fs from 'node:fs';
import path from 'node:path';

export function sidecarPath(filePath: string): string {
  return `${filePath}.json`;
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

/* ---------------------------------------------------------------- WebM scan */

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_CLUSTER = 0x1f43b675;
const ID_TIMECODE = 0xe7;
const ID_SIMPLEBLOCK = 0xa3;
const ID_BLOCKGROUP = 0xa0;

interface ElementHeader {
  id: number;
  headerLen: number;
  size: number; // -1 when "unknown size" (live streaming)
  unknown: boolean;
}

/** Reads an EBML element ID (raw VINT, marker bits kept). */
function readId(buf: Buffer, pos: number): { id: number; len: number } | null {
  if (pos >= buf.length) return null;
  const first = buf[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 4 || pos + len > buf.length) return null;
  let id = 0;
  for (let i = 0; i < len; i += 1) id = id * 256 + buf[pos + i];
  id = id >>> 0;
  return { id, len };
}

/** Reads an EBML size VINT (marker bit removed; -1 for unknown size). */
function readSize(buf: Buffer, pos: number): { size: number; len: number } | null {
  if (pos >= buf.length) return null;
  const first = buf[pos];
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 8 || pos + len > buf.length) return null;
  let value = first & (mask - 1);
  for (let i = 1; i < len; i += 1) value = value * 256 + buf[pos + i];
  // All data bits set == unknown size.
  const marker = Math.pow(2, 7 * len) - 1;
  if (value === marker) return { size: -1, len };
  return { size: value, len };
}

function readElementHeader(buf: Buffer, pos: number): ElementHeader | null {
  const id = readId(buf, pos);
  if (!id) return null;
  const size = readSize(buf, pos + id.len);
  if (!size) return null;
  return { id: id.id, headerLen: id.len + size.len, size: size.size, unknown: size.size < 0 };
}

/** Finds the next plausible cluster start at or after `from` (validated by its first child). */
function findNextCluster(buf: Buffer, from: number): number {
  let search = from;
  for (;;) {
    const found = buf.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]), search);
    if (found < 0) return -1;
    const header = readElementHeader(buf, found);
    if (header && header.id === ID_CLUSTER) {
      const child = readId(buf, found + header.headerLen);
      if (child && (child.id === ID_TIMECODE || child.id === ID_SIMPLEBLOCK || child.id === ID_BLOCKGROUP)) {
        return found;
      }
    }
    search = found + 1;
  }
}

export interface RelayIndex {
  /** End offset of the init section (everything before the first Cluster), 0 if unknown. */
  initEnd: number;
  /** Offsets of top-level clusters found so far. */
  clusters: number[];
}

/**
 * Scans a relay file and returns the init-section end offset plus the offsets
 * of all top-level clusters that could be parsed. Tolerates truncated files
 * (MediaRecorder still writing) and unknown-size clusters.
 */
export function scanRelayIndex(buf: Buffer): RelayIndex {
  if (buf.length < 8) return { initEnd: 0, clusters: [] };
  const ebml = readElementHeader(buf, 0);
  if (!ebml || ebml.id !== ID_EBML || ebml.unknown) return { initEnd: 0, clusters: [] };
  let pos = ebml.headerLen + ebml.size;
  const segment = readElementHeader(buf, pos);
  if (!segment || segment.id !== ID_SEGMENT) return { initEnd: 0, clusters: [] };
  pos += segment.headerLen; // children start; segment size may be unknown

  const clusters: number[] = [];
  let initEnd = 0;
  while (pos < buf.length) {
    const header = readElementHeader(buf, pos);
    if (!header) break;
    if (header.id === ID_CLUSTER) {
      if (!initEnd) initEnd = pos;
      clusters.push(pos);
      if (!header.unknown) {
        const next = pos + header.headerLen + header.size;
        if (next <= pos || next > buf.length) break; // truncated cluster — keep its start
        pos = next;
      } else {
        const next = findNextCluster(buf, pos + header.headerLen);
        if (next < 0) break;
        pos = next;
      }
    } else {
      if (header.unknown) break;
      const next = pos + header.headerLen + header.size;
      if (next <= pos || next > buf.length) break;
      pos = next;
    }
  }
  return { initEnd, clusters };
}

export interface RelayLiveEdge {
  /** Bytes [0, initEnd) that initialize the decoder (EBML header + Tracks). */
  initEnd: number;
  /** Offset where streaming to the viewer begins. */
  start: number;
}

/**
 * Chooses the viewer start point: the init section plus the oldest cluster
 * that still lies within `backlogBytes` of the write head (starts from the
 * beginning while the broadcast is short).
 */
export function resolveRelayLiveEdge(buf: Buffer, backlogBytes = 2 * 1024 * 1024): RelayLiveEdge {
  const index = scanRelayIndex(buf);
  if (index.clusters.length === 0) return { initEnd: 0, start: 0 };
  let start = index.clusters[0];
  if (buf.length > index.initEnd + backlogBytes) {
    const threshold = buf.length - backlogBytes;
    const candidate = index.clusters.find((offset) => offset >= threshold);
    start = candidate !== undefined ? candidate : index.clusters[index.clusters.length - 1];
  }
  return { initEnd: index.initEnd, start };
}
