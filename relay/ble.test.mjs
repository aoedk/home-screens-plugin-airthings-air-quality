import { describe, it, expect } from 'vitest';
import {
  BleReader, decodeWaveMini, decodeWavePlus, mergeReadings, serialFromManufacturerData,
  WAVE_MINI_UUID, WAVE_PLUS_UUID, MANUFACTURER_ID,
} from './ble.mjs';

// Wave Plus <4B2Hh5H: version 1, humidity 45.5 %, light, waves, radon 24h 42,
// radon LT 38, 21.37 °C, 1012.5 hPa, CO₂ 650, VOC 120, 2 unused.
function wavePlusBytes({ version = 1, hum = 91, temp = 2137 } = {}) {
  const b = Buffer.alloc(20);
  b.writeUInt8(version, 0); b.writeUInt8(hum, 1); b.writeUInt8(10, 2); b.writeUInt8(0, 3);
  b.writeUInt16LE(42, 4); b.writeUInt16LE(38, 6); b.writeInt16LE(temp, 8);
  b.writeUInt16LE(50625, 10); b.writeUInt16LE(650, 12); b.writeUInt16LE(120, 14);
  return b;
}
// Wave Mini <2B5HLL: light, -, 22.50 °C as K×100, 1000 hPa, 40.25 %, VOC 85.
function waveMiniBytes() {
  const b = Buffer.alloc(20);
  b.writeUInt8(20, 0); b.writeUInt16LE(Math.round((22.5 + 273.15) * 100), 2);
  b.writeUInt16LE(50000, 4); b.writeUInt16LE(4025, 6); b.writeUInt16LE(85, 8);
  return b;
}
const val = (s, t) => s.find((x) => x.sensorType === t)?.value;

describe('decoders', () => {
  it('decodes Wave Plus', () => {
    const s = decodeWavePlus(wavePlusBytes());
    expect(val(s, 'radonShortTermAvg')).toBe(42);
    expect(val(s, 'temp')).toBeCloseTo(21.37);
    expect(val(s, 'humidity')).toBe(45.5);
    expect(val(s, 'pressure')).toBeCloseTo(1012.5);
    expect(val(s, 'co2')).toBe(650);
    expect(val(s, 'voc')).toBe(120);
  });
  it('rejects unknown Wave Plus versions and drops temperature while humidity is missing', () => {
    expect(decodeWavePlus(wavePlusBytes({ version: 2 }))).toBeNull();
    const s = decodeWavePlus(wavePlusBytes({ hum: 255 }));
    expect(val(s, 'humidity')).toBeUndefined();
    expect(val(s, 'temp')).toBeUndefined();
  });
  it('decodes Wave Mini', () => {
    const s = decodeWaveMini(waveMiniBytes());
    expect(val(s, 'temp')).toBeCloseTo(22.5);
    expect(val(s, 'pressure')).toBe(1000);
    expect(val(s, 'humidity')).toBeCloseTo(40.25);
    expect(val(s, 'voc')).toBe(85);
    expect(val(s, 'co2')).toBeUndefined();
  });
  it('reads the serial number from manufacturer data', () => {
    const b = Buffer.alloc(6);
    b.writeUInt32LE(2930012345, 0);
    expect(serialFromManufacturerData(b)).toBe('2930012345');
    expect(serialFromManufacturerData(Buffer.alloc(2))).toBeNull();
  });
});

describe('mergeReadings', () => {
  const now = Date.parse('2026-12-13T19:00:00Z');
  const snap = {
    fetchedAt: 'x',
    devices: [],
    sensors: [
      { serialNumber: 'A', recorded: '2026-12-13T10:00:00', batteryPercentage: 80,
        sensors: [{ sensorType: 'co2', value: 900, unit: 'ppm' }, { sensorType: 'mold', value: 1, unit: 'riskIndex' }] },
      { serialNumber: 'B', recorded: '2026-12-13T18:59:00', sensors: [{ sensorType: 'voc', value: 1, unit: 'ppb' }] },
    ],
  };
  it('uses a newer Bluetooth reading and keeps what Bluetooth cannot read', () => {
    const out = mergeReadings(snap, [
      { serialNumber: 'A', at: now - 60_000, sensors: [{ sensorType: 'co2', value: 600, unit: 'ppm' }] },
      { serialNumber: 'B', at: now - 600_000, sensors: [{ sensorType: 'voc', value: 99, unit: 'ppb' }] }, // older than cloud
      { serialNumber: 'C', at: now - 60_000, sensors: [{ sensorType: 'voc', value: 5, unit: 'ppb' }] },
    ], 1_200_000, now);
    const a = out.sensors.find((s) => s.serialNumber === 'A');
    expect(a.source).toBe('bluetooth');
    expect(a.recorded).toBe('2026-12-13T18:59:00.000Z');
    expect(a.batteryPercentage).toBe(80);
    expect(val(a.sensors, 'co2')).toBe(600);
    expect(val(a.sensors, 'mold')).toBe(1);
    expect(out.sensors.find((s) => s.serialNumber === 'B')).toBe(snap.sensors[1]);
    expect(out.sensors.find((s) => s.serialNumber === 'C').source).toBe('bluetooth');
  });
  it('ignores Bluetooth readings older than the max age', () => {
    expect(mergeReadings(snap, [{ serialNumber: 'A', at: now - 3_600_000, sensors: [] }], 1_200_000, now)).toBe(snap);
  });
});

