// Pure queue helpers (no I/O) so they can be unit-checked in isolation.
import type { QueueItem } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
export type ArrQueueKind = 'sonarr' | 'radarr' | 'lidarr';

/** One *arr queue record, already flattened to what we need. */
export interface ArrRecord {
  kind: ArrQueueKind;
  id: number;
  downloadId?: string;
  title: string;
  /** Series / film / artist name. */
  name?: string;
  year?: number;
  season?: number;
  episode?: number;
  episodeTitle?: string;
  album?: string;
  size: number;
  sizeLeft: number;
  timeLeft?: string;
  state: string; // trackedDownloadState or status
  status?: string; // queued / downloading / paused / completed / warning ...
  trackedStatus?: string; // ok / warning / error
}

export function toArrRecord(kind: ArrQueueKind, r: Any): ArrRecord {
  return {
    kind,
    id: Number(r.id),
    downloadId: typeof r.downloadId === 'string' && r.downloadId ? r.downloadId.toLowerCase() : undefined,
    title: String(r.title ?? ''),
    name: kind === 'sonarr' ? r.series?.title : kind === 'radarr' ? r.movie?.title : r.artist?.artistName,
    year: kind === 'radarr' ? r.movie?.year : undefined,
    season: r.episode?.seasonNumber ?? r.seasonNumber,
    episode: r.episode?.episodeNumber,
    episodeTitle: r.episode?.title,
    album: r.album?.title,
    size: Number(r.size) || 0,
    sizeLeft: Number(r.sizeleft) || 0,
    timeLeft: r.timeleft,
    state: String(r.trackedDownloadState || r.status || 'queued'),
    status: r.status ? String(r.status) : undefined,
    trackedStatus: r.trackedDownloadStatus ? String(r.trackedDownloadStatus) : undefined,
  };
}

export function formatTimeLeft(t?: string): string | undefined {
  if (!t) return undefined;
  const m = t.match(/^(?:(\d+)\.)?(\d+):(\d+):(\d+)/);
  if (!m) return t;
  const [, d, h, min] = m;
  const parts: string[] = [];
  if (d && d !== '0') parts.push(`${d}d`);
  if (h !== '00') parts.push(`${Number(h)}h`);
  parts.push(`${Number(min)}m`);
  return parts.join(' ');
}

function formatEta(seconds: number): string | undefined {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds >= 8640000) return undefined;
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.max(1, Math.round((seconds % 3600) / 60));
  return [d && `${d}d`, h && `${h}h`, `${m}m`].filter(Boolean).join(' ');
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Title + subtitle for a group of records that share one download. */
function describe(group: ArrRecord[]): { title: string; subtitle?: string } {
  const r = group[0];
  if (r.kind === 'sonarr' && r.name) {
    const eps = group.filter((g) => g.episode != null).sort((a, b) => (a.season! - b.season!) || (a.episode! - b.episode!));
    if (eps.length > 1) {
      const seasons = [...new Set(eps.map((e) => e.season))];
      const first = eps[0];
      const last = eps[eps.length - 1];
      const sub = seasons.length === 1
        ? `Season ${first.season} · ${eps.length} episodes (E${pad(first.episode!)}–E${pad(last.episode!)})`
        : `S${pad(first.season!)}–S${pad(last.season!)} · ${eps.length} episodes`;
      return { title: r.name, subtitle: sub };
    }
    if (eps.length === 1) return { title: r.name, subtitle: `S${pad(r.season!)}E${pad(r.episode!)}${r.episodeTitle ? ` · ${r.episodeTitle}` : ''}` };
    return { title: r.name };
  }
  if (r.kind === 'radarr' && r.name) return { title: r.name, subtitle: r.year ? String(r.year) : undefined };
  if (r.kind === 'lidarr' && r.name) {
    const albums = [...new Set(group.map((g) => g.album).filter(Boolean))];
    return { title: r.name, subtitle: albums.length > 1 ? `${albums.length} albums` : albums[0] };
  }
  return { title: r.title || 'Unknown download' };
}

/** Normalise an *arr state into one of our labels. */
function arrStatus(r: ArrRecord): string {
  const s = r.state.toLowerCase();
  if (s === 'importblocked' || s === 'failedpending' || s === 'failed' || r.trackedStatus === 'error') return s === 'importblocked' ? 'importBlocked' : 'failed';
  if (s === 'importpending' || s === 'importing') return s === 'importing' ? 'importing' : 'importPending';
  if ((r.status ?? '').toLowerCase() === 'warning' || r.trackedStatus === 'warning') return 'warning';
  return r.status ? r.status : s;
}

