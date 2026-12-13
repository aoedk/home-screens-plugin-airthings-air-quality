# Airthings Air Quality – a Home Screens plugin

Shows the indoor air from your Airthings monitors (Wave Plus, Wave Mini, View Plus and others): radon, CO₂, VOC, temperature, humidity and mold risk, each rated good / fair / poor with Airthings' own thresholds. You get a large status line ("The air is good" / "Poor air in 1 room") and one row per room, worst air first, with how old each reading is. Low batteries are flagged.

The plugin also publishes a shared state that any module can be shown or hidden on. For example, a red banner that only appears while radon or CO₂ is high.

Translations: English and Danish (dansk).

## How it works

```
Display ─▶ Home Screens proxy (hub) ─▶ airthings-relay (127.0.0.1:8788) ─▶ Airthings Consumer API (cloud)
                                                │
                                                └─ Bluetooth LE ─▶ Wave Plus / Wave Mini within range of the Pi
```

The Airthings API needs an OAuth login (client credentials, Basic auth with base64 of "id:secret"). The Home Screens proxy can only paste a secret into a header as it is, so it cannot do that login. The bundled relay does it, keeps the token in memory, and returns devices and latest readings in one call.

The relay stores no secrets. It receives the client ID and secret from the Home Screens proxy on every request and only allows reading. It is plain Node.js with no npm install needed (the one D-Bus library it uses for Bluetooth is vendored in `relay/vendor/`), run as a hardened systemd service.

### Without an Airthings Hub

Wave Plus and Wave Mini talk Bluetooth only. Without a hub, Airthings' cloud gets new readings only when the Airthings app on a phone is near the devices and syncs. The plugin therefore shows the age of every reading, dims rooms whose data is older than the "stale" limit (default 3 hours), and says "No update since …" when all rooms are stale. Opening the app at home is enough to refresh.

Radon from the Wave Plus is a short-term average (24 h), so it moves slowly anyway.

### Bluetooth: fresh readings without a hub

If the Pi has Bluetooth (Pi 3, 4, 5, Zero W), the relay can read the devices itself. Every 5 minutes it scans briefly, connects to each Airthings device in range (no pairing), reads its sensors and disconnects. A Bluetooth reading replaces the cloud reading for that device when it is newer. The cloud is still used for room names, mold risk, battery, and devices out of range (about 10 m indoors), and the relay keeps serving Bluetooth readings on top of the last cloud answer if the cloud is down.

Supported over Bluetooth: Wave Plus (radon, CO₂, VOC, temperature, humidity, pressure) and Wave Mini (VOC, temperature, humidity, pressure).

The installer turns this on by itself when it finds a Bluetooth adapter. Bluetooth must be on and the bluetooth service running:

```bash
sudo rfkill unblock bluetooth
sudo systemctl enable --now bluetooth
```

`curl -s http://127.0.0.1:8788/health` shows which devices the last scan found, their signal strength and any errors. Settings in `/etc/airthings-relay.env`: `BLE_ENABLED`, `BLE_INTERVAL_SECONDS` (default 300), `BLE_MAX_AGE_SECONDS` (default 1200), `BLE_ADAPTER` (default hci0).

## 1. Create an Airthings API client

Go to https://consumer-api-doc.airthings.com/dashboard, sign in with your Airthings account, and create an API client. Copy the **Client ID** and **Client Secret**.

## 2. Install the relay on the hub

The relay must run on the Pi that runs the Home Screens server (the hub). It can run next to unifi-relay (that one uses port 8787, this one 8788).

```bash
# from your computer
scp -r relay pi@<pi-ip>:~/airthings-relay

# on the Pi
cd ~/airthings-relay
chmod +x install-relay.sh
sudo ./install-relay.sh
```

To check that it works:

```bash
curl -s -H 'X-Airthings-Client-Id: ID' -H 'X-Airthings-Client-Secret: SECRET' http://127.0.0.1:8788/v1/snapshot
```

You should see your devices and a `sensors` list with readings.

## 3. Install the plugin

