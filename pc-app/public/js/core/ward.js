/**
 * What both screens do to join a ward: read the settings, open the link with
 * every address a ward computer might be at, and show the roads.
 */
import { Link, attachEnvironment, wardAddresses, ROAD_NAMES } from './link.js';

export const store = {
  get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  drop: (k) => { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};

export const inApp = () => !!window.GestureOSAndroid;

/**
 * A link can carry the ward, network, bed and server (the pairing QR does), so
 * a phone that opens it lands connected with nothing to type.
 */
export function wardSettings() {
  const q = new URLSearchParams(location.search);
  for (const k of ['ward', 'net', 'bed', 'server']) if (q.get(k)) store.set(`gestureos:${k}`, q.get(k));
  const net = store.get('gestureos:net', 'auto');
  return {
    ward: store.get('gestureos:ward', ''),
    // In the app there is nothing to choose: every road, always.
    network: inApp() ? 'auto' : (net === 'lan' ? 'ward' : net),
    server: store.get('gestureos:server', ''),
  };
}

export function openLink({ role, ward, network, bed = '', name = '' }) {
  const extra = [store.get('gestureos:server', '')];
  try { extra.push(...JSON.parse(window.GestureOSAndroid?.servers?.() || '[]')); } catch { /* older shell */ }
  const link = new Link({
    role, ward, network, bed, name,
    usb: inApp(),
    servers: wardAddresses({ origin: location.origin, extra }),
  });
  attachEnvironment(link);
  link.start();
  return link;
}

const TONE = { up: 'ok', trying: 'warn', down: 'bad', off: '' };

/** USB · Wi-Fi · Internet as pills, and "Ward X · Wi-Fi" in the header. */
export function paintRoads({ strip, line }, ward, { roads, best }) {
  if (line) line.textContent = `Ward ${ward} · ${best ? ROAD_NAMES[best] : 'Connecting…'}`;
  if (!strip) return;
  for (const name of ['usb', 'wifi', 'internet']) {
    const r = roads[name];
    let el = strip.querySelector(`[data-road="${name}"]`);
    if (!el) {
      el = document.createElement('span');
      el.dataset.road = name;
      strip.append(el);
    }
    // The USB road only exists in the app; a browser shows the two it has.
    el.hidden = !r || (name === 'usb' && r.state === 'off');
    if (el.hidden) continue;
    el.className = `pill ${TONE[r.state] || ''}`;
    el.textContent = `${ROAD_NAMES[name]}${r.state === 'up' ? '' : r.state === 'trying' ? ' · trying' : r.state === 'off' ? ' · off' : ' · down'}`;
    el.title = r.detail || r.state;
  }
}
