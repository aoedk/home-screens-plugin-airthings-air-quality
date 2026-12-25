import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  normalizeSnapshot,
  rate,
  worstLevel,
  selectDevices,
  sortDevices,
  summarize,
  overallLevel,
  computeState,
  unitOf,
  decimalsOf,
  displayValue,
  hostUnits,
  readSettings,
  getSnapshot,
  toEpochMs,
  deviceStateKey,
  _resetCache,
  FetchError,
  API_URL,
  SLOW_CACHE_MS,
  mergeBluetooth,
  cleanBluetoothUrl,
  bluetoothMaxAgeMs,
} from './airthings';

// Shapes follow the Airthings Consumer API (GET /devices and /sensors?unit=metric),
// as the Home Screens proxy passes them through.
const NOW = Date.parse('2026-12-11T13:00:00Z');
const devices = [
  { serialNumber: '2930000001', name: 'Kælder', type: 'WAVE_PLUS', home: 'Hjem', sensors: ['radonShortTermAvg', 'temp', 'humidity', 'pressure', 'co2', 'voc'] },
  { serialNumber: '2920000002', name: 'Stue', type: 'WAVE_MINI', home: 'Hjem', sensors: ['temp', 'humidity', 'voc', 'mold'] },
  { serialNumber: '2920000003', name: 'Soveværelse', type: 'WAVE_MINI', home: 'Hjem', sensors: ['temp', 'humidity', 'voc', 'mold'] },
  { serialNumber: '2920000004', name: 'Badeværelse', type: 'WAVE_MINI', home: 'Hjem', sensors: ['temp', 'humidity', 'voc', 'mold'] },
];
const sensors = [
  {
    serialNumber: '2930000001',
    recorded: '2026-12-11T12:40:00',
    batteryPercentage: 80,
    sensors: [
      { sensorType: 'radonShortTermAvg', value: 162, unit: 'bq' },
      { sensorType: 'temp', value: 17.2, unit: 'c' },
      { sensorType: 'humidity', value: 55, unit: 'pct' },
      { sensorType: 'pressure', value: 1012.4, unit: 'hpa' },
      { sensorType: 'co2', value: 640, unit: 'ppm' },
      { sensorType: 'voc', value: 90, unit: 'ppb' },
    ],
  },
  {
    serialNumber: '2920000002',
    recorded: '2026-12-11T12:50:00Z',
    batteryPercentage: 100,
    sensors: [
      { sensorType: 'temp', value: 21.4, unit: 'c' },
      { sensorType: 'humidity', value: 42, unit: 'pct' },
      { sensorType: 'voc', value: 120, unit: 'ppb' },
      { sensorType: 'mold', value: 0, unit: 'riskIndex' },
    ],
  },
  {
    serialNumber: '2920000003',
    recorded: '2026-12-10T06:00:00',
    batteryPercentage: 9,
    sensors: [
      { sensorType: 'temp', value: 19.0, unit: 'c' },
      { sensorType: 'humidity', value: 63, unit: 'pct' },
      { sensorType: 'voc', value: 300, unit: 'ppb' },
    ],
  },
  // Badeværelse has never synced: no readings.
];
const payload = { fetchedAt: '2026-12-11T12:59:00Z', devices, sensors };

describe('rating', () => {
  it('uses Airthings thresholds', () => {
    expect(rate('radonShortTermAvg', 99)).toBe('good');
    expect(rate('radonShortTermAvg', 100)).toBe('fair');
    expect(rate('radonShortTermAvg', 150)).toBe('poor');
    expect(rate('co2', 799)).toBe('good');
    expect(rate('co2', 1000)).toBe('poor');
    expect(rate('voc', 250)).toBe('fair');
    expect(rate('humidity', 29)).toBe('fair');
    expect(rate('humidity', 70)).toBe('poor');
    expect(rate('temp', 17.9)).toBe('fair');
    expect(rate('pressure', 1000)).toBeNull();
    expect(worstLevel([])).toBe('unknown');
  });
});

