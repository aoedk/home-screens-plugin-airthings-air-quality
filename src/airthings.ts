// Data layer: fetches devices and latest readings from the Airthings Consumer
// API through the Home Screens proxy, which signs in with the saved client ID
// and secret and adds the token itself. Normalizes the answers, rates each
// reading, and derives the shared summary.
// No React in here, so it can be unit-tested on its own.

export const PLUGIN_ID = 'airthings-air-quality';
export const API_URL = 'https://consumer-api.airthings.com/v1';
/** The proxy caches a GET for at most an hour. Accounts and the device list rarely change. */
export const SLOW_CACHE_MS = 60 * 60 * 1000;
const MAX_PAGES = 20;
/** Without an Airthings Hub, new readings only arrive when the phone app syncs
 *  over Bluetooth, so polling often gains nothing. The API allows ~120 calls/h. */
export const DEFAULT_POLL_SECONDS = 300;
export const MIN_POLL_SECONDS = 60;
export const DEFAULT_STALE_MINUTES = 180;

export type Level = 'good' | 'fair' | 'poor';
export type DeviceLevel = Level | 'unknown';

export const READING_TYPES = ['radonShortTermAvg', 'co2', 'voc', 'pm25', 'pm1', 'temp', 'humidity', 'pressure', 'mold'] as const;
export type ReadingType = (typeof READING_TYPES)[number];

export const DEFAULT_READINGS: ReadingType[] = ['radonShortTermAvg', 'co2', 'voc', 'temp', 'humidity', 'mold'];

export interface Reading {
  type: ReadingType;
  value: number;
  level: Level | null;
}

export interface Device {
  serial: string;
  name: string;
  model: string | null;
  readings: Reading[];
  /** Epoch ms of the device's latest reading (= the app's last sync without a hub). */
  recordedAt: number | null;
  batteryPct: number | null;
  level: DeviceLevel;
}

// ─── Rating (Airthings' own thresholds) ──────────────────────────────────────

/** The hub's own choice (Settings > Units). Readings are fetched, kept and
 *  rated in metric; only what is shown and published follows this. */
export type Units = 'metric' | 'imperial';

export function hostUnits(): Units {
  try {
    return window.__HS_SDK__?.getHostSettings?.().units === 'imperial' ? 'imperial' : 'metric';
  } catch {
    return 'metric';
  }
}

const UNITS: Record<ReadingType, string> = {
  radonShortTermAvg: 'Bq/m³',
  co2: 'ppm',
  voc: 'ppb',
  pm25: 'µg/m³',
  pm1: 'µg/m³',
  temp: '°C',
  humidity: '%',
  pressure: 'hPa',
  mold: '/10',
};

/** The three readings the US writes differently: pCi/L, °F and inHg. */
const IMPERIAL: Partial<Record<ReadingType, { unit: string; decimals: number; convert: (v: number) => number }>> = {
  radonShortTermAvg: { unit: 'pCi/L', decimals: 1, convert: (bq) => bq / 37 },
  temp: { unit: '°F', decimals: 0, convert: (c) => (c * 9) / 5 + 32 },
  pressure: { unit: 'inHg', decimals: 2, convert: (hpa) => hpa * 0.0295299830714 },
};

export function unitOf(t: ReadingType, units: Units = 'metric'): string {
  return (units === 'imperial' && IMPERIAL[t]?.unit) || UNITS[t];
}

/** Decimals shown for each reading. */
const DECIMALS: Record<ReadingType, number> = {
  radonShortTermAvg: 0, co2: 0, voc: 0, pm25: 0, pm1: 0, temp: 1, humidity: 0, pressure: 0, mold: 0,
};

export function decimalsOf(t: ReadingType, units: Units = 'metric'): number {
  const imperial = units === 'imperial' ? IMPERIAL[t] : undefined;
  return imperial ? imperial.decimals : DECIMALS[t];
}

/** A metric reading in the units the hub shows. */
export function displayValue(t: ReadingType, value: number, units: Units = 'metric'): number {
  const imperial = units === 'imperial' ? IMPERIAL[t] : undefined;
  return imperial ? imperial.convert(value) : value;
}

