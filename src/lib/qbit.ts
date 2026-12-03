import 'server-only';
import { getConfig } from './config';
import { ServiceError } from './http';
import type { QbitTorrent } from './queue';

const NAME = 'qBittorrent';
const g = globalThis as unknown as { __fhQbitSid?: { key: string; sid: string } };

export function qbitConfigured(): boolean {
  return Boolean(getConfig().qbit.url);
}

/** An API key (qBittorrent 5.2+) looks like "qbt_" + 28 alphanumerics and is sent as a Bearer token. */
export function isApiKey(value: string): boolean {
  return /^qbt_[A-Za-z0-9]{8,}$/.test(value.trim());
}

/** Login is stored as "username:password" or an API key (blank when qBittorrent bypasses auth for the LAN). */
function splitLogin(login: string): { username: string; password: string } | null {
  if (!login) return null;
  const i = login.indexOf(':');
  return i < 0 ? { username: login, password: '' } : { username: login.slice(0, i), password: login.slice(i + 1) };
}

async function request(url: string, path: string, init: RequestInit = {}, timeoutMs = getConfig().requestTimeoutMs): Promise<Response> {
  try {
    // qBittorrent's CSRF check wants Referer/Origin to match its own address.
    return await fetch(`${url}${path}`, {
      ...init,
      headers: { Referer: url, Origin: url, ...(init.headers || {}) },
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    });
  } catch (e) {
    if ((e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError') throw new ServiceError(NAME, 'timed out');
    const cause = (e as { cause?: { code?: string } }).cause;
    throw new ServiceError(NAME, cause?.code ? `unreachable (${cause.code})` : (e as Error).message);
  }
}

async function login(url: string, loginValue: string, timeoutMs?: number): Promise<string> {
  const creds = splitLogin(loginValue);
  if (!creds) return '';
  const res = await request(url, '/api/v2/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(creds).toString(),
  }, timeoutMs);
  const text = (await res.text()).trim();
  if (res.status === 403) throw new ServiceError(NAME, 'this IP is banned by qBittorrent after too many failed logins', 403);
  if (!res.ok || text === 'Fails.') throw new ServiceError(NAME, 'username or password not accepted', res.status);
  const sid = /SID=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
  if (!sid) throw new ServiceError(NAME, 'login did not return a session cookie');
  return sid;
}

/** GET a qBittorrent API path, logging in (and re-logging in once on 403) as needed. */
async function api<T>(path: string, opts: { url?: string; login?: string; timeoutMs?: number; fresh?: boolean } = {}): Promise<T> {
  const cfg = getConfig().qbit;
  const url = (opts.url ?? cfg.url).replace(/\/+$/, '');
  const loginValue = opts.login ?? cfg.login;
  if (!url) throw new ServiceError(NAME, 'not configured');
  const key = `${url}|${loginValue}`;
  const cached = !opts.fresh && g.__fhQbitSid?.key === key ? g.__fhQbitSid.sid : null;

  if (isApiKey(loginValue)) {
    const res = await request(url, path, { headers: { Authorization: `Bearer ${loginValue.trim()}` } }, opts.timeoutMs);
    if (res.status === 401 || res.status === 403) throw new ServiceError(NAME, 'API key not accepted (needs qBittorrent 5.2+; check the key in Tools › Options › Web UI)', res.status);
    if (!res.ok) throw new ServiceError(NAME, `HTTP ${res.status} ${res.statusText}`, res.status);
    const text = await res.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const sid = attempt === 0 && cached !== null ? cached : await login(url, loginValue, opts.timeoutMs);
    if (!opts.fresh) g.__fhQbitSid = { key, sid };
    const res = await request(url, path, { headers: sid ? { Cookie: `SID=${sid}` } : {} }, opts.timeoutMs);
    if (res.status === 403) {
      if (attempt === 0 && splitLogin(loginValue)) continue;
      throw new ServiceError(NAME, loginValue ? 'access refused (403)' : 'needs a username and password (403)', 403);
    }
    if (!res.ok) throw new ServiceError(NAME, `HTTP ${res.status} ${res.statusText}`, res.status);
    const text = await res.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }
  throw new ServiceError(NAME, 'access refused');
}

export async function getTorrents(): Promise<QbitTorrent[]> {
  const list = await api<QbitTorrent[]>('/api/v2/torrents/info');
  if (!Array.isArray(list)) throw new ServiceError(NAME, 'unexpected answer from torrents/info');
  return list;
}

/** Used by Admin › Connections › Test, with typed (unsaved) values. */
export async function testQbit(url: string, loginValue: string, timeoutMs: number): Promise<{ version: string; count: number }> {
  const version = await api<string>('/api/v2/app/version', { url, login: loginValue, timeoutMs, fresh: true });
  if (typeof version !== 'string' || !/^v?\d/.test(version)) throw new ServiceError(NAME, `something answered at ${url}, but it does not look like qBittorrent`);
  const list = await api<unknown[]>('/api/v2/torrents/info', { url, login: loginValue, timeoutMs, fresh: true });
  return { version, count: Array.isArray(list) ? list.length : 0 };
}