describe('units', () => {
  it('keeps metric labels and values unless the hub is imperial', () => {
    expect(unitOf('radonShortTermAvg')).toBe('Bq/m³');
    expect(unitOf('temp', 'metric')).toBe('°C');
    expect(displayValue('temp', 21.4)).toBe(21.4);
    expect(decimalsOf('temp')).toBe(1);
  });

  it('shows pCi/L, °F and inHg on an imperial hub', () => {
    expect(unitOf('radonShortTermAvg', 'imperial')).toBe('pCi/L');
    expect(displayValue('radonShortTermAvg', 148, 'imperial')).toBeCloseTo(4, 5);
    expect(decimalsOf('radonShortTermAvg', 'imperial')).toBe(1);
    expect(unitOf('temp', 'imperial')).toBe('°F');
    expect(displayValue('temp', 20, 'imperial')).toBe(68);
    expect(unitOf('pressure', 'imperial')).toBe('inHg');
    expect(displayValue('pressure', 1013.25, 'imperial')).toBeCloseTo(29.92, 2);
    expect(decimalsOf('pressure', 'imperial')).toBe(2);
  });

  it('leaves the readings the US writes the same way alone', () => {
    for (const t of ['co2', 'voc', 'pm25', 'pm1', 'humidity', 'mold'] as const) {
      expect(unitOf(t, 'imperial')).toBe(unitOf(t, 'metric'));
      expect(displayValue(t, 42, 'imperial')).toBe(42);
    }
  });

  it('reads the choice from the hub and falls back to metric', () => {
    (globalThis as any).window = { __HS_SDK__: { getHostSettings: () => ({ units: 'imperial' }) } };
    expect(hostUnits()).toBe('imperial');
    (globalThis as any).window = { __HS_SDK__: {} };
    expect(hostUnits()).toBe('metric');
    (globalThis as any).window = {};
    expect(hostUnits()).toBe('metric');
  });
});

describe('normalizeSnapshot', () => {
  const list = normalizeSnapshot(payload);

  it('joins devices with their readings', () => {
    expect(list.map((d) => d.name)).toEqual(['Kælder', 'Stue', 'Soveværelse', 'Badeværelse']);
    const cellar = list[0];
    expect(cellar.model).toBe('WAVE_PLUS');
    expect(cellar.level).toBe('poor'); // radon 162
    expect(cellar.readings[0]).toEqual({ type: 'radonShortTermAvg', value: 162, level: 'poor' });
    expect(cellar.recordedAt).toBe(Date.parse('2026-12-11T12:40:00Z')); // no zone = UTC
    expect(list[1].level).toBe('good');
    expect(list[2].level).toBe('fair');
    expect(list[3]).toMatchObject({ level: 'unknown', readings: [], recordedAt: null });
  });

  it('converts pascal and fahrenheit', () => {
    const [d] = normalizeSnapshot({
      devices: [devices[0]],
      sensors: [{ serialNumber: '2930000001', sensors: [{ sensorType: 'pressure', value: 101240, unit: 'pa' }, { sensorType: 'temp', value: 68, unit: 'f' }] }],
    });
    expect(d.readings.find((r) => r.type === 'pressure')!.value).toBeCloseTo(1012.4);
    expect(d.readings.find((r) => r.type === 'temp')!.value).toBeCloseTo(20);
  });

  it('rejects garbage', () => {
    expect(() => normalizeSnapshot([])).toThrow();
    expect(() => normalizeSnapshot({ devices: [] })).toThrow();
  });

  it('parses timestamps', () => {
    expect(toEpochMs('2026-12-11T12:00:00')).toBe(Date.parse('2026-12-11T12:00:00Z'));
    expect(toEpochMs('2026-12-11T12:00:00+01:00')).toBe(Date.parse('2026-12-11T11:00:00Z'));
    expect(toEpochMs(1765454400)).toBe(1765454400000);
    expect(toEpochMs(null)).toBeNull();
  });
});