/** The number a condition compares against: the shown value, to at least one decimal. */
export function stateValue(t: ReadingType, value: number, units: Units = 'metric'): string {
  const scale = 10 ** Math.max(1, decimalsOf(t, units));
  return String(Math.round(displayValue(t, value, units) * scale) / scale);
}

export function rate(type: ReadingType, v: number): Level | null {
  switch (type) {
    case 'radonShortTermAvg': // Bq/m³; 100 is also the Danish reference level
      return v < 100 ? 'good' : v < 150 ? 'fair' : 'poor';
    case 'co2':
      return v < 800 ? 'good' : v < 1000 ? 'fair' : 'poor';
    case 'voc':
      return v < 250 ? 'good' : v < 2000 ? 'fair' : 'poor';
    case 'pm25':
    case 'pm1':
      return v < 10 ? 'good' : v < 25 ? 'fair' : 'poor';
    case 'humidity':
      return v < 25 || v >= 70 ? 'poor' : v < 30 || v >= 60 ? 'fair' : 'good';
    case 'temp':
      return v >= 18 && v <= 25 ? 'good' : 'fair';
    case 'mold': // Airthings mold risk index 0–10
      return v < 3 ? 'good' : v < 5 ? 'fair' : 'poor';
    default:
      return null;
  }
}

const LEVEL_RANK: Record<DeviceLevel, number> = { poor: 0, fair: 1, unknown: 2, good: 3 };

export function worstLevel(readings: Reading[]): DeviceLevel {
  const rated = readings.map((r) => r.level).filter((l): l is Level => l !== null);
  if (!rated.length) return 'unknown';
  return rated.reduce((w, l) => (LEVEL_RANK[l] < LEVEL_RANK[w] ? l : w), 'good' as Level);
}

// ─── Normalization ───────────────────────────────────────────────────────────

