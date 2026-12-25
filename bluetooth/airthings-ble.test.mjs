import { describe, it, expect } from 'vitest';
import { createServer, readConfig } from './airthings-ble.mjs';

describe('airthings-ble server', () => {
  const reader = {
    list: () => [{ serialNumber: '2920003127', at: Date.parse('2026-12-25T20:00:00Z'), sensors: [{ sensorType: 'voc', value: 80, unit: 'ppb' }], rssi: -60, address: 'AA' }],
    status: { lastRunAt: '2026-12-25T20:00:05Z', lastError: null, seen: [] },
    intervalMs: 300_000,
    setIntervalMs(ms) {
      if (ms === this.intervalMs) return false;
      this.intervalMs = ms;
      return true;
    },
  };
  async function start() {
    const srv = createServer(reader);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return { srv, base: `http://127.0.0.1:${srv.address().port}` };
  }

  it('serves the readings the plugin expects', async () => {
    const { srv, base } = await start();
    const r = await (await fetch(base + '/v1/readings')).json();
    expect(r.readings).toEqual([{ serialNumber: '2920003127', recorded: '2026-12-25T20:00:00.000Z', sensors: [{ sensorType: 'voc', value: 80, unit: 'ppb' }], rssi: -60 }]);
    const h = await (await fetch(base + '/health')).json();
    expect(h).toMatchObject({ ok: true, lastError: null, readings: [{ serialNumber: '2920003127', rssi: -60 }] });
    expect((await fetch(base + '/v1/readings', { method: 'POST' })).status).toBe(405);
    expect((await fetch(base + '/nope')).status).toBe(404);
    srv.close();
  });

  it('takes the read interval from the plugin, within 5 min to 4 h', async () => {
    const { srv, base } = await start();
    expect((await (await fetch(base + '/v1/readings?interval=3600')).json()).intervalSeconds).toBe(3600);
    expect((await (await fetch(base + '/v1/readings?interval=60')).json()).intervalSeconds).toBe(300);
    expect((await (await fetch(base + '/v1/readings?interval=99999')).json()).intervalSeconds).toBe(14400);
    expect((await (await fetch(base + '/v1/readings?interval=abc')).json()).intervalSeconds).toBe(14400);
    expect((await (await fetch(base + '/health')).json()).intervalSeconds).toBe(14400);
    srv.close();
  });

  it('reads its settings', () => {
    expect(readConfig({})).toEqual({ listenHost: '0.0.0.0', listenPort: 8788, adapter: 'hci0', intervalMs: 300_000 });
    expect(readConfig({ BLE_INTERVAL_SECONDS: '10' }).intervalMs).toBe(60_000);
  });
});