describe('selection and summary', () => {
  const list = normalizeSnapshot(payload);

  it('hides by name or serial and sorts worst first', () => {
    expect(selectDevices(list, ['stue', '2920000004']).map((d) => d.name)).toEqual(['Kælder', 'Soveværelse']);
    expect(sortDevices(list).map((d) => d.name)).toEqual(['Kælder', 'Soveværelse', 'Badeværelse', 'Stue']);
  });

  it('summarizes levels, staleness and batteries', () => {
    const s = summarize(list, NOW, 180);
    expect(s.poor.map((d) => d.name)).toEqual(['Kælder']);
    expect(s.fair.map((d) => d.name)).toEqual(['Soveværelse']);
    expect(s.stale.map((d) => d.name)).toEqual(['Soveværelse', 'Badeværelse']);
    expect(s.batteryLow.map((d) => d.name)).toEqual(['Soveværelse']);
    expect(s.latest).toBe(Date.parse('2026-12-11T12:50:00Z'));
    expect(overallLevel(s)).toBe('poor');
  });

  it('computes shared state', () => {
    const st = computeState(list, NOW, 180);
    expect(st).toMatchObject({ status: 'poor', any_poor: 'true', poor_count: '1', poor_names: 'Kælder', any_stale: 'true', latest: '2026-12-11T12:50:00.000Z' });
    expect(st[deviceStateKey('2930000001')]).toBe('poor');
    expect(st['device.2930000001.radonShortTermAvg']).toBe('162');
    expect(st['device.2920000002.temp']).toBe('21.4');
    expect(computeState([], NOW, 180).status).toBe('problem');
  });

  it('publishes radon, temperature and pressure in US units on an imperial hub', () => {
    const st = computeState(list, NOW, 180, 'imperial');
    expect(st['device.2930000001.radonShortTermAvg']).toBe('4.4'); // 162 Bq/m³
    expect(st['device.2930000001.temp']).toBe('63'); // 17.2 °C
    expect(st['device.2930000001.pressure']).toBe('29.9'); // 1012.4 hPa
    expect(st['device.2930000001.co2']).toBe('640');
    // The rating still comes from the metric reading.
    expect(st[deviceStateKey('2930000001')]).toBe('poor');
  });

  it('reads settings with sane limits', () => {
    expect(readSettings({})).toEqual({ pollSeconds: 300, staleMinutes: 180, bluetoothUrl: '', bluetoothMinutes: 5 });
    expect(readSettings({ pollSeconds: 5, staleMinutes: 30, bluetoothUrl: ' http://192.168.6.44:8788/ ', bluetoothMinutes: 999 })).toEqual({
      pollSeconds: 60,
      staleMinutes: 30,
      bluetoothUrl: 'http://192.168.6.44:8788',
      bluetoothMinutes: 240,
    });
    expect(readSettings({ bluetoothMinutes: 2 }).bluetoothMinutes).toBe(5);
  });

  it('accepts only an http(s) Bluetooth address', () => {
    expect(cleanBluetoothUrl('ftp://x')).toBe('');
    expect(cleanBluetoothUrl('192.168.6.44:8788')).toBe('');
    expect(cleanBluetoothUrl('http://home-screens.local:8788')).toBe('http://home-screens.local:8788');
  });
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function sdk(impl: (opts: any) => Promise<Response>) {
  (globalThis as any).window = {
    __HS_SDK__: { pluginFetch: vi.fn((_id: string, opts: any) => impl(opts)), locale: 'da-DK' },
  };
  return (globalThis as any).window.__HS_SDK__.pluginFetch as ReturnType<typeof vi.fn>;
}

/** The three Airthings answers a snapshot is made of. */
function airthings(opts: { url: string }): Response {
  if (opts.url === API_URL + '/accounts') return json({ accounts: [{ id: 'acct 1' }] });
  if (opts.url === API_URL + '/accounts/acct%201/devices') return json({ devices });
  if (opts.url === API_URL + '/accounts/acct%201/sensors?unit=metric&pageNumber=1') {
    return json({ results: sensors.slice(0, 2), hasNext: true, totalPages: 2 });
  }
  if (opts.url === API_URL + '/accounts/acct%201/sensors?unit=metric&pageNumber=2') {
    return json({ results: sensors.slice(2), hasNext: false, totalPages: 2 });
  }
  return json({ error: 'unexpected ' + opts.url }, 404);
}

describe('getSnapshot', () => {
  beforeEach(() => _resetCache());
  const settings = { pollSeconds: 300, staleMinutes: 180, bluetoothUrl: '', bluetoothMinutes: 5 };

  it('asks Airthings for the account, the devices and every page of readings', async () => {
    const f = sdk(async (opts) => airthings(opts));
    const snap = await getSnapshot(settings, 1000);
    expect(snap.devices).toHaveLength(4);
    expect(snap.devices.find((d) => d.name === 'Soveværelse')?.readings).toHaveLength(3);
    const calls = f.mock.calls.map((c) => c[1]);
    expect(calls.map((c) => c.url.slice(API_URL.length))).toEqual([
      '/accounts',
      '/accounts/acct%201/devices',
      '/accounts/acct%201/sensors?unit=metric&pageNumber=1',
      '/accounts/acct%201/sensors?unit=metric&pageNumber=2',
    ]);
    // The hub adds the token itself: the plugin sends no secret of its own.
    for (const c of calls) expect(c.secretInjections).toBeUndefined();
    expect(calls.map((c) => c.cacheTtlMs)).toEqual([SLOW_CACHE_MS, SLOW_CACHE_MS, 299500, 299500]);
  });

  it('asks for the account only once', async () => {
    const f = sdk(async (opts) => airthings(opts));
    await getSnapshot(settings, 0);
    await getSnapshot(settings, 0);
    expect(f.mock.calls.filter((c) => c[1].url === API_URL + '/accounts')).toHaveLength(1);
  });

  it('shows a device that has readings but is not in the device list yet', async () => {
    sdk(async (opts) =>
      opts.url.endsWith('/devices') ? json({ devices: devices.slice(1) }) : airthings(opts),
    );
    const snap = await getSnapshot(settings, 0);
    expect(snap.devices.find((d) => d.serial === '2930000001')?.name).toBe('2930000001');
  });

  it('shares one request between concurrent callers and reuses a fresh snapshot', async () => {
    const f = sdk(async (opts) => airthings(opts));
    await Promise.all([getSnapshot(settings, 1000), getSnapshot(settings, 1000)]);
    await getSnapshot(settings, 60000);
    expect(f).toHaveBeenCalledTimes(4);
  });

  it('classifies errors', async () => {
    const cases: [() => Response, string][] = [
      [() => json({ error: 'auth_expired', message: 'Plugin authentication expired. Reconnect in the module settings.' }, 401), 'auth'],
      [() => json({ error: 'upstream_unavailable', message: "Couldn't renew the sign-in right now." }, 503), 'upstream'],
      [() => json({ message: 'Too Many Requests' }, 429), 'rateLimit'],
      [() => json({ message: 'Internal error' }, 502), 'upstream'],
      [() => json({ error: 'Plugin proxy request failed' }, 500), 'proxyFailed'],
      [() => json({ error: 'Upstream domain not in plugin allowedDomains' }, 403), 'proxy'],
      [() => new Response('<html>', { status: 200 }), 'format'],
      [() => json({ accounts: [] }), 'format'],
    ];
    for (const [res, kind] of cases) {
      _resetCache();
      sdk(async () => res());
      const err = await getSnapshot(settings, 0).catch((e) => e);
      expect(err).toBeInstanceOf(FetchError);
      expect((err as FetchError).kind, kind).toBe(kind);
    }
  });
});

describe('Bluetooth source', () => {
  beforeEach(() => _resetCache());
  const BT = 'http://192.168.6.44:8788';
  const settings = { pollSeconds: 300, staleMinutes: 180, bluetoothUrl: BT, bluetoothMinutes: 60 };
  const READINGS = BT + '/v1/readings?interval=3600';
  const fresh = () => new Date(Date.now() - 60_000).toISOString();

  it('lays newer Bluetooth readings over the cloud and keeps what Bluetooth cannot read', () => {
    const now = Date.parse('2026-12-11T13:00:00Z');
    const out = mergeBluetooth(
      { devices, sensors },
      [
        { serialNumber: '2920000002', recorded: '2026-12-11T12:58:00Z', sensors: [{ sensorType: 'voc', value: 55, unit: 'ppb' }] },
        { serialNumber: '2930000001', recorded: '2026-12-11T12:30:00Z', sensors: [{ sensorType: 'co2', value: 999, unit: 'ppm' }] }, // older than cloud
        { serialNumber: '2920000004', recorded: '2026-12-11T12:59:00Z', sensors: [{ sensorType: 'temp', value: 22, unit: 'c' }] }, // no cloud readings
        { serialNumber: '2920000003', recorded: '2026-12-11T11:00:00Z', sensors: [{ sensorType: 'temp', value: 30, unit: 'c' }] }, // too old
      ],
      now,
    );
    const [plus, stue, sove, bad] = normalizeSnapshot(out);
    expect(stue.readings.find((r) => r.type === 'voc')?.value).toBe(55);
    expect(stue.readings.find((r) => r.type === 'mold')?.value).toBe(0);
    expect(stue.recordedAt).toBe(Date.parse('2026-12-11T12:58:00Z'));
    expect(stue.batteryPct).toBe(100);
    expect(plus.readings.find((r) => r.type === 'co2')?.value).toBe(640);
    expect(sove.readings.find((r) => r.type === 'temp')?.value).toBe(19);
    expect(bad.readings).toHaveLength(1);
  });

  it('fetches the Bluetooth readings beside the cloud', async () => {
    const f = sdk(async (opts) =>
      opts.url === READINGS
        ? json({ readings: [{ serialNumber: '2920000003', recorded: fresh(), sensors: [{ sensorType: 'voc', value: 7, unit: 'ppb' }] }] })
        : airthings(opts),
    );
    const snap = await getSnapshot(settings, 0);
    expect(snap.devices.find((d) => d.name === 'Soveværelse')?.readings.find((r) => r.type === 'voc')?.value).toBe(7);
    expect(f.mock.calls.some((c) => c[1].url === READINGS)).toBe(true);
  });

  it('keeps a reading for two missed reads at the chosen interval', () => {
    const now = Date.parse('2026-12-11T13:00:00Z');
    const r = [{ serialNumber: '2920000003', recorded: '2026-12-11T11:00:00Z', sensors: [{ sensorType: 'temp', value: 30, unit: 'c' }] }];
    const at = (min: number) => normalizeSnapshot(mergeBluetooth({ devices, sensors }, r, now, bluetoothMaxAgeMs(min)))[2].readings.find((x) => x.type === 'temp')?.value;
    expect(at(5)).toBe(19); // 2 h old at a 5-minute interval: ignored
    expect(at(60)).toBe(30); // 2 h old at a 1-hour interval: used
  });

  it('ignores an unreachable Bluetooth source', async () => {
    sdk(async (opts) => (opts.url.startsWith(BT) ? json({ error: 'Plugin proxy request failed' }, 500) : airthings(opts)));
    const snap = await getSnapshot(settings, 0);
    expect(snap.devices).toHaveLength(4);
  });

  it('shows Bluetooth readings on the last cloud answer while the cloud is down, but never hides a sign-in problem', async () => {
    let cloudDown: Response | null = null;
    sdk(async (opts) => {
      if (opts.url === READINGS) {
        return json({ readings: [{ serialNumber: '2920000002', recorded: fresh(), sensors: [{ sensorType: 'voc', value: 11, unit: 'ppb' }] }] });
      }
      return cloudDown ? cloudDown.clone() : airthings(opts);
    });
    await getSnapshot(settings, 0);
    cloudDown = json({ message: 'Internal error' }, 502);
    const snap = await getSnapshot(settings, 0);
    expect(snap.devices.find((d) => d.name === 'Stue')?.readings.find((r) => r.type === 'voc')?.value).toBe(11);
    cloudDown = json({ error: 'auth_expired', message: 'expired' }, 401);
    const err = await getSnapshot(settings, 0).catch((e) => e);
    expect((err as FetchError).kind).toBe('auth');
  });
});