/** "2026-12-11T12:34:56" from Airthings has no zone and is UTC. */
export function toEpochMs(v: unknown): number | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e11 ? v * 1000 : v;
  if (typeof v === 'string') {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return toEpochMs(n);
    const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(v) || !v.includes('T') ? v : v + 'Z';
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function normalizeValue(type: ReadingType, value: number, unit: unknown): number {
  const u = typeof unit === 'string' ? unit.toLowerCase() : '';
  if (type === 'pressure' && (u === 'pa' || value > 5000)) return value / 100;
  if (type === 'temp' && u === 'f') return ((value - 32) * 5) / 9;
  return value;
}

function normalizeReadings(raw: unknown): Reading[] {
  if (!Array.isArray(raw)) return [];
  const out: Reading[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const type = o.sensorType as ReadingType;
    if (!READING_TYPES.includes(type)) continue;
    if (typeof o.value !== 'number' || !Number.isFinite(o.value)) continue;
    const value = normalizeValue(type, o.value, o.unit);
    out.push({ type, value, level: rate(type, value) });
  }
  return out.sort((a, b) => READING_TYPES.indexOf(a.type) - READING_TYPES.indexOf(b.type));
}

/**
 * Joins { devices, sensors } into one list of devices. A device that has
 * readings but is not in the (hour-old) device list yet is shown by its
 * serial number until the list catches up.
 */
export function normalizeSnapshot(payload: unknown): Device[] {
  if (!payload || typeof payload !== 'object') throw new Error('not a snapshot');
  const p = payload as { devices?: unknown; sensors?: unknown };
  if (!Array.isArray(p.devices) || !Array.isArray(p.sensors)) throw new Error('missing devices or sensors');

  const bySerial = new Map<string, Record<string, unknown>>();
  for (const s of p.sensors) {
    if (s && typeof s === 'object' && typeof (s as { serialNumber?: unknown }).serialNumber === 'string') {
      bySerial.set((s as { serialNumber: string }).serialNumber, s as Record<string, unknown>);
    }
  }

  const out: Device[] = [];
  for (const d of p.devices) {
    if (!d || typeof d !== 'object') continue;
    const o = d as Record<string, unknown>;
    const serial = typeof o.serialNumber === 'string' ? o.serialNumber : null;
    if (!serial) continue;
    const s = bySerial.get(serial) ?? {};
    const readings = normalizeReadings(s.sensors);
    out.push({
      serial,
      name: typeof o.name === 'string' && o.name.trim() ? o.name.trim() : serial,
      model: typeof o.type === 'string' ? o.type : null,
      readings,
      recordedAt: toEpochMs(s.recorded),
      batteryPct: typeof s.batteryPercentage === 'number' ? s.batteryPercentage : null,
      level: worstLevel(readings),
    });
    bySerial.delete(serial);
  }
  for (const [serial, s] of bySerial) {
    const readings = normalizeReadings(s.sensors);
    out.push({
      serial,
      name: serial,
      model: null,
      readings,
      recordedAt: toEpochMs(s.recorded),
      batteryPct: typeof s.batteryPercentage === 'number' ? s.batteryPercentage : null,
      level: worstLevel(readings),
    });
  }
  return out;
}

// ─── Settings ────────────────────────────────────────────────────────────────

export interface PluginSettings {
  pollSeconds: number;
  staleMinutes: number;
  /** Optional airthings-ble on the home network, e.g. http://192.168.1.20:8788. Empty = off. */
  bluetoothUrl: string;
  /** How often airthings-ble reads the monitors, in minutes (5–240). Sent to it with every request. */
  bluetoothMinutes: number;
}

export const DEFAULT_BLUETOOTH_MINUTES = 5;
export const MAX_BLUETOOTH_MINUTES = 240;

/** Accepts an http(s) base URL; anything else turns the Bluetooth source off. */
export function cleanBluetoothUrl(v: unknown): string {
  if (typeof v !== 'string') return '';
  const t = v.trim().replace(/\/+$/, '');
  if (!t) return '';
  try {
    const u = new URL(t);
    return u.protocol === 'http:' || u.protocol === 'https:' ? t : '';
  } catch {
    return '';
  }
}

export function readSettings(raw: Record<string, unknown> | undefined | null): PluginSettings {
  const r = raw ?? {};
  const pollRaw = Number(r.pollSeconds);
  const poll = Number.isFinite(pollRaw) && pollRaw > 0 ? Math.max(MIN_POLL_SECONDS, pollRaw) : DEFAULT_POLL_SECONDS;
  const staleRaw = Number(r.staleMinutes);
  const stale = Number.isFinite(staleRaw) && staleRaw > 0 ? staleRaw : DEFAULT_STALE_MINUTES;
  const btRaw = Number(r.bluetoothMinutes);
  const btMinutes = Number.isFinite(btRaw) && btRaw > 0
    ? Math.min(MAX_BLUETOOTH_MINUTES, Math.max(DEFAULT_BLUETOOTH_MINUTES, Math.round(btRaw)))
    : DEFAULT_BLUETOOTH_MINUTES;
  return { pollSeconds: poll, staleMinutes: stale, bluetoothUrl: cleanBluetoothUrl(r.bluetoothUrl), bluetoothMinutes: btMinutes };
}

export function getSettings(): PluginSettings {
  let raw: Record<string, unknown> | undefined;
  try {
    raw = window.__HS_SDK__?.getPluginSettings?.(PLUGIN_ID);
  } catch {
    raw = undefined;
  }
  return readSettings(raw);
}

// ─── Selection ───────────────────────────────────────────────────────────────

/** Lines or commas → trimmed, lowercased names. */
export function parseNameList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (typeof v !== 'string') return [];
  return v.split(/[\n,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
}

export function selectDevices(all: Device[], hiddenNames: string[] = []): Device[] {
  const hidden = new Set(hiddenNames.map((n) => n.toLowerCase()));
  return all.filter((d) => !hidden.has(d.name.toLowerCase()) && !hidden.has(d.serial.toLowerCase()));
}

function sortLocale(): string | undefined {
  try {
    return window.__HS_SDK__?.locale;
  } catch {
    return undefined;
  }
}

/** Worst air first, then by name. */
export function sortDevices(list: Device[]): Device[] {
  return [...list].sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || a.name.localeCompare(b.name, sortLocale()));
}

// ─── Summary & shared state ──────────────────────────────────────────────────

export interface Summary {
  total: number;
  poor: Device[];
  fair: Device[];
  stale: Device[];
  batteryLow: Device[];
  /** Newest reading across all devices. */
  latest: number | null;
}

export const LOW_BATTERY_PCT = 15;

export function isStale(d: Device, now: number, staleMinutes: number): boolean {
  return d.recordedAt == null || now - d.recordedAt > staleMinutes * 60000;
}

export function summarize(list: Device[], now: number, staleMinutes: number): Summary {
  const times = list.map((d) => d.recordedAt).filter((t): t is number => t != null);
  return {
    total: list.length,
    poor: list.filter((d) => d.level === 'poor'),
    fair: list.filter((d) => d.level === 'fair'),
    stale: list.filter((d) => isStale(d, now, staleMinutes)),
    batteryLow: list.filter((d) => d.batteryPct != null && d.batteryPct <= LOW_BATTERY_PCT),
    latest: times.length ? Math.max(...times) : null,
  };
}

export function overallLevel(s: Summary): DeviceLevel {
  if (s.poor.length) return 'poor';
  if (s.fair.length) return 'fair';
  return s.total ? 'good' : 'unknown';
}

export const STATIC_STATE_KEYS = ['status', 'any_poor', 'poor_count', 'poor_names', 'any_stale', 'latest'] as const;
export const DEVICE_KEY_PREFIX = 'device.';

export function deviceStateKey(serial: string, reading?: ReadingType): string {
  const base = DEVICE_KEY_PREFIX + serial.toLowerCase().replace(/[^a-z0-9_:.-]/g, '_');
  return reading ? `${base}.${reading}` : base;
}

/** Every key this plugin can publish, computed from one snapshot. */
export function computeState(all: Device[], now: number, staleMinutes: number, units: Units = 'metric'): Record<string, string> {
  const sum = summarize(all, now, staleMinutes);
  let names = sum.poor.map((d) => d.name).join(', ');
  if (names.length > 1000) names = names.slice(0, 997) + '...';
  const out: Record<string, string> = {
    status: overallLevel(sum) === 'unknown' ? 'problem' : overallLevel(sum),
    any_poor: String(sum.poor.length > 0),
    poor_count: String(sum.poor.length),
    poor_names: names,
    any_stale: String(sum.stale.length > 0),
    latest: sum.latest != null ? new Date(sum.latest).toISOString() : '',
  };
  for (const d of all) {
    out[deviceStateKey(d.serial)] = d.level;
    for (const r of d.readings) out[deviceStateKey(d.serial, r.type)] = stateValue(r.type, r.value, units);
  }
  return out;
}

// ─── Fetching (shared, deduplicated) ─────────────────────────────────────────

export type FetchErrorKind = 'auth' | 'rateLimit' | 'upstream' | 'proxy' | 'proxyFailed' | 'network' | 'format';

export class FetchError extends Error {
  constructor(message: string, public readonly kind: FetchErrorKind, public readonly status?: number) {
    super(message);
  }
}

export interface Snapshot {
  at: number;
  devices: Device[];
}

let last: Snapshot | null = null;
let inflight: Promise<Snapshot> | null = null;
let accountId: string | null = null;
/** The last good cloud answer, so Bluetooth readings can still be shown while the cloud is down. */
let lastCloud: CloudData | null = null;

interface CloudData {
  devices: unknown;
  sensors: unknown[];
}

/** Exposed for tests. */
export function _resetCache(): void {
  last = null;
  inflight = null;
  accountId = null;
  lastCloud = null;
}

export function lastSnapshot(): Snapshot | null {
  return last;
}

async function readError(res: Response): Promise<{ msg: string; code: string | null }> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* ignore */
  }
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const msg = j.message ?? j.error_description ?? j.error ?? j.err;
    return {
      msg: typeof msg === 'string' && msg ? msg : res.statusText || `HTTP ${res.status}`,
      code: typeof j.error === 'string' ? j.error : null,
    };
  } catch {
    return { msg: text.slice(0, 200) || res.statusText || `HTTP ${res.status}`, code: null };
  }
}

