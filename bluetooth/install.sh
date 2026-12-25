#!/usr/bin/env bash
# Installs airthings-ble on a Raspberry Pi near your Airthings monitors.
#
#   sudo ./install.sh
#
# The Pi must have Bluetooth. On a Pi 3/4/5 the built-in Bluetooth shares its
# radio with Wi-Fi, so use an ethernet cable and turn Wi-Fi off
# (sudo nmcli radio wifi off), or use a USB Bluetooth adapter.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo: sudo $0" >&2
  exit 1
fi

NODE="$(command -v node || true)"
if [[ -z "$NODE" ]]; then
  echo "Node.js 18 or newer is needed (Home Screens installs Node 22). Install it with: sudo apt install nodejs" >&2
  exit 1
fi
if ! "$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)'; then
  echo "Node.js 18 or newer is needed (found $("$NODE" -v))." >&2
  exit 1
fi
if [[ ! -e /sys/class/bluetooth/hci0 ]]; then
  echo "Note: no Bluetooth adapter (hci0) found yet. Try: sudo rfkill unblock bluetooth" >&2
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
install -d -m 0755 /opt/airthings-ble /opt/airthings-ble/vendor
install -m 0644 "$HERE/airthings-ble.mjs" "$HERE/ble.mjs" /opt/airthings-ble/
install -m 0644 "$HERE/vendor/dbus-next.mjs" /opt/airthings-ble/vendor/dbus-next.mjs

getent group bluetooth >/dev/null || groupadd --system bluetooth
if ! id airthings-ble >/dev/null 2>&1; then
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin airthings-ble
fi
usermod -aG bluetooth airthings-ble

if [[ ! -f /etc/airthings-ble.env ]]; then
  cat > /etc/airthings-ble.env <<ENV
LISTEN_HOST=0.0.0.0
LISTEN_PORT=8788
BLE_ADAPTER=hci0
BLE_INTERVAL_SECONDS=300
ENV
  chmod 0644 /etc/airthings-ble.env   # contains no secrets
fi

install -m 0644 "$HERE/airthings-ble.service" /etc/systemd/system/airthings-ble.service
systemctl daemon-reload
systemctl enable airthings-ble.service
systemctl restart airthings-ble.service

IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
PORT="$(grep -oP '^LISTEN_PORT=\K.*' /etc/airthings-ble.env || echo 8788)"
echo
echo "Done. The first readings arrive after about a minute:"
echo "  curl -s http://127.0.0.1:${PORT}/health"
echo
echo "In Home Screens, under Installed → Airthings Air Quality → Plugin settings,"
echo "set \"Bluetooth reader\" to:  http://${IP:-<this-pi>}:${PORT}"
echo "(http://127.0.0.1:${PORT} if Home Screens runs on this same Pi.)"
echo
echo "Logs: journalctl -u airthings-ble -f"
