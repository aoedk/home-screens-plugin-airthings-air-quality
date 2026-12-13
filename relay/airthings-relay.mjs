#!/usr/bin/env node
// airthings-relay: a tiny, dependency-free HTTP relay that lets Home Screens
// read your Airthings devices from the Airthings Consumer API.
//
//   Home Screens proxy ──http://127.0.0.1:8788──▶ airthings-relay ──https──▶ Airthings cloud
//                                                        └──Bluetooth LE──▶ Wave Plus / Wave Mini
//
// Bluetooth (optional, ble.mjs): without an Airthings Hub the cloud only has
// what the phone app last synced. The relay can also read the devices within
// Bluetooth range of the Pi itself; a fresh Bluetooth reading replaces the
// cloud reading for that device, and the cloud stays the source for names,
// mold, battery and devices out of range.
//
// Why: the Airthings API needs an OAuth token from a client-credentials login
// (Basic auth with base64("id:secret")). The Home Screens proxy can only paste
// secrets into headers as they are, so it cannot do that login itself. The
// relay does it, keeps the token in memory, and returns devices + latest
// readings in one call.
//
// What it allows: GET /v1/snapshot only (read-only). It receives the client ID
// and secret from the Home Screens proxy on every request (X-Airthings-Client-Id
// and X-Airthings-Client-Secret) and never writes them anywhere. It listens on
// 127.0.0.1 only by default.
//
// Rate limit: Airthings allows about 120 API calls per hour. The relay caches
// the device list for an hour and the readings for SENSOR_CACHE_SECONDS.
//
// Configuration (environment variables, e.g. /etc/airthings-relay.env):
//   LISTEN_HOST           default 127.0.0.1
//   LISTEN_PORT           default 8788
//   SENSOR_CACHE_SECONDS  default 60
//   AIRTHINGS_AUTH_URL    default https://accounts-api.airthings.com/v1/token
//   AIRTHINGS_API_URL     default https://consumer-api.airthings.com/v1
//   BLE_ENABLED           default false; true reads devices over Bluetooth
//   BLE_ADAPTER           default hci0
//   BLE_INTERVAL_SECONDS  default 300 (how often to read over Bluetooth)
//   BLE_MAX_AGE_SECONDS   default 1200 (older Bluetooth readings are ignored)

import http from 'node:http';
import crypto from 'node:crypto';
import { BleReader, mergeReadings, openBluez } from './ble.mjs';

const UPSTREAM_TIMEOUT_MS = 10_000;
const DEVICE_CACHE_MS = 60 * 60 * 1000;
const MAX_PAGES = 20;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

class UpstreamError extends Error {
  constructor(message, status, kind) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}

// ─── Airthings client (one per client ID/secret pair) ────────────────────────

async function call(url, init) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  } catch (e) {
    throw new UpstreamError(`Cannot reach Airthings: ${e?.cause?.code || e?.message || e}`, 502, 'upstream');
  }
  if (!res.ok) {
    let text = '';
    try {
      text = (await res.text()).slice(0, 200);
    } catch {
      /* ignore */
    }
    const kind = res.status === 401 || res.status === 403 ? 'auth' : res.status === 429 ? 'rateLimit' : 'upstream';
    throw new UpstreamError(`Airthings answered ${res.status}${text ? `: ${text}` : ''}`, res.status === 429 ? 429 : res.status >= 500 ? 502 : res.status, kind);
  }
  return res;
}

class Account {
  constructor(cfg, clientId, clientSecret) {
    this.cfg = cfg;
    this.basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    this.token = null;
    this.accountId = null;
    this.devices = null;
    this.sensors = null;
    this.inflight = null;
    this.lastGood = null;
  }