/** One GET to the Airthings API. Home Screens adds the token on the hub. */
async function apiGet(path: string, cacheTtlMs: number): Promise<unknown> {
  const sdk = window.__HS_SDK__;
  if (!sdk?.pluginFetch) throw new FetchError('Home Screens SDK not ready yet', 'network');

  let res: Response;
  try {
    res = await sdk.pluginFetch(PLUGIN_ID, {
      url: API_URL + path,
      method: 'GET',
      headers: { Accept: 'application/json' },
      // Server-side cache shared by every module and the state provider.
      cacheTtlMs,
    });
  } catch (e) {
    throw new FetchError(e instanceof Error ? e.message : 'request failed', 'network');
  }

  if (!res.ok) {
    const { msg, code } = await readError(res);
    // 401: the plugin is not connected yet, or Airthings turned the client ID
    // or secret away. Either way the fix is Connect in the editor.
    if (res.status === 401 || code === 'auth_expired') throw new FetchError(msg, 'auth', res.status);
    if (res.status === 429) throw new FetchError(msg, 'rateLimit', res.status);
    if (res.status === 500 && /plugin proxy request failed/i.test(msg)) throw new FetchError(msg, 'proxyFailed', res.status);
    // Home Screens could not renew the sign-in right now; the next poll tries again.
    if (code === 'upstream_unavailable' || res.status >= 500) throw new FetchError(msg, 'upstream', res.status);
    if (res.status === 403) throw new FetchError(msg, 'proxy', res.status);
    throw new FetchError(msg, 'upstream', res.status);
  }

  try {
    return await res.json();
  } catch {
    throw new FetchError('response was not valid JSON', 'format');
  }
}

