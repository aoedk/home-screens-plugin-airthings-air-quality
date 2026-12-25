import React from 'react';
import type {
  PluginComponentProps,
  StateProviderProps,
  SearchStateKeys,
  StateKeyDescriptor,
} from './hs-plugin';
import { hostFrameStyle } from './host-style';
import { tr, formatDuration, formatWhen, formatValue } from './i18n';
import {
  PLUGIN_ID,
  FetchError,
  type Device,
  type DeviceLevel,
  type Reading,
  type ReadingType,
  decimalsOf,
  displayValue,
  hostUnits,
  stateValue,
  DEFAULT_READINGS,
  READING_TYPES,
  STATIC_STATE_KEYS,
  LOW_BATTERY_PCT,
  computeState,
  getSettings,
  getSnapshot,
  isStale,
  lastSnapshot,
  overallLevel,
  parseNameList,
  readSettings,
  selectDevices,
  sortDevices,
  summarize,
  deviceStateKey,
  unitOf,
} from './airthings';

// ─── Colors (same palette as the UniFi plugin) ───────────────────────────────

const COLOR: Record<DeviceLevel | 'warn', string> = {
  good: '#22c55e',
  fair: '#f59e0b',
  poor: '#ef4444',
  unknown: '#9ca3af',
  warn: '#f59e0b',
};

// ─── Icon (simple line drawing, sized in em) ─────────────────────────────────

function AirIcon({ color }: { color: string }) {
  return (
    <svg
      width="1.25em"
      height="1.25em"
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flex: '0 0 auto' }}
      aria-hidden
    >
      <path d="M3 8h11a3 3 0 1 0-3-3" />
      <path d="M3 12h15a3 3 0 1 1-3 3" />
      <path d="M3 16h7" />
    </svg>
  );
}

// ─── Polling hook ────────────────────────────────────────────────────────────

interface LiveData {
  devices: Device[] | null;
  lastOk: number | null;
  error: FetchError | null;
  now: number;
  pollSeconds: number;
  staleMinutes: number;
}

function useLiveDevices(): LiveData {
  const { pollSeconds, staleMinutes, bluetoothUrl, bluetoothMinutes } = getSettings();
  const initial = lastSnapshot();
  const [state, setState] = React.useState<Pick<LiveData, 'devices' | 'lastOk' | 'error'>>({
    devices: initial?.devices ?? null,
    lastOk: initial?.at ?? null,
    error: null,
  });
  const [now, setNow] = React.useState(Date.now());

  React.useEffect(() => {
    let cancelled = false;
    const s = { pollSeconds, staleMinutes, bluetoothUrl, bluetoothMinutes };
    async function poll() {
      try {
        const snap = await getSnapshot(s, pollSeconds * 1000 - 250);
        if (!cancelled) setState({ devices: snap.devices, lastOk: snap.at, error: null });
      } catch (e) {
        if (cancelled) return;
        const err = e instanceof FetchError ? e : new FetchError(String(e), 'network');
        setState((prev) => ({ ...prev, error: err }));
      }
      if (!cancelled) setNow(Date.now());
    }
    poll();
    const id = setInterval(poll, pollSeconds * 1000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [pollSeconds, staleMinutes, bluetoothUrl, bluetoothMinutes]);

  // Keep "12 min ago" moving even if nothing else changes.
  React.useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(id);
  }, []);

  return { ...state, now, pollSeconds, staleMinutes };
}

function errorText(err: FetchError): string {
  switch (err.kind) {
    case 'auth':
      return tr('errAuth');
    case 'rateLimit':
      return tr('errRateLimit');
    case 'upstream':
      return tr('errUpstream', { m: err.message });
    case 'proxy':
      return tr('errProxy', { m: err.message });
    case 'proxyFailed':
      return tr('errProxyFailed');
    case 'format':
      return tr('errFormat', { m: err.message });
    default:
      return tr('errNetwork', { m: err.message });
  }
}

// ─── Display component ───────────────────────────────────────────────────────

function asBool(v: unknown, dflt: boolean): boolean {
  return typeof v === 'boolean' ? v : dflt;
}

function readingList(v: unknown): ReadingType[] {
  if (!Array.isArray(v) || !v.length) return DEFAULT_READINGS;
  return v.filter((x): x is ReadingType => READING_TYPES.includes(x as ReadingType));
}

