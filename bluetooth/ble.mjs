// Reads Airthings Wave Plus and Wave Mini directly over Bluetooth LE through
// BlueZ (D-Bus), so readings are fresh even without an Airthings Hub. Used by airthings-ble.mjs.
//
// Every BLE_INTERVAL_SECONDS the reader scans briefly, finds Airthings devices
// by their manufacturer ID (0x0334, first 4 bytes = serial number), connects
// to each one, reads its sensor characteristic and disconnects. No pairing.
//
// Formats (as in Airthings' waveplus-reader and the airthings-ble library):
//   Wave Plus  b42e2a68-…  <4B2Hh5H  version, humidity/2, light, waves,
//                                    radon 24h, radon long-term, temp/100,
//                                    pressure/50, CO₂, VOC, -, -
//   Wave Mini  b42e3b98-…  <2B5HLL   light, -, temp (K×100), pressure/50,
//                                    humidity/100, VOC, -, -, -

export const MANUFACTURER_ID = 0x0334;
const BASE = '-ade7-11e4-89d3-123b93f75cba';
export const WAVE_PLUS_UUID = 'b42e2a68' + BASE;
export const WAVE_MINI_UUID = 'b42e3b98' + BASE;
const NO_VALUE = 0xffff;

function inRange(v, min, max) {
  return Number.isFinite(v) && v >= min && v <= max ? v : null;
}

/** Serial number from the advertised manufacturer data (little-endian uint32). */
export function serialFromManufacturerData(buf) {
  if (!buf || buf.length < 4) return null;
  const n = Buffer.from(buf).readUInt32LE(0);
  return n > 0 ? String(n) : null;
}

/** Decodes a Wave Plus data characteristic into Airthings API sensor entries. */
export function decodeWavePlus(buf) {
  const b = Buffer.from(buf);
  if (b.length < 20 || b[0] !== 1) return null; // only format version 1 is known
  const humidity = inRange(b[1] / 2, 0, 100);
  const rawTemp = b.readUInt16LE(8);
  return compact({
    radonShortTermAvg: inRange(b.readUInt16LE(4), 0, 16383),
    temp: humidity === null || rawTemp === NO_VALUE ? null : inRange(b.readInt16LE(8) / 100, -40, 100),
    humidity,
    pressure: inRange(b.readUInt16LE(10) / 50, 0, 1310),
    co2: inRange(b.readUInt16LE(12), 0, 65534),
    voc: inRange(b.readUInt16LE(14), 0, 65534),
  });
}

/** Decodes a Wave Mini data characteristic into Airthings API sensor entries. */
export function decodeWaveMini(buf) {
  const b = Buffer.from(buf);
  if (b.length < 20) return null;
  const rawPressure = b.readUInt16LE(4);
  return compact({
    temp: inRange(Math.round((b.readUInt16LE(2) / 100 - 273.15) * 100) / 100, -40, 100),
    humidity: inRange(b.readUInt16LE(6) / 100, 0, 100),
    pressure: rawPressure === NO_VALUE ? null : inRange(rawPressure / 50, 0, 1310),
    voc: inRange(b.readUInt16LE(8), 0, 65534),
  });
}

const UNITS = { radonShortTermAvg: 'bq', temp: 'c', humidity: 'pct', pressure: 'hpa', co2: 'ppm', voc: 'ppb' };

function compact(values) {
  const sensors = Object.entries(values)
    .filter(([, v]) => v !== null)
    .map(([sensorType, value]) => ({ sensorType, value, unit: UNITS[sensorType] }));
  return sensors.length ? sensors : null;
}

const DECODERS = { [WAVE_PLUS_UUID]: decodeWavePlus, [WAVE_MINI_UUID]: decodeWaveMini };

// ─── BlueZ over D-Bus ────────────────────────────────────────────────────────