async function fetchCloud(settings: PluginSettings): Promise<CloudData> {
  if (!accountId) {
    const a = (await apiGet('/accounts', SLOW_CACHE_MS)) as { accounts?: Array<{ id?: unknown }> } | null;
    const id = a?.accounts?.[0]?.id;
    if (typeof id !== 'string' || !id) throw new FetchError('no Airthings account for this API client', 'format');
    accountId = id;
  }
  const base = `/accounts/${encodeURIComponent(accountId)}`;
  const pollTtl = Math.max(1000, settings.pollSeconds * 1000 - 500);

  // Airthings allows about 120 calls an hour: the device list is asked for
  // once an hour, the readings once per refresh.
  const d = (await apiGet(`${base}/devices`, SLOW_CACHE_MS)) as { devices?: unknown } | null;
  const sensors: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const s = (await apiGet(`${base}/sensors?unit=metric&pageNumber=${page}`, pollTtl)) as
      | { results?: unknown; hasNext?: unknown }
      | null;
    if (Array.isArray(s?.results)) sensors.push(...s.results);
    if (!s?.hasNext) break;
  }

  return { devices: d?.devices, sensors };
}

// ─── Bluetooth (optional) ────────────────────────────────────────────────────

/** Bluetooth readings older than this are ignored: two missed reads plus a margin. */
export function bluetoothMaxAgeMs(minutes: number): number {
  return (2 * minutes + 10) * 60 * 1000;
}

interface BluetoothReading {
  serialNumber: string;
  recorded: string;
  sensors: unknown[];
}