/** Group *arr records by download (torrent hash); records without one stay separate. */
export function groupArrRecords(records: ArrRecord[]): Map<string, ArrRecord[]> {
  const groups = new Map<string, ArrRecord[]>();
  for (const r of records) {
    const key = r.downloadId ? `dl:${r.downloadId}` : `${r.kind}:${r.id}`;
    const g = groups.get(key);
    if (g) g.push(r);
    else groups.set(key, [r]);
  }
  return groups;
}

export function arrGroupToItem(key: string, group: ArrRecord[]): QueueItem {
  const r = group[0];
  // Every record of a season pack repeats the same torrent size, so take the max, never a sum.
  const size = Math.max(...group.map((g) => g.size));
  const left = Math.max(0, ...group.map((g) => g.sizeLeft));
  const { title, subtitle } = describe(group);
  return {
    id: key,
    service: r.kind,
    title,
    subtitle,
    progress: size > 0 ? Math.round(((size - Math.min(left, size)) / size) * 1000) / 10 : 0,
    status: arrStatus(r),
    timeLeft: formatTimeLeft(r.timeLeft),
    sizeBytes: size || undefined,
  };
}

/* ---------------- qBittorrent ---------------- */

export interface QbitTorrent {
  hash: string;
  name: string;
  state: string;
  progress: number; // 0-1
  dlspeed: number;
  eta: number;
  size: number;
  category?: string;
}

/** Finished torrents that are only seeding — not part of the "downloading" queue. */
const SEEDING = new Set(['uploading', 'stalledup', 'pausedup', 'stoppedup', 'queuedup', 'forcedup', 'checkingup']);

export function qbitStatus(state: string): string {
  switch (state.toLowerCase()) {
    case 'downloading':
    case 'forceddl':
      return 'downloading';
    case 'stalleddl':
      return 'stalled';
    case 'metadl':
    case 'forcedmetadl':
      return 'metadata';
    case 'queueddl':
      return 'queued';
    case 'pauseddl':
    case 'stoppeddl':
      return 'paused';
    case 'checkingdl':
    case 'checkingresumedata':
    case 'allocating':
    case 'moving':
      return 'checking';
    case 'error':
    case 'missingfiles':
      return 'error';
    default:
      return state;
  }
}

const ORDER: Record<string, number> = {
  downloading: 0, metadata: 1, checking: 2, queued: 3, paused: 4, stalled: 5, importing: 6, importPending: 7, warning: 8, importBlocked: 9, failed: 10, error: 10,
};
export function sortQueue(items: QueueItem[]): QueueItem[] {
  return items
    .map((q, i) => ({ q, i }))
    .sort((a, b) => (ORDER[a.q.status] ?? 6) - (ORDER[b.q.status] ?? 6) || (b.q.dlSpeed ?? 0) - (a.q.dlSpeed ?? 0) || a.i - b.i)
    .map((x) => x.q);
}

/** *arr states that need attention even when the torrent is no longer actively downloading. */
const ATTENTION = new Set(['importPending', 'importing', 'importBlocked', 'failed', 'warning']);

/**
 * qBittorrent is the source of truth for what is downloading. *arr records give the
 * nice titles (matched by hash), and *arr items needing attention are kept so nothing is hidden.
 */
export function mergeQbit(torrents: QbitTorrent[], records: ArrRecord[]): QueueItem[] {
  const groups = groupArrRecords(records);
  const items: QueueItem[] = [];
  const active = new Set<string>();
  for (const t of torrents) {
    if (SEEDING.has(t.state.toLowerCase())) continue;
    const hash = t.hash.toLowerCase();
    active.add(hash);
    const group = groups.get(`dl:${hash}`);
    const named = group ? arrGroupToItem(`dl:${hash}`, group) : null;
    items.push({
      id: `qb:${hash}`,
      service: named?.service ?? 'qbittorrent',
      title: named?.title ?? t.name,
      subtitle: named?.subtitle ?? (t.category || undefined),
      progress: Math.round(t.progress * 1000) / 10,
      status: qbitStatus(t.state),
      timeLeft: formatEta(t.eta),
      sizeBytes: t.size || undefined,
      dlSpeed: t.dlspeed || undefined,
    });
  }
  for (const [key, group] of groups) {
    const hash = key.startsWith('dl:') ? key.slice(3) : '';
    if (hash && active.has(hash)) continue;
    const item = arrGroupToItem(key, group);
    if (ATTENTION.has(item.status)) items.push(item);
  }
  return sortQueue(items);
}

export function summarise(items: QueueItem[]) {
  const count = (s: string) => items.filter((q) => q.status === s).length;
  return {
    downloading: count('downloading') + count('metadata'),
    stalled: count('stalled'),
    attention: items.filter((q) => ATTENTION.has(q.status) || q.status === 'error').length,
    speed: items.reduce((n, q) => n + (q.dlSpeed ?? 0), 0),
  };
}