const timeout = (ms, what) =>
  new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000} s`)), ms).unref?.());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, timeout(ms, what)]);
const CALL_TIMEOUT_MS = 30_000;
/** D-Bus errors carry a name (type) and a text; plain errors a message. */
const errText = (e) => (e?.type ? `${e.type}${e.text ? `: ${e.text}` : ''}` : e?.message || String(e));

/** Thin wrapper over BlueZ, so the reader can be tested against a fake. */
export async function openBluez(adapterName) {
  const { systemBus, Variant } = await import('./vendor/dbus-next.mjs');
  const bus = systemBus();
  // A broken bus connection only shows as an 'error' event, and calls on it
  // never settle; so every call also fails as soon as the bus does.
  let failed;
  const broken = new Promise((_, rej) => {
    failed = rej;
  });
  broken.catch(() => {});
  bus.on('error', (e) => failed(e));
  const adapterPath = `/org/bluez/${adapterName}`;
  // A call that gets no answer would otherwise never settle and stop every
  // later read, so each one also gives up after CALL_TIMEOUT_MS.
  const guard = (p, what) => Promise.race([p, broken, timeout(CALL_TIMEOUT_MS, `D-Bus ${what}`)]);
  const iface = async (path, name) => {
    const obj = await guard(bus.getProxyObject('org.bluez', path), `introspect ${path}`);
    const i = obj.getInterface(name);
    return new Proxy(i, {
      get: (t, k) => (typeof t[k] === 'function' ? (...a) => guard(t[k](...a), `${name}.${String(k)}`) : t[k]),
    });
  };
  const unwrap = (props) => Object.fromEntries(Object.entries(props || {}).map(([k, v]) => [k, v?.value]));

  return {
    async objects() {
      const om = await iface('/', 'org.freedesktop.DBus.ObjectManager');
      const all = await om.GetManagedObjects();
      return Object.entries(all).map(([path, ifaces]) => ({
        path,
        device: ifaces['org.bluez.Device1'] ? unwrap(ifaces['org.bluez.Device1']) : null,
        characteristic: ifaces['org.bluez.GattCharacteristic1'] ? unwrap(ifaces['org.bluez.GattCharacteristic1']) : null,
      }));
    },
    async powered() {
      const p = await iface(adapterPath, 'org.freedesktop.DBus.Properties');
      return (await p.Get('org.bluez.Adapter1', 'Powered')).value === true;
    },
    async powerOn() {
      const p = await iface(adapterPath, 'org.freedesktop.DBus.Properties');
      await p.Set('org.bluez.Adapter1', 'Powered', new Variant('b', true));
    },
    async startDiscovery() {
      const a = await iface(adapterPath, 'org.bluez.Adapter1');
      await a.SetDiscoveryFilter({ Transport: new Variant('s', 'le') }).catch(() => {});
      await a.StartDiscovery().catch((e) => {
        if (!/InProgress/.test(e?.type || e?.message || '')) throw e;
      });
    },
    async stopDiscovery() {
      const a = await iface(adapterPath, 'org.bluez.Adapter1');
      await a.StopDiscovery().catch(() => {});
    },
    async connect(path) {
      await (await iface(path, 'org.bluez.Device1')).Connect();
    },
    async disconnect(path) {
      await (await iface(path, 'org.bluez.Device1')).Disconnect().catch(() => {});
    },
    /** RSSI of the device's latest advertisement; BlueZ clears it when discovery stops. */
    async rssi(path) {
      const p = await iface(path, 'org.freedesktop.DBus.Properties');
      return (await p.Get('org.bluez.Device1', 'RSSI').catch(() => null))?.value ?? null;
    },
    async servicesResolved(path) {
      const p = await iface(path, 'org.freedesktop.DBus.Properties');
      return (await p.Get('org.bluez.Device1', 'ServicesResolved')).value === true;
    },
    async read(path) {
      return Buffer.from(await (await iface(path, 'org.bluez.GattCharacteristic1')).ReadValue({}));
    },
    close() {
      bus.disconnect();
    },
  };
}

function airthingsSerial(device) {
  const md = device?.ManufacturerData;
  if (!md) return null;
  const v = md[MANUFACTURER_ID] ?? md[String(MANUFACTURER_ID)];
  return serialFromManufacturerData(v?.value ?? v);
}

export class BleReader {
  /**
   * @param {object} opts
   * @param {() => Promise<object>} opts.open  returns a BlueZ wrapper (see openBluez)
   */
  constructor({ open, intervalMs, scanMs = 10_000, connectMs = 20_000, attempts = 5, retryDelayMs = 2000, log = () => {}, onBluezMissing = () => {} }) {
    this.open = open;
    this.onBluezMissing = onBluezMissing;
    this.attempts = attempts;
    this.retryDelayMs = retryDelayMs;
    this.intervalMs = intervalMs;
    this.scanMs = scanMs;
    this.connectMs = connectMs;
    this.log = log;
    this.readings = new Map(); // serial -> { serialNumber, at, sensors, rssi, address }
    this.status = { lastRunAt: null, lastError: null, seen: [] };
    this.timer = null;
    this.running = null;
  }

  list() {
    return [...this.readings.values()];
  }

  start() {
    this.#schedule(1000);
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  #schedule(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      await this.runOnce();
      this.#schedule(this.intervalMs);
    }, Math.max(0, ms));
    this.timer.unref?.();
  }

  /**
   * Changes how often the monitors are read. The next read moves to the last
   * read plus the new interval (right away if that has passed).
   * @returns true when the interval changed
   */
  setIntervalMs(ms) {
    if (!Number.isFinite(ms) || ms <= 0 || ms === this.intervalMs) return false;
    this.intervalMs = ms;
    if (this.timer && !this.running) this.#schedule((this.lastRunEndAt ?? Date.now()) + ms - Date.now());
    return true;
  }

  async runOnce() {
    if (this.running) return this.running;
    this.running = this.#run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async #run() {
    let bz;
    const seen = [];
    try {
      bz = await this.open();
      if (!(await bz.powered())) {
        await bz.powerOn().catch(() => {});
        await sleep(1000);
        if (!(await bz.powered())) throw new Error('Bluetooth adapter is off (bluetoothctl power on)');
      }
      await bz.startDiscovery();
      await sleep(this.scanMs);
      const objs = await bz.objects(); // while scanning, so RSSI is still known
      await bz.stopDiscovery();

      for (const o of objs) {
        const serial = airthingsSerial(o.device);
        if (!serial) continue;
        const entry = { serialNumber: serial, address: o.device.Address, rssi: o.device.RSSI ?? null, ok: false };
        seen.push(entry);
        try {
          const sensors = await this.#readDevice(bz, o.path);
          this.readings.set(serial, { serialNumber: serial, at: Date.now(), sensors, rssi: entry.rssi, address: entry.address });
          entry.ok = true;
        } catch (e) {
          entry.error = errText(e);
          this.log(`Bluetooth: ${serial} (${entry.address}): ${entry.error}`);
        }
      }
      this.status = { lastRunAt: new Date().toISOString(), lastError: null, seen };
    } catch (e) {
      const msg = errText(e);
      this.status = { lastRunAt: new Date().toISOString(), lastError: msg, seen };
      this.log('Bluetooth:', msg);
      // BlueZ not running (Home Screens' setup masks bluetooth.service) or no
      // adapter: let systemd restart us, which starts bluetooth.service again.
      if (/ServiceUnknown|UnknownObject|ENOENT|ECONNREFUSED/.test(msg)) this.onBluezMissing(msg);
    } finally {
      this.lastRunEndAt = Date.now();
      try {
        bz?.close();
      } catch {
        /* ignore */
      }
    }
  }

  // Battery devices advertise rarely, and BlueZ aborts an LE connect it cannot
  // complete in time ("le-connection-abort-by-local"). So before each attempt,
  // scan until the device has just advertised, then connect right away. Every
  // other attempt keeps scanning during the connect, which some adapters need.
  async #readDevice(bz, devicePath) {
    let lastErr;
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      try {
        await bz.startDiscovery();
        const seenBy = Date.now() + this.scanMs * 1.5;
        while ((await bz.rssi(devicePath)) === null) {
          if (Date.now() > seenBy) throw new Error('not advertising (out of range?)');
          await sleep(200);
        }
        if (attempt % 2 === 1) await bz.stopDiscovery();
        await withTimeout(bz.connect(devicePath), this.connectMs, 'connect');
        await bz.stopDiscovery();
        const until = Date.now() + this.connectMs;
        while (!(await bz.servicesResolved(devicePath))) {
          if (Date.now() > until) throw new Error('services not resolved');
          await sleep(250);
        }
        const objs = await bz.objects();
        const ch = objs.find((o) => o.path.startsWith(devicePath + '/') && DECODERS[o.characteristic?.UUID?.toLowerCase()]);
        if (!ch) throw new Error('no Wave Plus or Wave Mini data characteristic');
        const raw = await withTimeout(bz.read(ch.path), this.connectMs, 'read');
        const sensors = DECODERS[ch.characteristic.UUID.toLowerCase()](raw);
        if (!sensors) throw new Error(`could not decode ${raw.length} bytes`);
        return sensors;
      } catch (e) {
        lastErr = e;
        await bz.stopDiscovery();
        await bz.disconnect(devicePath);
        if (attempt < this.attempts) await sleep(this.retryDelayMs);
        continue;
      } finally {
        await bz.disconnect(devicePath);
      }
    }
    throw this.attempts > 1 ? new Error(`${errText(lastErr)} (after ${this.attempts} attempts)`) : lastErr;
  }
}