describe('BleReader', () => {
  function fakeBluez({ failConnect = new Set(), failOnce = new Set(), silent = new Set() } = {}) {
    const md = (serial) => { const b = Buffer.alloc(6); b.writeUInt32LE(serial, 0); return { [MANUFACTURER_ID]: { signature: 'ay', value: b } }; };
    const log = [];
    const objs = [
      { path: '/org/bluez/hci0/dev_1', device: { Address: 'AA', RSSI: -50, ManufacturerData: md(2930000001) } },
      { path: '/org/bluez/hci0/dev_1/service0010/char0011', characteristic: { UUID: WAVE_PLUS_UUID.toUpperCase() } },
      { path: '/org/bluez/hci0/dev_2', device: { Address: 'BB', RSSI: -70, ManufacturerData: md(2920000002) } },
      { path: '/org/bluez/hci0/dev_2/service0010/char0011', characteristic: { UUID: WAVE_MINI_UUID } },
      { path: '/org/bluez/hci0/dev_3', device: { Address: 'CC', ManufacturerData: { 76: Buffer.alloc(4) } } }, // not Airthings
    ];
    return {
      log,
      open: async () => ({
        powered: async () => true,
        startDiscovery: async () => log.push('scan'),
        stopDiscovery: async () => log.push('stop'),
        objects: async () => objs,
        connect: async (p) => { log.push(`connect ${p}`); if (failConnect.has(p)) throw new Error('le-connection-abort-by-local');
          if (failOnce.delete(p)) throw Object.assign(new Error(), { type: 'org.bluez.Error.Failed', text: 'le-connection-abort-by-local' }); },
        disconnect: async (p) => log.push(`disconnect ${p}`),
        servicesResolved: async () => true,
        rssi: async (p) => (silent.has(p) ? null : -60),
        read: async (p) => (p.includes('dev_1') ? wavePlusBytes() : waveMiniBytes()),
        close: () => log.push('close'),
      }),
    };
  }

  it('scans, reads every Airthings device and disconnects', async () => {
    const fb = fakeBluez();
    const r = new BleReader({ open: fb.open, intervalMs: 300_000, scanMs: 1 });
    await r.runOnce();
    const list = r.list();
    expect(list.map((x) => x.serialNumber).sort()).toEqual(['2920000002', '2930000001']);
    expect(val(list.find((x) => x.serialNumber === '2930000001').sensors, 'co2')).toBe(650);
    expect(fb.log.filter((l) => l.startsWith('connect')).length).toBe(2);
    expect(fb.log.filter((l) => l.startsWith('disconnect')).length).toBe(2);
    expect(fb.log.at(-1)).toBe('close');
    expect(r.status.lastError).toBeNull();
  });

  it('keeps going when one device fails, after one retry', async () => {
    const fb = fakeBluez({ failConnect: new Set(['/org/bluez/hci0/dev_1']) });
    const r = new BleReader({ open: fb.open, intervalMs: 300_000, scanMs: 1, attempts: 3, retryDelayMs: 1 });
    await r.runOnce();
    expect(r.list().map((x) => x.serialNumber)).toEqual(['2920000002']);
    expect(fb.log.filter((l) => l === 'connect /org/bluez/hci0/dev_1').length).toBe(3);
    expect(r.status.seen.find((s) => s.address === 'AA')).toMatchObject({ ok: false, error: 'le-connection-abort-by-local (after 3 attempts)' });
  }, 10_000);

  it('succeeds on a later attempt', async () => {
    const fb = fakeBluez({ failOnce: new Set(['/org/bluez/hci0/dev_1']) });
    const r = new BleReader({ open: fb.open, intervalMs: 300_000, scanMs: 1, attempts: 3, retryDelayMs: 1 });
    await r.runOnce();
    expect(r.list().length).toBe(2);
    expect(fb.log.filter((l) => l === 'connect /org/bluez/hci0/dev_1').length).toBe(2);
  });

  it('does not connect to a device that stopped advertising', async () => {
    const fb = fakeBluez({ silent: new Set(['/org/bluez/hci0/dev_2']) });
    const r = new BleReader({ open: fb.open, intervalMs: 300_000, scanMs: 1, attempts: 2, retryDelayMs: 1 });
    await r.runOnce();
    expect(fb.log).not.toContain('connect /org/bluez/hci0/dev_2');
    expect(r.status.seen.find((s) => s.address === 'BB').error).toMatch(/not advertising.*after 2 attempts/);
  });

  it('reports a missing adapter without throwing', async () => {
    const r = new BleReader({ open: async () => { throw new Error('ENOENT'); }, intervalMs: 300_000, scanMs: 1 });
    await r.runOnce();
    expect(r.status.lastError).toBe('ENOENT');
  });
});
