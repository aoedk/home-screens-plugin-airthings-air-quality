# Airthings Air Quality – a Home Screens plugin

Shows the indoor air from your Airthings monitors (Wave Plus, Wave Mini, View Plus and others): radon, CO₂, VOC, temperature, humidity and mold risk, each rated good / fair / poor with Airthings' own thresholds. You get a large status line ("The air is good" / "Poor air in 1 room") and one row per room, worst air first, with how old each reading is. Low batteries are flagged.

The plugin also publishes a shared state that any module can be shown or hidden on. For example, a red banner that only appears while radon or CO₂ is high.

Translations: English and Danish (dansk).

## How it works

```
Display ─▶ Home Screens proxy (hub) ─▶ Airthings Consumer API (cloud)
```

The Airthings API needs an OAuth login (client credentials). Home Screens does that login itself on the hub, with the client ID and secret you save for the plugin, keeps the token there and adds it to every request. Nothing extra has to be installed, and it works the same on a Raspberry Pi and in Docker.

The display never sees the client ID, the secret or the token.

### Without an Airthings Hub

Wave Plus and Wave Mini talk Bluetooth only. Without a hub, Airthings' cloud gets new readings only when the Airthings app on a phone is near the devices and syncs. The plugin therefore shows the age of every reading, dims rooms whose data is older than the "stale" limit (default 3 hours), and says "No update since …" when all rooms are stale. Opening the app at home is enough to refresh.

Radon from the Wave Plus is a short-term average (24 h), so it moves slowly anyway.

## 1. Create an Airthings API client

Go to https://consumer-api-doc.airthings.com/dashboard, sign in with your Airthings account, and create an API client. Copy the **Client ID** and **Client Secret**.

## 2. Install the plugin

In the Home Screens editor, open **Plugins → Browse**, find **Airthings Air Quality** and press **Install**.

1. Paste the Client ID and Client Secret into the plugin's **Secrets**.
2. Press **Connect** in the plugin's connection panel. Home Screens signs in to Airthings and renews the sign-in by itself from then on.
3. Drag the **Airthings Air Quality** module onto a screen.
4. Optional: under **Installed → Plugin settings**, change the refresh interval (default 5 min) and the stale limit.

Airthings allows about 120 API calls per hour. The plugin asks for the device list once an hour and for the readings once per refresh, so even a 1-minute refresh stays well under the limit. A device you add shows under its serial number until the device list is next read.

Upgrading from 1.0: the relay is no longer used. After updating the plugin, press **Connect** once, then remove the relay with `sudo systemctl disable --now airthings-relay && sudo rm -rf /opt/airthings-relay /etc/airthings-relay.env /etc/systemd/system/airthings-relay.service`.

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
| Radon (Bq/m³) | < 100 (2.7 pCi/L) | 100–149 | ≥ 150 (4 pCi/L) |
| CO₂ (ppm) | < 800 | 800–999 | ≥ 1000 |
| VOC (ppb) | < 250 | 250–1999 | ≥ 2000 |
| Humidity (%) | 30–59 | 25–29, 60–69 | < 25, ≥ 70 |
| Temperature (°C) | 18–25 (64–77 °F) | otherwise | – |
| Mold risk (0–10) | 0–2 | 3–4 | ≥ 5 |
| PM2.5 / PM1 (µg/m³) | < 10 | 10–24 | ≥ 25 |

### Units

The card follows the units chosen in Home Screens' settings. With imperial units, radon is shown in pCi/L, temperature in °F and pressure in inHg; the other readings are written the same way everywhere. The ratings do not change.

## 3. Conditions

| Key | Values |
|---|---|
| `plugin:airthings-air-quality:status` | `good` / `fair` / `poor` / `problem` |
| `plugin:airthings-air-quality:any_poor` | `true` / `false` |
| `plugin:airthings-air-quality:poor_count` | `0`, `1`, `2` … |
| `plugin:airthings-air-quality:poor_names` | e.g. `Basement, Living room` |
| `plugin:airthings-air-quality:any_stale` | `true` / `false` |
| `plugin:airthings-air-quality:latest` | time of the newest reading (ISO) |
| `plugin:airthings-air-quality:device.<serial>` | `good` / `fair` / `poor` (pick by name in the editor) |
| `plugin:airthings-air-quality:device.<serial>.<reading>` | the value, e.g. `21.4` (pick by name in the editor) |

The values are the same in every language; the editor shows them as listed here.

Example: a Text module with a red background and the text `Poor air: {plugin:airthings-air-quality:poor_names}`, with the condition `any_poor = true`.

The per-reading values are in the units the card shows, so on a hub set to imperial units a radon condition compares against pCi/L and a temperature condition against °F.

If readings cannot be fetched, `status` becomes `problem` and the other keys are cleared.

## Troubleshooting

| Message on the display | Cause |
|---|---|
| "Not connected to Airthings" | Connect has not been pressed yet, the ID or secret is wrong, or the API client was deleted. Save both secrets and press Connect |
| "Airthings rate limit reached" | Raise the refresh interval |
| "Cannot reach Airthings" | Airthings or the internet connection is down. The plugin tries again on the next refresh |
| "No update since …" | Normal without a hub. Open the Airthings app near the devices |

## Development

```bash
npm ci
npm test          # data layer and translations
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