  async login() {
    if (this.token && this.token.expires - 5 * 60_000 > Date.now()) return this.token.header;
    const res = await call(this.cfg.authUrl, {
      method: 'POST',
      headers: { Authorization: `Basic ${this.basic}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ grant_type: 'client_credentials' }),
    }).catch((e) => {
      // The token endpoint says 400/401 for a wrong ID or secret.
      if (e instanceof UpstreamError && (e.status === 400 || e.kind === 'auth')) {
        throw new UpstreamError('Airthings rejected the client ID or secret', 401, 'auth');
      }
      throw e;
    });
    const t = await res.json();
    if (!t.access_token) throw new UpstreamError('Airthings login returned no token', 502, 'upstream');
    this.token = {
      header: `${t.token_type || 'Bearer'} ${t.access_token}`,
      expires: Date.now() + (Number(t.expires_in) || 3600) * 1000,
    };
    return this.token.header;
  }

  async get(path, retried = false) {
    const auth = await this.login();
    try {
      const res = await call(this.cfg.apiUrl + path, { headers: { Authorization: auth, Accept: 'application/json' } });
      return await res.json();
    } catch (e) {
      // Token revoked or expired early: log in again once.
      if (!retried && e instanceof UpstreamError && e.kind === 'auth') {
        this.token = null;
        return this.get(path, true);
      }
      throw e;
    }
  }

  async snapshot() {
    if (this.inflight) return this.inflight;
    this.inflight = this.#snapshot().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  async #snapshot() {
    const now = Date.now();
    if (!this.accountId) {
      const a = await this.get('/accounts');
      this.accountId = a?.accounts?.[0]?.id;
      if (!this.accountId) throw new UpstreamError('No Airthings account found for this client', 404, 'upstream');
    }
    const base = `/accounts/${encodeURIComponent(this.accountId)}`;

    if (!this.devices || now - this.devices.at > DEVICE_CACHE_MS) {
      const d = await this.get(`${base}/devices`);
      this.devices = { at: now, list: Array.isArray(d?.devices) ? d.devices : [] };
    }

    if (!this.sensors || now - this.sensors.at > this.cfg.sensorCacheMs) {
      const results = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const s = await this.get(`${base}/sensors?unit=metric&pageNumber=${page}`);
        if (Array.isArray(s?.results)) results.push(...s.results);
        if (!s?.hasNext) break;
      }
      this.sensors = { at: now, list: results };
      // A new device shows up in the readings before the cached device list.
      const known = new Set(this.devices.list.map((d) => d.serialNumber));
      if (results.some((r) => !known.has(r.serialNumber))) this.devices = null;
      if (!this.devices) {
        const d = await this.get(`${base}/devices`);
        this.devices = { at: now, list: Array.isArray(d?.devices) ? d.devices : [] };
      }
    }

    this.lastGood = {
      fetchedAt: new Date(this.sensors.at).toISOString(),
      devices: this.devices.list.map(({ serialNumber, name, type, home, sensors }) => ({ serialNumber, name, type, home, sensors })),
      sensors: this.sensors.list,
    };
    return this.lastGood;
  }
}

// ─── server ──────────────────────────────────────────────────────────────────

// Relay-made errors carry "source": "relay" and a "kind" in the body (the Home
// Screens proxy passes body and status through, but not custom headers).
function sendJson(res, status, obj, relayError = false) {
  const body = JSON.stringify(relayError ? { ...obj, source: 'relay' } : obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

export function createRelay(cfg, { ble = null } = {}) {
  const accounts = new Map();

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://relay.local');

    if (url.pathname === '/health') {
      const bluetooth = ble
        ? { ...ble.status, readings: ble.list().map(({ serialNumber, at, rssi }) => ({ serialNumber, at: new Date(at).toISOString(), rssi })) }
        : 'off';
      return sendJson(res, 200, { ok: true, clients: accounts.size, bluetooth });
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Only GET is allowed', kind: 'upstream' }, true);
    if (url.pathname !== '/v1/snapshot') return sendJson(res, 404, { error: 'Path not allowed by airthings-relay', kind: 'upstream' }, true);

    const id = req.headers['x-airthings-client-id'];
    const secret = req.headers['x-airthings-client-secret'];
    if (typeof id !== 'string' || !id.trim() || typeof secret !== 'string' || !secret.trim()) {
      return sendJson(res, 401, { error: 'Missing client ID or secret (are both saved in the plugin?)', kind: 'missing' }, true);
    }

    // Keyed by a hash so the map holds no plain secret as a key.
    const key = crypto.createHash('sha256').update(`${id.trim()}\0${secret.trim()}`).digest('hex');
    let acct = accounts.get(key);
    if (!acct) {
      if (accounts.size >= 8) accounts.clear();
      acct = new Account(cfg, id.trim(), secret.trim());
      accounts.set(key, acct);
    }

    let snap;
    try {
      snap = await acct.snapshot();
    } catch (e) {
      const status = e instanceof UpstreamError ? e.status : 502;
      const kind = e instanceof UpstreamError ? e.kind : 'upstream';
      log(`Airthings error (${kind}):`, e?.message || e);
      if (kind === 'auth') accounts.delete(key);
      // Cloud down or rate limited: Bluetooth readings on top of the last
      // good cloud answer still beat an error.
      if (kind === 'auth' || !ble || !acct.lastGood || !ble.list().length) {
        return sendJson(res, status, { error: e?.message || String(e), kind }, true);
      }
      snap = { ...acct.lastGood, cloudError: e?.message || String(e) };
    }
    sendJson(res, 200, ble ? mergeReadings(snap, ble.list(), cfg.bleMaxAgeMs) : snap);
  });
}

export function readConfig(env = process.env) {
  const listenHost = (env.LISTEN_HOST || '127.0.0.1').trim();
  const listenPort = Number(env.LISTEN_PORT || 8788);
  const sensorCacheSeconds = Number(env.SENSOR_CACHE_SECONDS || 60);
  const seconds = (v, def, min) => Math.max(min, Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : def) * 1000;
  return {
    bleEnabled: /^(1|true|yes|on)$/i.test((env.BLE_ENABLED || '').trim()),
    bleAdapter: (env.BLE_ADAPTER || 'hci0').trim(),
    bleIntervalMs: seconds(env.BLE_INTERVAL_SECONDS, 300, 60),
    bleMaxAgeMs: seconds(env.BLE_MAX_AGE_SECONDS, 1200, 60),
    listenHost,
    listenPort,
    sensorCacheMs: Math.max(30, Number.isFinite(sensorCacheSeconds) ? sensorCacheSeconds : 60) * 1000,
    authUrl: (env.AIRTHINGS_AUTH_URL || 'https://accounts-api.airthings.com/v1/token').trim(),
    apiUrl: (env.AIRTHINGS_API_URL || 'https://consumer-api.airthings.com/v1').trim().replace(/\/+$/, ''),
  };
}

// ─── main ────────────────────────────────────────────────────────────────────

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('airthings-relay.mjs');
if (isMain) {
  const cfg = readConfig();
  let ble = null;
  if (cfg.bleEnabled) {
    ble = new BleReader({ open: () => openBluez(cfg.bleAdapter), intervalMs: cfg.bleIntervalMs, log });
    ble.start();
  }
  createRelay(cfg, { ble }).listen(cfg.listenPort, cfg.listenHost, () => {
    log(`airthings-relay listening on http://${cfg.listenHost}:${cfg.listenPort} → ${cfg.apiUrl}${ble ? `, Bluetooth on ${cfg.bleAdapter} every ${cfg.bleIntervalMs / 1000} s` : ''}`);
  });
}