In the Home Screens editor, open **Plugins → Browse → Install from file…** and choose `plugin.tar.gz`. Download the latest `plugin.tar.gz` from the [Releases page](https://github.com/aoedk/home-screens-plugin-airthings-air-quality/releases/latest).

1. Paste the Client ID and Client Secret into the plugin's **Secrets**.
2. Drag the **Airthings Air Quality** module onto a screen.
3. Optional: under **Installed → Plugin settings**, change the relay URL, the refresh interval (default 5 min) and the stale limit.

Airthings allows about 120 API calls per hour. The relay caches readings for 60 s and the device list for an hour, so even a 1-minute refresh stays well under the limit.

### Module options

| Option | What it does |
|---|---|
| Title / Show title | Text above the status line |
| Show only rooms with fair or poor air | Hides good rooms. The status line is always shown |
| Readings | Which values to show (where the device has them) |
| Hide devices | Names from the Airthings app, or serial numbers |
| Age / low battery / compact | Appearance |

### Thresholds (Airthings)

| Reading | Good | Fair | Poor |
|---|---|---|---|
| Radon (Bq/m³) | < 100 | 100–149 | ≥ 150 |
| CO₂ (ppm) | < 800 | 800–999 | ≥ 1000 |
| VOC (ppb) | < 250 | 250–1999 | ≥ 2000 |
| Humidity (%) | 30–59 | 25–29, 60–69 | < 25, ≥ 70 |
| Temperature (°C) | 18–25 | otherwise | – |
| Mold risk (0–10) | 0–2 | 3–4 | ≥ 5 |
| PM2.5 / PM1 (µg/m³) | < 10 | 10–24 | ≥ 25 |

## 4. Conditions

| Key | Values |
|---|---|
| `plugin:airthings-air-quality:status` | `good` / `fair` / `poor` / `problem` |
| `plugin:airthings-air-quality:any_poor` | `true` / `false` |
| `plugin:airthings-air-quality:poor_count` | `0`, `1`, `2` … |
| `plugin:airthings-air-quality:poor_names` | e.g. `Kælder, Stue` |
| `plugin:airthings-air-quality:any_stale` | `true` / `false` |
| `plugin:airthings-air-quality:latest` | time of the newest reading (ISO) |
| `plugin:airthings-air-quality:device.<serial>` | `good` / `fair` / `poor` (pick by name in the editor) |
| `plugin:airthings-air-quality:device.<serial>.<reading>` | the value, e.g. `21.4` (pick by name in the editor) |

Example: a Text module with a red background and the text `Poor air: {plugin:airthings-air-quality:poor_names}`, with the condition `any_poor = true`.

If readings cannot be fetched, `status` becomes `problem` and the other keys are cleared.

## Troubleshooting

| Message on the display | Cause |
|---|---|
| "Is airthings-relay running on the Pi, and are the client ID and secret saved in the plugin?" | The relay is not running (`systemctl status airthings-relay`), or a secret is not saved |
| "Airthings rejected the client ID or secret" | Wrong ID/secret, or the API client was deleted |
| "Airthings rate limit reached" | Raise the refresh interval |
| "No update since …" | Normal without a hub or Bluetooth. Open the Airthings app near the devices, or check `/health` for Bluetooth errors |

Relay logs: `journalctl -u airthings-relay -f`

## Development

```bash
npm ci
npm test          # data layer, translations, the relay against a fake Airthings API, and the Bluetooth decoders
npm run vendor:dbus   # rebuild relay/vendor/dbus-next.mjs
npm run build     # dist/bundle.js
npm run dev       # serve for the editor's Developer tab
```

Packaging (the tarball needs one top-level folder):

```bash
npm run build
mkdir -p pkg/airthings-air-quality/dist
cp manifest.json pkg/airthings-air-quality/
cp -r translations pkg/airthings-air-quality/
cp dist/bundle.js pkg/airthings-air-quality/dist/
tar -czf plugin.tar.gz -C pkg airthings-air-quality
```

## License

MIT
