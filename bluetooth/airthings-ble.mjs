#!/usr/bin/env node
// airthings-ble: reads Airthings Wave Plus and Wave Mini over Bluetooth on a
// Raspberry Pi and serves the latest readings on the home network, so the
// Home Screens plugin can show fresh values without an Airthings Hub.
//
//   Home Screens hub ──http://<pi>:8788/v1/readings──▶ airthings-ble ──Bluetooth LE──▶ monitors
//
// Every BLE_INTERVAL_SECONDS it scans, connects to each Airthings monitor in
// range (no pairing), reads its sensors and disconnects (see ble.mjs). The
// plugin lays these readings over the cloud's; names, mold risk, battery and
// monitors out of range keep coming from the cloud.
//
// Read-only, no secrets. GET /v1/readings and GET /health only.
//
// Configuration (environment variables, /etc/airthings-ble.env):
//   LISTEN_HOST           default 0.0.0.0 (the hub may run on another machine)
//   LISTEN_PORT           default 8788
//   BLE_ADAPTER           default hci0
//   BLE_INTERVAL_SECONDS  default 300, until the plugin asks for another
//                         interval (GET /v1/readings?interval=<seconds>,
//                         300–14400), which then applies until a restart

import http from 'node:http';
import { BleReader, openBluez } from './ble.mjs';

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

export function readConfig(env = process.env) {
  const n = (v, def, min) => Math.max(min, Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : def);
  return {
    listenHost: (env.LISTEN_HOST || '0.0.0.0').trim(),
    listenPort: n(env.LISTEN_PORT, 8788, 1),
    adapter: (env.BLE_ADAPTER || 'hci0').trim(),
    intervalMs: n(env.BLE_INTERVAL_SECONDS, 300, 60) * 1000,
  };
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

export const MIN_INTERVAL_S = 300;
export const MAX_INTERVAL_S = 4 * 60 * 60;

/** @param {{ list(): object[], status: object, intervalMs: number, setIntervalMs?(ms: number): boolean }} reader */
export function createServer(reader, log = () => {}) {
  return http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://ble.local');
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Only GET is allowed' });
    const readings = reader.list().map(({ serialNumber, at, sensors, rssi }) => ({
      serialNumber,
      recorded: new Date(at).toISOString(),
      sensors,
      rssi: rssi ?? null,
    }));
    if (url.pathname === '/v1/readings') {
      // The plugin's "Bluetooth read interval" setting rides along.
      const asked = Number(url.searchParams.get('interval'));
      if (url.searchParams.has('interval') && Number.isFinite(asked)) {
        const s = Math.min(MAX_INTERVAL_S, Math.max(MIN_INTERVAL_S, Math.round(asked)));
        if (reader.setIntervalMs?.(s * 1000)) log(`Reading every ${s / 60} min (asked by Home Screens)`);
      }
      return sendJson(res, 200, { intervalSeconds: reader.intervalMs / 1000, readings });
    }
    if (url.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        intervalSeconds: reader.intervalMs / 1000,
        ...reader.status,
        readings: readings.map(({ serialNumber, recorded, rssi }) => ({ serialNumber, recorded, rssi })),
      });
    }
    sendJson(res, 404, { error: 'Not found' });
  });
}

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('airthings-ble.mjs');
if (isMain) {
  const cfg = readConfig();
  const reader = new BleReader({
    open: () => openBluez(cfg.adapter),
    intervalMs: cfg.intervalMs,
    log,
    onBluezMissing: () => {
      log('BlueZ is not running; exiting so systemd starts bluetooth.service and restarts us');
      process.exit(1);
    },
  });
  reader.start();
  createServer(reader, log).listen(cfg.listenPort, cfg.listenHost, () => {
    log(`airthings-ble listening on http://${cfg.listenHost}:${cfg.listenPort}, reading ${cfg.adapter} every ${cfg.intervalMs / 1000} s`);
  });
}