export default function AirthingsAirQuality({ config, style }: PluginComponentProps) {
  const live = useLiveDevices();

  const title = typeof config.title === 'string' && config.title.trim() ? config.title.trim() : tr('titleDefault');
  const showTitle = asBool(config.showTitle, true);
  const onlyProblems = asBool(config.onlyProblems, false);
  const showAge = asBool(config.showAge, true);
  const showBattery = asBool(config.showBattery, true);
  const compact = asBool(config.compact, false);
  const readings = readingList(config.readings);

  const selected = React.useMemo(
    () => (live.devices ? sortDevices(selectDevices(live.devices, parseNameList(config.hiddenNames))) : null),
    [live.devices, config.hiddenNames],
  );

  const summary = selected ? summarize(selected, live.now, live.staleMinutes) : null;
  const trustworthy = selected != null && !live.error;

  let bannerColor = COLOR.unknown;
  let bannerText = tr('loading');
  if (summary && trustworthy) {
    const overall = overallLevel(summary);
    if (summary.total === 0) {
      bannerText = tr('noDevices');
      bannerColor = COLOR.warn;
    } else if (overall === 'poor') {
      bannerColor = COLOR.poor;
      bannerText = summary.poor.length === 1 ? tr('poorOne') : tr('poorMany', { n: summary.poor.length });
    } else if (overall === 'fair') {
      bannerColor = COLOR.fair;
      bannerText = summary.fair.length === 1 ? tr('fairOne') : tr('fairMany', { n: summary.fair.length });
    } else {
      bannerColor = COLOR.good;
      bannerText = tr('allGood');
    }
  } else if (live.error) {
    bannerColor = COLOR.warn;
    bannerText = tr('unknown');
  }

  // Without a hub the cloud only learns new values when the phone app syncs.
  // Say so plainly instead of presenting old numbers as current.
  const allStale = summary != null && summary.total > 0 && summary.stale.length === summary.total;
  let note: string | null = null;
  if (live.error) note = errorText(live.error);
  else if (allStale) {
    note = summary!.latest ? `${tr('stale', { t: formatWhen(summary!.latest, live.now) })}. ${tr('staleHint')}` : tr('staleHint');
  }

  const visible = selected ? (onlyProblems ? selected.filter((d) => d.level === 'poor' || d.level === 'fair') : selected) : [];

  return (
    <div
      style={{
        ...hostFrameStyle(style),
        display: 'flex',
        flexDirection: 'column',
        gap: compact ? '0.35em' : '0.6em',
        width: '100%',
        height: '100%',
        boxSizing: 'border-box',
        overflow: 'hidden',
      }}
    >
      {showTitle && (
        <div style={{ fontSize: '0.8em', opacity: 0.65, letterSpacing: '0.04em', textTransform: 'uppercase' }}>{title}</div>
      )}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '0.5em',
          padding: compact ? '0.35em 0.6em' : '0.55em 0.8em',
          borderRadius: '0.5em',
          background: bannerColor + '26',
          borderLeft: `0.3em solid ${bannerColor}`,
        }}
      >
        <span
          style={{
            width: '0.7em',
            height: '0.7em',
            borderRadius: '50%',
            background: bannerColor,
            flex: '0 0 auto',
            boxShadow: `0 0 0.6em ${bannerColor}`,
          }}
        />
        <span style={{ fontSize: compact ? '1.1em' : '1.35em', fontWeight: 650 }}>{bannerText}</span>
      </div>

      {note && <div style={{ fontSize: '0.72em', color: COLOR.warn, lineHeight: 1.3 }}>{note}</div>}

      {visible.length > 0 && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: compact ? '0.15em' : '0.45em',
            overflow: 'hidden',
            opacity: trustworthy ? 1 : 0.55,
          }}
        >
          {visible.map((d) => (
            <DeviceRow
              key={d.serial}
              d={d}
              readings={readings}
              now={live.now}
              stale={isStale(d, live.now, live.staleMinutes)}
              showAge={showAge}
              showBattery={showBattery}
              compact={compact}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ReadingCell({ r, compact }: { r: Reading; compact: boolean }) {
  const color = r.level && r.level !== 'good' ? COLOR[r.level] : undefined;
  const units = hostUnits();
  const value = formatValue(displayValue(r.type, r.value, units), decimalsOf(r.type, units));
  const unit = unitOf(r.type, units);
  if (compact) {
    return (
      <span style={{ whiteSpace: 'nowrap', color }}>
        <span style={{ opacity: 0.6 }}>{tr(r.type)} </span>
        <span style={{ fontWeight: 600 }}>{value}</span>
        <span style={{ fontSize: '0.8em', opacity: 0.7 }}> {unit}</span>
      </span>
    );
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', minWidth: '4.2em', lineHeight: 1.15 }}>
      <span style={{ fontSize: '0.65em', opacity: 0.6, whiteSpace: 'nowrap' }}>{tr(r.type)}</span>
      <span style={{ whiteSpace: 'nowrap', color }}>
        <span style={{ fontSize: '1.05em', fontWeight: 650 }}>{value}</span>
        <span style={{ fontSize: '0.65em', opacity: 0.7 }}> {unit}</span>
      </span>
    </div>
  );
}

function DeviceRow({
  d,
  readings,
  now,
  stale,
  showAge,
  showBattery,
  compact,
}: {
  d: Device;
  readings: ReadingType[];
  now: number;
  stale: boolean;
  showAge: boolean;
  showBattery: boolean;
  compact: boolean;
}) {
  const color = COLOR[d.level];
  const shown = d.readings.filter((r) => readings.includes(r.type));
  const age = d.recordedAt ? tr('ago', { d: formatDuration(Math.max(0, now - d.recordedAt)) }) : tr('noReading');
  const batteryLow = showBattery && d.batteryPct != null && d.batteryPct <= LOW_BATTERY_PCT;

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: compact ? '0.1em' : '0.3em',
        padding: compact ? '0.1em 0' : '0.3em 0 0.45em',
        borderBottom: compact ? 'none' : '1px solid rgba(255,255,255,0.07)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.55em' }}>
        <AirIcon color={color} />
        <span style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>
          {d.name}
        </span>
        {batteryLow && (
          <span style={{ fontSize: '0.7em', color: COLOR.warn, whiteSpace: 'nowrap' }}>
            {tr('batteryLow')} {d.batteryPct}%
          </span>
        )}
        {showAge && (
          <span style={{ fontSize: '0.72em', opacity: stale ? 1 : 0.6, color: stale ? COLOR.warn : undefined, whiteSpace: 'nowrap' }}>{age}</span>
        )}
        <span
          style={{
            fontSize: '0.75em',
            fontWeight: 600,
            color,
            border: `1px solid ${color}`,
            borderRadius: '1em',
            padding: '0.1em 0.6em',
            whiteSpace: 'nowrap',
          }}
        >
          {tr(d.level)}
        </span>
      </div>
      {shown.length > 0 && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: compact ? '0.2em 0.8em' : '0.3em 1.1em',
            paddingLeft: '1.8em',
            fontSize: compact ? '0.8em' : '0.95em',
            opacity: stale ? 0.65 : 1,
          }}
        >
          {shown.map((r) => (
            <ReadingCell key={r.type} r={r} compact={compact} />
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Shared-state provider ───────────────────────────────────────────────────
//
// Publishes plugin:airthings-air-quality:<key> so any module can be shown or
// hidden on it (Conditions), e.g. a "Air out the living room" banner that only
// appears while CO₂ is high. Idle while nothing references a key.

export function StateProvider({ demandedKeys, settings }: StateProviderProps) {
  const prevKeys = React.useRef<string[]>([]);
  const outageSince = React.useRef<number | null>(null);
  const s = readSettings(settings);
  const { pollSeconds, staleMinutes, bluetoothUrl, bluetoothMinutes } = s;

  React.useEffect(() => {
    if (demandedKeys.length === 0) return;
    let cancelled = false;
    const sdk = () => window.__HS_SDK__;

    async function poll() {
      try {
        const snap = await getSnapshot({ pollSeconds, staleMinutes, bluetoothUrl, bluetoothMinutes }, pollSeconds * 1000 - 250);
        if (cancelled) return;
        const values = computeState(snap.devices, Date.now(), staleMinutes, hostUnits());
        for (const key of demandedKeys) {
          const v = values[key];
          if (v !== undefined) sdk()?.publishState?.(PLUGIN_ID, key, v);
          // A per-device key whose device or reading vanished: no longer known.
          else if (key.startsWith('device.')) sdk()?.clearState?.(PLUGIN_ID, key);
        }
        if (outageSince.current != null) {
          outageSince.current = null;
          sdk()?.reportProviderHealth?.(PLUGIN_ID, { ok: true });
        }
      } catch (e) {
        if (cancelled) return;
        if (outageSince.current == null) outageSince.current = Date.now();
        const msg = e instanceof FetchError ? errorText(e) : String(e);
        sdk()?.reportProviderHealth?.(PLUGIN_ID, { ok: false, message: msg, since: outageSince.current });
        for (const key of demandedKeys) {
          if (key === 'status') sdk()?.publishState?.(PLUGIN_ID, key, 'problem');
          else sdk()?.clearState?.(PLUGIN_ID, key);
        }
      }
    }

    poll();
    const id = setInterval(poll, pollSeconds * 1000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [demandedKeys, pollSeconds, staleMinutes, bluetoothUrl, bluetoothMinutes]);

  React.useEffect(() => {
    const removed = prevKeys.current.filter((k) => !demandedKeys.includes(k));
    removed.forEach((k) => window.__HS_SDK__?.clearState?.(PLUGIN_ID, k));
    prevKeys.current = demandedKeys;
  }, [demandedKeys]);

  return null;
}

// ─── Condition search (editor only) ──────────────────────────────────────────

const PREFIX = `plugin:${PLUGIN_ID}:`;

// Condition values are shown as the plain English values the plugin
// publishes (good, true, …), the same in every language, so a condition reads
// exactly like the value it compares against and like the README.
const option = (value: string) => ({ value, label: value });

function levelOptions() {
  return ['good', 'fair', 'poor'].map(option);
}

function staticDescriptors(): StateKeyDescriptor[] {
  const boolOpts = ['true', 'false'].map(option);
  const g = tr('groupSummary');
  const map: Record<(typeof STATIC_STATE_KEYS)[number], StateKeyDescriptor> = {
    status: {
      key: PREFIX + 'status',
      label: tr('keyStatus'),
      group: g,
      valueType: 'enum',
      valueOptions: [...levelOptions(), option('problem')],
    },
    any_poor: { key: PREFIX + 'any_poor', label: tr('keyAnyPoor'), group: g, valueType: 'enum', valueOptions: boolOpts },
    poor_count: { key: PREFIX + 'poor_count', label: tr('keyPoorCount'), group: g, valueType: 'numeric' },
    poor_names: { key: PREFIX + 'poor_names', label: tr('keyPoorNames'), group: g, valueType: 'string' },
    any_stale: { key: PREFIX + 'any_stale', label: tr('keyAnyStale'), group: g, valueType: 'enum', valueOptions: boolOpts },
    latest: { key: PREFIX + 'latest', label: tr('keyLatest'), group: g, valueType: 'string' },
  };
  return STATIC_STATE_KEYS.map((k) => map[k]);
}

export const searchStateKeys: SearchStateKeys = async (query, { limit, settings }) => {
  const q = (query ?? '').trim().toLowerCase();
  let results = staticDescriptors();

  try {
    const s = readSettings(settings);
    const snap = await getSnapshot(s, 30000);
    const group = tr('groupDevices');
    const units = hostUnits();
    for (const d of sortDevices(snap.devices)) {
      results.push({
        key: PREFIX + deviceStateKey(d.serial),
        label: d.name,
        group,
        valueType: 'enum',
        valueOptions: levelOptions(),
        currentValue: d.level,
      });
      for (const r of d.readings) {
        results.push({
          key: PREFIX + deviceStateKey(d.serial, r.type),
          label: `${d.name}: ${tr(r.type)}`,
          unit: unitOf(r.type, units),
          group,
          valueType: 'numeric',
          currentValue: stateValue(r.type, r.value, units),
        });
      }
    }
  } catch {
    // Upstream unavailable: the summary keys still work.
  }

  if (q) {
    results = results.filter((d) => d.key.toLowerCase() === q || d.key.toLowerCase().includes(q) || d.label.toLowerCase().includes(q));
  }
  return results.slice(0, Math.max(1, limit));
};