/** Readings from airthings-ble. Never throws: without them the card just uses the cloud. */
async function fetchBluetooth(settings: PluginSettings): Promise<BluetoothReading[]> {
  const sdk = window.__HS_SDK__;
  if (!settings.bluetoothUrl || !sdk?.pluginFetch) return [];
  try {
    const res = await sdk.pluginFetch(PLUGIN_ID, {
      url: `${settings.bluetoothUrl}/v1/readings?interval=${settings.bluetoothMinutes * 60}`,
      method: 'GET',
      headers: { Accept: 'application/json' },
      cacheTtlMs: 30_000,
    });
    if (!res.ok) return [];
    const j = (await res.json()) as { readings?: unknown };
    if (!Array.isArray(j?.readings)) return [];
    return j.readings.filter(
      (r): r is BluetoothReading =>
        !!r && typeof r === 'object' && typeof (r as BluetoothReading).serialNumber === 'string' &&
        typeof (r as BluetoothReading).recorded === 'string' && Array.isArray((r as BluetoothReading).sensors),
    );
  } catch {
    return [];
  }
}

/**
 * Lays fresh Bluetooth readings over the cloud readings. A Bluetooth reading
 * wins for a device when it is newer; readings Bluetooth cannot give (mold,
 * battery, …) keep their cloud value.
 */
export function mergeBluetooth(cloud: CloudData, bt: BluetoothReading[], now: number, maxAgeMs = bluetoothMaxAgeMs(DEFAULT_BLUETOOTH_MINUTES)): CloudData {
  const fresh = new Map<string, { at: number; r: BluetoothReading }>();
  for (const r of bt) {
    const at = toEpochMs(r.recorded);
    if (at != null && now - at <= maxAgeMs) fresh.set(r.serialNumber, { at, r });
  }
  if (!fresh.size) return cloud;

  const seen = new Set<string>();
  const sensors = cloud.sensors.map((raw) => {
    const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const serial = typeof s.serialNumber === 'string' ? s.serialNumber : '';
    const f = fresh.get(serial);
    if (!f) return raw;
    seen.add(serial);
    const cloudAt = toEpochMs(s.recorded);
    if (cloudAt != null && cloudAt >= f.at) return raw;
    const byType = new Map<unknown, unknown>();
    for (const x of Array.isArray(s.sensors) ? s.sensors : []) byType.set((x as { sensorType?: unknown })?.sensorType, x);
    for (const x of f.r.sensors) byType.set((x as { sensorType?: unknown })?.sensorType, x);
    return { ...s, recorded: f.r.recorded, sensors: [...byType.values()] };
  });
  for (const [serial, f] of fresh) {
    if (!seen.has(serial)) sensors.push({ serialNumber: serial, recorded: f.r.recorded, sensors: f.r.sensors });
  }
  return { devices: cloud.devices, sensors };
}

async function doFetch(settings: PluginSettings): Promise<Snapshot> {
  const btPromise = fetchBluetooth(settings);
  let cloud: CloudData;
  try {
    cloud = await fetchCloud(settings);
    lastCloud = cloud;
  } catch (e) {
    // Cloud down or rate limited: fresh Bluetooth readings on top of the last
    // good cloud answer still beat an error. A sign-in problem is always shown.
    const bt = await btPromise;
    if (!lastCloud || !bt.length || (e instanceof FetchError && e.kind === 'auth')) throw e;
    cloud = lastCloud;
  }
  const merged = mergeBluetooth(cloud, await btPromise, Date.now(), bluetoothMaxAgeMs(settings.bluetoothMinutes));

  let devices: Device[];
  try {
    devices = normalizeSnapshot(merged);
  } catch (e) {
    throw new FetchError(e instanceof Error ? e.message : 'unexpected response', 'format');
  }
  return { at: Date.now(), devices };
}

/**
 * Returns a snapshot no older than `maxAgeMs`, sharing one in-flight request
 * between every caller (display modules + state provider).
 */
export async function getSnapshot(settings: PluginSettings, maxAgeMs: number): Promise<Snapshot> {
  if (last && Date.now() - last.at < maxAgeMs) return last;
  if (inflight) return inflight;
  const p = doFetch(settings);
  inflight = p;
  try {
    const snap = await p;
    last = snap;
    return snap;
  } finally {
    if (inflight === p) inflight = null;
  }
}
