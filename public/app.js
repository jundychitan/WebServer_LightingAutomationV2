// Lighting Automation Portal: browser client (no build step, no external resources).
import { matchRanges, relayLabel, relayMatches } from './relay-match.js';
import { METER_FIELDS, METER_ORDER, formatReading } from './meter.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Tiny DOM builder. Text is always set with textContent (device-supplied names are untrusted). */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const SOURCE_LABEL = {
  web: "device's own web page", mqtt: 'MQTT command', schedule: 'device schedule',
  restore: 'power-up restore', modbus: 'changed at the relay board', button: 'device button',
};
const CONFIRM_TIMEOUT_MS = 10_000;

const state = {
  user: null,
  mqtt: false,
  devices: new Map(), // id -> device DTO
  panels: new Map(), // id -> { el, sig, relays: Map<no, {...}> }
  pending: new Map(), // "id:relay" -> { target, timer }
  stream: null,
  historyNext: null,
  schedules: new Map(), // id -> schedule DTO
  schedClock: null, // { timeZone, utcOffset, now, graceS } of the server
  schedFilter: sessionStorage.getItem('schedFilter') || '',
  serverClock: null, // { timeZone, utcOffset, skew: server minus browser clock (ms), syncedAt }
  relayPage: new Map(), // device id -> current page of its relay list (1-based)
  meterOpen: new Set(), // device ids whose energy readings are shown (hidden until the button is pressed)
};

// ---------------------------------------------------------------------------------------------
// API
class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) {
    if (res.status === 401 && url !== '/api/login') showLogin();
    throw new ApiError(res.status, data?.message || `Request failed (${res.status})`);
  }
  return data;
}

// ---------------------------------------------------------------------------------------------
// Feedback
function toast(msg, kind = '') {
  const t = h('div', { class: `toast ${kind}`, text: msg });
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'err' ? 8000 : 4000);
}

function fmtTime(ms) {
  return ms ? new Date(ms).toLocaleString() : '—';
}
/** "45 s", "12 min", "3 h 5 min", "2 d 4 h". */
function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const hrs = Math.floor(m / 60);
  if (hrs < 24) return m % 60 ? `${hrs} h ${m % 60} min` : `${hrs} h`;
  return hrs % 24 ? `${Math.floor(hrs / 24)} d ${hrs % 24} h` : `${Math.floor(hrs / 24)} d`;
}
function fmtAgo(ms) {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}
const offlineReason = {
  'lwt-offline': 'Offline: the device disconnected (Last Will)',
  'no-recent-messages': 'Offline: no messages received recently',
  'never-seen': 'Offline: no live message received yet',
};

// ---------------------------------------------------------------------------------------------
// Session / routing
function showLogin() {
  state.stream?.close();
  state.stream = null;
  state.user = null;
  $('#app-view').hidden = true;
  $('#login-view').hidden = false;
  $('#login-user').focus();
}

async function showApp(user, mqtt) {
  state.user = user;
  state.mqtt = mqtt;
  $('#login-view').hidden = true;
  $('#app-view').hidden = false;
  $('#who').textContent = `${user.username} (${user.role})`;
  $$('[data-admin]').forEach((el) => { el.hidden = user.role !== 'admin'; });
  renderBroker();
  syncClock();
  await loadDevices();
  await loadSchedules();
  openStream();
  route();
}

function route() {
  let view = (location.hash || '#dashboard').slice(1);
  if (!['dashboard', 'history', 'schedules', 'users', 'account'].includes(view)) view = 'dashboard';
  if (view === 'users' && state.user?.role !== 'admin') view = 'dashboard';
  $$('[data-view-panel]').forEach((s) => { s.hidden = s.dataset.viewPanel !== view; });
  $$('.tabs a').forEach((a) => {
    if (a.dataset.view === view) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  if (view === 'history') { loadHistoryOptions(); loadHistory(true); }
  if (view === 'users') loadUsers();
  if (view === 'schedules') loadSchedules();
  document.title = `${view[0].toUpperCase()}${view.slice(1)} · Lighting Automation Portal`;
}

function renderBroker() {
  const el = $('#broker-status');
  el.className = `pill ${state.mqtt ? 'ok' : 'bad'}`;
  el.textContent = state.mqtt ? 'Broker connected' : 'Broker disconnected';
}

// ---------------------------------------------------------------------------------------------
// Live updates
function openStream() {
  state.stream?.close();
  const es = new EventSource('/api/stream');
  state.stream = es;
  let seenHello = false;
  es.onmessage = (m) => {
    const e = JSON.parse(m.data);
    if (e.type === 'hello') {
      state.mqtt = e.mqtt;
      renderBroker();
      if (seenHello) { loadDevices(); loadSchedules(); syncClock(); } // reconnected: resync anything missed
      seenHello = true;
    } else if (e.type === 'mqtt') {
      state.mqtt = e.connected;
      renderBroker();
    } else if (e.type === 'device') {
      upsertDevice(e.device);
    } else if (e.type === 'device-removed') {
      state.devices.delete(e.id);
      renderDiagram();
    } else if (e.type === 'history-event') {
      onLiveHistoryEvent(e.event);
    } else if (e.type === 'relay-event') {
      onLiveHistoryEvent(e.event);
      if (schedulesVisible()) soon('sched-reload', loadSchedules, 800); // a device may have confirmed a scheduled run
    } else if (e.type === 'schedule') {
      state.schedules.set(e.schedule.id, e.schedule);
      onSchedulesChanged();
    } else if (e.type === 'schedule-removed') {
      state.schedules.delete(e.id);
      onSchedulesChanged();
    }
  };
  es.onerror = async () => {
    // EventSource retries by itself; check whether the session expired.
    try { await api('GET', '/api/me'); } catch { /* showLogin handled in api() */ }
  };
}

async function loadDevices() {
  const { devices } = await api('GET', '/api/devices');
  state.devices = new Map(devices.map((d) => [d.id, d]));
  renderDiagram();
}

function upsertDevice(d) {
  const prev = state.devices.get(d.id);
  state.devices.set(d.id, d);
  const panel = state.panels.get(d.id);
  if (!prev || !panel || panel.sig !== panelSig(d)) renderDiagram();
  else updatePanel(d, panel);
  // Confirmation of a pending command?
  for (const r of d.relays) {
    const key = `${d.id}:${r.relayNo}`;
    const p = state.pending.get(key);
    if (p && r.state === p.target) {
      clearTimeout(p.timer);
      state.pending.delete(key);
      updatePanel(d, state.panels.get(d.id));
      announce(`${r.name || `Relay ${r.relayNo}`} on ${d.panelName} is now ${r.state ? 'ON' : 'OFF'}`);
    }
  }
  applySearch();
  renderSummary();
  if (schedulesVisible()) soon('sched-render', renderSchedules, 300); // online/offline notes
}

function announce(msg) {
  const live = $('#search-count');
  // Use a dedicated off-screen region so search counts are not overwritten.
  let region = $('#announcer');
  if (!region) {
    region = h('div', { id: 'announcer', class: 'visually-hidden', 'aria-live': 'polite' });
    live.after(region);
  }
  region.textContent = msg;
}

// ---------------------------------------------------------------------------------------------
// Single-line diagram
const SVG = 'http://www.w3.org/2000/svg';
function contactSymbol() {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 44 28');
  svg.setAttribute('class', 'sym');
  svg.setAttribute('aria-hidden', 'true');
  const mk = (tag, attrs) => {
    const e = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    svg.append(e);
    return e;
  };
  mk('line', { x1: 0, y1: 14, x2: 11, y2: 14, stroke: 'currentColor', 'stroke-width': 3 });
  mk('circle', { cx: 13, cy: 14, r: 2.5, fill: 'currentColor' });
  mk('circle', { cx: 31, cy: 14, r: 2.5, fill: 'currentColor' });
  mk('line', { x1: 33, y1: 14, x2: 44, y2: 14, stroke: 'currentColor', 'stroke-width': 3 });
  const blade = mk('line', { x1: 13, y1: 14, x2: 30, y2: 4, stroke: 'currentColor', 'stroke-width': 3, 'stroke-linecap': 'round' });
  return { svg, blade };
}

const panelSig = (d) => `${d.kind}|${d.location ?? ''}|${d.relays.map((r) => r.relayNo).join(',')}|${state.user?.role}`;
const locationName = (d) => d.location?.trim() || 'Unassigned location';

function renderDiagram() {
  const diagram = $('#diagram');
  const focusedId = document.activeElement?.id;
  diagram.replaceChildren();
  state.panels.clear();

  const groups = new Map();
  for (const d of state.devices.values()) {
    const loc = locationName(d);
    if (!groups.has(loc)) groups.set(loc, []);
    groups.get(loc).push(d);
  }
  const locs = [...groups.keys()].sort((a, b) => a.localeCompare(b));
  locs.forEach((loc, i) => {
    const devs = groups.get(loc).sort((a, b) => a.panelName.localeCompare(b.panelName));
    const headId = `loc-${i}`;
    const section = h('section', { class: 'location', 'aria-labelledby': headId, 'data-location': loc },
      h('div', { class: 'location-head' },
        h('h2', { id: headId, text: loc }),
        h('span', { class: 'muted', text: `${devs.length} panel${devs.length === 1 ? '' : 's'}` })),
      h('div', { class: 'busbar', 'aria-hidden': 'true' }),
      h('div', { class: 'panels' }, devs.map((d) => buildPanel(d))));
    diagram.append(section);
  });
  $('#empty').hidden = state.devices.size > 0;
  applySearch();
  renderSummary();
  if (focusedId) document.getElementById(focusedId)?.focus();
}

function buildPanel(d) {
  const titleId = `panel-${d.id}`;
  const statusPill = h('span', { class: 'pill' });
  const seen = h('span', { class: 'last-seen' });
  const meta = h('div', { class: 'panel-meta' });
  const boards = h('div', { class: 'boards', 'aria-label': 'Relay boards' });
  const actions = h('div', { class: 'panel-actions' });
  const refresh = h('button', {
    class: 'btn small', type: 'button', text: 'Refresh',
    title: 'Ask the device to republish its relay states',
    onclick: () => api('POST', `/api/devices/${d.id}/refresh`).then(() => toast('State refresh requested'), (e) => toast(e.message, 'err')),
  });
  const web = h('a', { class: 'btn small', target: '_blank', rel: 'noopener noreferrer', text: 'Device web UI ↗' });
  actions.append(web, refresh);
  // Server-run schedules of a Tasmota device (controllers run their own).
  const sched = d.kind === 'tasmota' ? h('a', {
    class: 'btn small', href: '#schedules', title: 'Schedules run by the portal for this device',
    onclick: () => setSchedFilter(String(d.id)),
  }) : null;
  if (sched) actions.append(sched);
  // Energy readings stay hidden until asked for; the button appears once the device has sent some.
  const meterBtn = d.kind === 'tasmota' ? h('button', {
    class: 'btn small', type: 'button', hidden: true, 'aria-controls': `meter-${d.id}`,
    onclick: () => {
      if (state.meterOpen.has(d.id)) state.meterOpen.delete(d.id); else state.meterOpen.add(d.id);
      const dev = state.devices.get(d.id);
      if (dev) renderMeter(p, dev);
    },
  }) : null;
  if (meterBtn) actions.append(meterBtn);
  let del = null;
  if (state.user?.role === 'admin' && d.kind === 'tasmota') {
    // Tasmota reports no location, so an admin names the panel and places it (controllers report both).
    actions.append(h('button', { class: 'btn small', type: 'button', text: 'Edit…', title: 'Panel name, location and relay names', onclick: () => editDevice(d.id) }));
  }
  if (state.user?.role === 'admin') {
    del = h('button', { class: 'btn small danger', type: 'button', text: 'Delete…', onclick: () => confirmDelete(d.id) });
    actions.append(del);
  }
  const staleNote = h('p', { class: 'stale-note' });
  // Energy readings (Tasmota power-monitoring devices): shown with the Energy button once the device has sent some.
  const meter = d.kind === 'tasmota' ? h('section', { class: 'meter', id: `meter-${d.id}`, 'aria-label': `Energy readings of ${d.panelName}`, hidden: true }) : null;
  const list = h('ul', { class: 'relays', 'aria-label': `Relays of ${d.panelName}` });
  const relays = new Map();
  for (const r of d.relays) {
    const { svg, blade } = contactSymbol();
    const nameEl = h('span', { class: 'n' });
    const sw = h('button', {
      class: 'switch', type: 'button', role: 'switch', id: `sw-${d.id}-${r.relayNo}`,
      onclick: () => toggleRelay(d.id, r.relayNo),
    }, h('span', { class: 'lbl' }), h('span', { class: 'knob', 'aria-hidden': 'true' }));
    const li = h('li', { class: 'relay' }, svg, h('div', { class: 'relay-name' }, nameEl), sw);
    list.append(li);
    relays.set(r.relayNo, { li, sw, nameEl, blade });
  }
  const panelEl = h('article', { class: 'panel', 'aria-labelledby': titleId },
    h('div', { class: 'panel-head' },
      h('div', { class: 'panel-title' }, h('h3', { id: titleId }), h('span', { class: 'status' }, statusPill, seen)),
      meta, boards, actions),
    staleNote,
    meter,
    list,
    // Relay pages (shown when the panel lists more relays than the smallest page size).
    h('div', { class: 'pager', hidden: true }));
  const wrap = h('div', { class: 'panel-wrap', 'data-device': d.id }, panelEl);
  const p = { el: wrap, panelEl, pager: $('.pager', panelEl), sig: panelSig(d), statusPill, seen, meta, boards, staleNote, meter, meterBtn, del, refresh, web, sched, relays, title: $(`#${titleId}`, panelEl) };
  state.panels.set(d.id, p);
  updatePanel(d, p);
  return wrap;
}

function updatePanel(d, p) {
  const online = d.connectivity.status === 'online';
  p.title.textContent = d.panelName;
  p.panelEl.classList.toggle('offline', !online);
  p.statusPill.className = `pill ${online ? 'ok' : 'bad'}`;
  p.statusPill.textContent = online ? 'Online' : 'Offline';
  p.statusPill.title = online ? 'Device is reporting' : offlineReason[d.connectivity.reason] ?? 'Offline';
  p.seen.textContent = `Last seen ${fmtAgo(d.lastSeenAt)}`;
  p.seen.title = d.lastSeenAt ? `Last message ${fmtTime(d.lastSeenAt)}` : 'No message received yet';
  // Filtered: replaceChildren() would show a null (field not reported yet) as the text "null".
  p.meta.replaceChildren(...[
    d.kind === 'tasmota'
      ? h('span', { class: 'kind', text: `Tasmota${d.fw ? ` ${d.fw}` : ''}${d.model ? ` · ${d.model}` : ''}` }) : null,
    h('span', { text: `${d.kind === 'tasmota' ? 'Topic' : 'ID'} ${d.deviceId}` }),
    // No IP address here: the Device web UI button opens it (its hover text shows the address).
    d.rssi !== null ? h('span', { text: `RSSI ${d.rssi} dBm` }) : null,
  ].filter(Boolean));
  p.boards.replaceChildren(...(d.modulesEnabled ?? []).map((en, i) => {
    if (!en) return null;
    const up = d.modulesOnline?.[i] !== false;
    return h('span', { class: `board${up ? '' : ' down'}`, text: `Board ${i + 1} ${up ? 'OK' : 'not responding'}` });
  }).filter(Boolean));
  p.staleNote.textContent = online ? ''
    : `${offlineReason[d.connectivity.reason] ?? 'Offline'}. Relay states${d.meter ? ' and readings' : ''} shown are the last known.`;
  if (p.meter) renderMeter(p, d);
  if (p.sched) updateSchedLink(p.sched, d);
  p.staleNote.hidden = online;
  p.refresh.disabled = !online;
  // The controller serves its own configuration pages on its LAN address (taken from its heartbeat).
  p.web.hidden = !d.webUrl;
  if (d.webUrl) {
    p.web.href = d.webUrl;
    p.web.title = `Open ${d.panelName}'s own web page (${d.ip})${online ? '' : ' - last known address, the device is offline'}`;
    p.web.setAttribute('aria-label', `Device web UI of ${d.panelName} (opens in a new tab)`);
  }
  if (p.del) {
    p.del.disabled = online;
    p.del.title = online ? 'Only a device that has stopped reporting can be deleted' : 'Remove this device from the portal';
  }
  for (const r of d.relays) {
    const el = p.relays.get(r.relayNo);
    if (!el) continue;
    const name = r.name || `Relay ${r.relayNo}`;
    el.nameEl.textContent = name;
    el.nameEl.dataset.text = name;
    const pend = state.pending.get(`${d.id}:${r.relayNo}`);
    const known = r.state !== null;
    const boardDown = r.boardOnline === false;
    el.li.classList.toggle('on', r.state === true);
    el.blade.setAttribute('y2', r.state ? '14' : '4'); // closed contact = ON
    el.sw.setAttribute('aria-checked', known ? String(r.state) : 'mixed');
    el.sw.classList.toggle('unknown', !known);
    el.sw.classList.toggle('pending', !!pend);
    el.sw.querySelector('.lbl').textContent = pend ? '…' : known ? (r.state ? 'ON' : 'OFF') : '?';
    el.sw.disabled = !online || boardDown;
    const why = !online ? ' (device offline)' : boardDown ? ` (board ${r.board} not responding)` : pend ? ` (switching ${pend.target ? 'ON' : 'OFF'}…)` : '';
    el.sw.setAttribute('aria-label', `${name}, ${d.panelName}: ${known ? (r.state ? 'ON' : 'OFF') : 'state unknown'}${why}`);
  }
}

function renderSummary() {
  let on = 0, total = 0, offline = 0;
  for (const d of state.devices.values()) {
    if (d.connectivity.status !== 'online') offline++;
    for (const r of d.relays) { total++; if (r.state) on++; }
  }
  $('#summary').textContent = state.devices.size
    ? `${state.devices.size} panel${state.devices.size === 1 ? '' : 's'} (${offline} offline) · ${on} of ${total} relays ON`
    : '';
}

async function toggleRelay(id, relayNo) {
  const d = state.devices.get(id);
  const r = d?.relays.find((x) => x.relayNo === relayNo);
  const key = `${id}:${relayNo}`;
  if (!r || state.pending.has(key)) return;
  const target = !r.state;
  const timer = setTimeout(() => {
    state.pending.delete(key);
    const cur = state.devices.get(id);
    if (cur) updatePanel(cur, state.panels.get(id));
    toast(`No confirmation from ${d.panelName} for ${r.name || `relay ${relayNo}`}. The relay board may not have switched.`, 'err');
  }, CONFIRM_TIMEOUT_MS);
  state.pending.set(key, { target, timer });
  updatePanel(d, state.panels.get(id));
  try {
    await api('POST', `/api/devices/${id}/relays/${relayNo}`, { state: target ? 'ON' : 'OFF' });
  } catch (e) {
    clearTimeout(timer);
    state.pending.delete(key);
    const cur = state.devices.get(id);
    if (cur) updatePanel(cur, state.panels.get(id));
    toast(e.message, 'err');
  }
}

// ---------------------------------------------------------------------------------------------
// Relay finder: drill down by Location -> Device -> Relay (name or number), with a whole-word or
// any-part match. The same component drives the dashboard and the history page; the match rule
// itself is shared with the server (relay-match.js).
const UNASSIGNED = 'Unassigned location';

/**
 * @param {object} o
 * @param {string} o.prefix      element id prefix ('f' or 'h'): <prefix>-location, -device, -relay,
 *                               -relay-list, -match, -clear
 * @param {string} o.storageKey  sessionStorage key (the filter is remembered per browser tab)
 * @param {() => Array<{loc: string|null, dev: string, devLabel: string, relayNo: number, relayName: string|null}>} o.entries
 * @param {(filter: object) => void} o.onChange
 */
function makeFinder({ prefix, storageKey, entries, onChange }) {
  const el = (k) => $(`#${prefix}-${k}`);
  const empty = { location: '', device: '', relay: '', match: 'word' };
  let filter = { ...empty };
  try {
    const f = JSON.parse(sessionStorage.getItem(storageKey) || '{}');
    for (const k of Object.keys(empty)) if (typeof f[k] === 'string') filter[k] = f[k];
    if (!['word', 'part'].includes(filter.match)) filter.match = 'word';
  } catch { /* nothing saved */ }

  // Location option values: '' = all, 'L:<name>' = that location, 'L:' = no location recorded.
  const locKey = (loc) => `L:${loc?.trim() ?? ''}`;
  const locLabel = (key) => key.slice(2) || UNASSIGNED;

  function setOptions(select, options) {
    // Rebuild only when the list changed, so an open drop-down is not disturbed by live updates.
    const sig = JSON.stringify(options);
    if (select.dataset.sig === sig) return;
    select.dataset.sig = sig;
    select.replaceChildren(...options.map(([value, label]) => h('option', { value, text: label })));
  }

  function refresh() {
    const all = entries();
    const locs = [...new Set(all.map((e) => locKey(e.loc)))]
      .sort((a, b) => (a === 'L:') - (b === 'L:') || locLabel(a).localeCompare(locLabel(b)));
    if (filter.location && !locs.includes(filter.location)) filter.location = '';
    setOptions(el('location'), [['', `All locations (${locs.length})`], ...locs.map((k) => [k, locLabel(k)])]);
    el('location').value = filter.location;

    const inLoc = all.filter((e) => !filter.location || locKey(e.loc) === filter.location);
    const devs = new Map();
    for (const e of inLoc) {
      const label = `${filter.location ? '' : `${e.loc?.trim() || UNASSIGNED} › `}${e.devLabel}`;
      if (!devs.has(e.dev)) devs.set(e.dev, new Set());
      devs.get(e.dev).add(label);
    }
    if (filter.device && !devs.has(filter.device)) filter.device = '';
    const devOpts = [...devs].map(([dev, labels]) => [dev, [...labels].sort().join(' / ')])
      .sort((a, b) => a[1].localeCompare(b[1]));
    const dupes = new Set(devOpts.map((o) => o[1]).filter((n, i, a) => a.indexOf(n) !== i));
    setOptions(el('device'), [['', `All devices (${devOpts.length})`],
      ...devOpts.map(([dev, label]) => [dev, dupes.has(label) ? `${label} (#${dev})` : label])]);
    el('device').value = filter.device;

    const names = new Set(inLoc.filter((e) => !filter.device || e.dev === filter.device)
      .map((e) => relayLabel(e.relayName, e.relayNo)));
    setOptions(el('relay-list'), [...names].sort((a, b) => a.localeCompare(b)).map((n) => [n, '']));
    if (el('relay').value !== filter.relay) el('relay').value = filter.relay;
    el('match').value = filter.match;
    el('clear').disabled = !filter.location && !filter.device && !filter.relay.trim();
  }

  function set(patch) {
    filter = { ...filter, ...patch };
    try { sessionStorage.setItem(storageKey, JSON.stringify(filter)); } catch { /* private mode */ }
    refresh();
    onChange(filter);
  }

  el('location').addEventListener('change', (e) => set({ location: e.target.value, device: '' }));
  el('device').addEventListener('change', (e) => {
    // Picking a device first also narrows the location to its block (when it has only one).
    const locs = new Set(entries().filter((x) => x.dev === e.target.value).map((x) => locKey(x.loc)));
    set({ device: e.target.value, ...(e.target.value && locs.size === 1 ? { location: [...locs][0] } : {}) });
  });
  el('relay').addEventListener('input', (e) => set({ relay: e.target.value }));
  el('relay').addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && e.target.value) { e.preventDefault(); set({ relay: '' }); }
  });
  el('match').addEventListener('change', (e) => set({ match: e.target.value }));
  el('clear').addEventListener('click', () => { set({ location: '', device: '', relay: '' }); el('location').focus(); });

  return {
    get filter() { return filter; },
    refresh,
    /** Does a relay row pass the finder? */
    matches(loc, dev, relayNo, relayName) {
      return (!filter.location || locKey(loc) === filter.location)
        && (!filter.device || dev === filter.device)
        && relayMatches(relayName, relayNo, filter.relay, filter.match);
    },
    get active() { return !!(filter.location || filter.device || filter.relay.trim()); },
    /** Location for the server: { location } or { unassigned: true } or {}. */
    locationParam() {
      if (!filter.location) return {};
      return filter.location === 'L:' ? { unassigned: true } : { location: filter.location.slice(2) };
    },
  };
}

/** Show `text` in `el`, with the parts matching the current relay search marked. */
function showMatches(el, text, filter) {
  const ranges = filter ? matchRanges(text, filter.relay, filter.match) : [];
  if (!ranges.length) { el.textContent = text; return; }
  const parts = [];
  let at = 0;
  for (const [a, b] of ranges) {
    parts.push(text.slice(at, a), h('mark', { text: text.slice(a, b) }));
    at = b;
  }
  parts.push(text.slice(at));
  el.replaceChildren(...parts);
}

const dashFinder = makeFinder({
  prefix: 'f',
  storageKey: 'relayFilter',
  entries: () => [...state.devices.values()].flatMap((d) => d.relays.map((r) => ({
    loc: d.location, dev: String(d.id), devLabel: d.panelName, relayNo: r.relayNo, relayName: r.name,
  }))),
  onChange: () => { state.relayPage.clear(); applySearch(); }, // a new search starts on page 1 of every panel
});

// ---------------------------------------------------------------------------------------------
// Relay pages, per panel. The page size is remembered per device in this browser; the page itself
// is kept while the dashboard is open and reset to 1 when the search changes.
const PAGE_SIZES = [8, 16, 32];
const pageSizeKey = (d) => `relayPageSize:${d.deviceId}`;
function pageSizeOf(d) {
  const v = localStorage.getItem(pageSizeKey(d));
  return v === 'all' ? Infinity : PAGE_SIZES.includes(Number(v)) ? Number(v) : PAGE_SIZES[0];
}

/** Shows one page of `items` (the relays that pass the search) and renders the panel's pager. */
function paginate(id, d, p, items, searching) {
  const size = pageSizeOf(d);
  const pages = Math.max(1, Math.ceil(items.length / size));
  const page = Math.min(Math.max(1, state.relayPage.get(id) ?? 1), pages);
  if (page !== 1) state.relayPage.set(id, page); else state.relayPage.delete(id);
  const from = size === Infinity ? 0 : (page - 1) * size; // (0 × Infinity would be NaN)
  items.forEach((li, i) => { li.hidden = i < from || i >= from + size; });

  const pager = p.pager;
  pager.hidden = items.length <= PAGE_SIZES[0];
  if (pager.hidden) return;
  const what = searching ? 'Matching relays' : 'Relays';
  // Built once per panel; afterwards only what changed is updated, so an open "Per page" menu stays
  // open and the range text (a live region) is announced when the page changes, not on every device update.
  if (!p.pagerParts) {
    const selId = `pp-${id}`;
    const sel = h('select', { id: selId },
      [...PAGE_SIZES.map((n) => h('option', { value: String(n), text: String(n) })), h('option', { value: 'all', text: 'All' })]);
    sel.addEventListener('change', () => {
      const dev = state.devices.get(id);
      if (!dev) return;
      localStorage.setItem(pageSizeKey(dev), sel.value);
      // Stay on the page that holds the first relay currently shown.
      const n = sel.value === 'all' ? Infinity : Number(sel.value);
      state.relayPage.set(id, Math.floor((p.pagerFrom ?? 0) / n) + 1);
      applySearch();
    });
    p.pagerParts = { range: h('span', { class: 'range', 'aria-live': 'polite' }), nav: h('nav'), sel };
    pager.append(p.pagerParts.range, p.pagerParts.nav,
      h('span', { class: 'per-page' }, h('label', { for: selId, text: 'Per page' }), sel));
  }
  const { range, nav, sel } = p.pagerParts;
  p.pagerFrom = from;
  const rangeText = `${what} ${from + 1}–${Math.min(from + size, items.length)} of ${items.length}`;
  if (range.textContent !== rangeText) range.textContent = rangeText;
  const sizeValue = size === Infinity ? 'all' : String(size);
  if (sel.value !== sizeValue) sel.value = sizeValue;
  const sig = `${page}|${pages}|${what}|${d.panelName}`;
  if (nav.dataset.sig === sig) return;
  nav.dataset.sig = sig;
  nav.setAttribute('aria-label', `${what} pages of ${d.panelName}`);
  // Keep keyboard focus on the same control when the page buttons are rebuilt.
  const focusKey = nav.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const go = (n) => { state.relayPage.set(id, n); applySearch(); };
  const btn = (text, key, n, attrs = {}) => h('button', {
    class: 'pg', type: 'button', text, 'data-key': key, disabled: n < 1 || n > pages || undefined, onclick: () => go(n), ...attrs,
  });
  nav.replaceChildren(
    btn('‹', 'prev', page - 1, { 'aria-label': 'Previous page' }),
    ...pageNumbers(page, pages).map((n) => (n === null ? h('span', { class: 'gap', text: '…', 'aria-hidden': 'true' })
      : btn(String(n), `p${n}`, n, { 'aria-label': `Page ${n}`, 'aria-current': n === page ? 'page' : undefined }))),
    btn('›', 'next', page + 1, { 'aria-label': 'Next page' }));
  if (focusKey) {
    const el = $(`[data-key="${focusKey}"]`, nav);
    (el && !el.disabled ? el : $('[aria-current="page"]', nav))?.focus();
  }
}

/** Page numbers to show, with null for a gap: all of them up to 7 pages, else 1 … around the current … last. */
function pageNumbers(page, pages) {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const set = new Set([1, pages, page - 1, page, page + 1].filter((n) => n >= 1 && n <= pages));
  const sorted = [...set].sort((a, b) => a - b);
  const out = [];
  sorted.forEach((n, i) => { if (i && n - sorted[i - 1] > 1) out.push(null); out.push(n); });
  return out;
}

function applySearch() {
  dashFinder.refresh();
  const f = dashFinder.filter;
  const hasText = !!f.relay.trim();
  let matches = 0;
  let total = 0;
  for (const [id, p] of state.panels) {
    const d = state.devices.get(id);
    if (!d) continue;
    let visible = 0;
    const shown = []; // relays passing the search, in order: these are paged
    for (const r of d.relays) {
      total++;
      const el = p.relays.get(r.relayNo);
      const ok = dashFinder.matches(d.location, String(id), r.relayNo, r.name);
      el.li.classList.toggle('match', ok && hasText);
      showMatches(el.nameEl, el.nameEl.dataset.text ?? el.nameEl.textContent, ok && hasText ? f : null);
      if (ok) { visible++; shown.push(el.li); } else el.li.hidden = true;
    }
    paginate(id, d, p, shown, dashFinder.active);
    // A chosen device stays visible even with no matching relay, so the "no match" is obvious.
    p.el.hidden = visible === 0 && !(String(id) === f.device && hasText);
    matches += visible;
  }
  $$('.location').forEach((s) => { s.hidden = !$$('.panel-wrap', s).some((w) => !w.hidden); });
  $('#search-count').textContent = dashFinder.active ? `Showing ${matches} of ${total} relay${total === 1 ? '' : 's'}` : '';
  $('#no-match').hidden = !(dashFinder.active && matches === 0 && state.devices.size > 0);
}

// ---------------------------------------------------------------------------------------------
// Energy readings (Tasmota "ENERGY"): only the fields the device sent, with their units. Old readings
// (older than the device's reporting window, or from a device now offline) are marked stale and dimmed,
// never shown as current.
function renderMeter(p, d) {
  const el = p.meter;
  const m = d.meter;
  const keys = m ? METER_ORDER.filter((k) => typeof m.readings[k] === 'number') : [];
  const open = state.meterOpen.has(d.id);
  const btn = p.meterBtn;
  btn.hidden = keys.length === 0;
  btn.textContent = open ? 'Hide energy' : 'Energy';
  btn.setAttribute('aria-expanded', String(open && keys.length > 0));
  btn.title = open ? 'Hide the energy readings' : 'Show the energy readings (power, voltage, current, energy)';
  el.hidden = keys.length === 0 || !open;
  if (el.hidden) { el.replaceChildren(); return; }
  el.classList.toggle('stale', m.stale);
  const when = m.stale
    ? `Stale: last reading ${fmtAgo(m.receivedAt)}${d.connectivity.status === 'online' ? '' : ' (device offline)'}`
    : `Updated ${fmtAgo(m.receivedAt)}`;
  el.replaceChildren(
    h('div', { class: 'meter-head' },
      h('h4', { text: 'Energy' }),
      h('span', { class: m.stale ? 'tag stale-tag' : 'muted', text: when, title: m.deviceTime ? `Device time ${m.deviceTime}` : null })),
    h('dl', { class: 'readings' }, keys.map((k) => h('div', {
      title: k === 'Total' && m.totalStartTime ? `Counting since ${m.totalStartTime}` : null,
    }, h('dt', { text: METER_FIELDS[k][0] }), h('dd', { text: formatReading(k, m.readings[k]) })))),
  );
}

// Panel name, location and relay names of a Tasmota device (admins).
function editDevice(id) {
  const d = state.devices.get(id);
  if (!d) return;
  const dlg = $('#edit-device');
  $('#edit-title').textContent = `Edit ${d.panelName}`;
  $('#edit-topic').textContent = d.deviceId;
  $('#edit-name').value = d.name ?? '';
  $('#edit-name').placeholder = d.deviceId;
  $('#edit-location').value = d.location ?? '';
  $('#edit-locations').replaceChildren(...[...new Set([...state.devices.values()].map((x) => x.location?.trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b)).map((l) => h('option', { value: l })));
  // One name per relay the device reports; empty = "Relay <n>".
  $('#edit-relays').replaceChildren(...d.relays.map((r) => {
    const id2 = `edit-relay-${r.relayNo}`;
    return h('div', { class: 'edit-relay' },
      h('label', { for: id2, text: `Relay ${r.relayNo}` }),
      h('input', { id: id2, 'data-relay': String(r.relayNo), maxlength: '64', autocomplete: 'off', placeholder: `Relay ${r.relayNo}`, value: r.name ?? '' }));
  }));
  $('#edit-relays-set').hidden = d.relays.length === 0;
  $('#edit-error').textContent = '';
  dlg.returnValue = '';
  dlg.showModal();
  const form = $('form', dlg);
  $('#edit-cancel').onclick = () => dlg.close();
  form.onsubmit = async (e) => {
    e.preventDefault(); // Save (also by pressing Enter)
    try {
      const relays = $$('#edit-relays input').map((i) => ({ relayNo: Number(i.dataset.relay), name: i.value }));
      const r = await api('PATCH', `/api/devices/${id}`, { name: $('#edit-name').value, location: $('#edit-location').value, relays });
      if (r.device) upsertDevice(r.device);
      dlg.close('ok');
      toast('Saved', 'ok');
    } catch (err) {
      $('#edit-error').textContent = err.message;
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Delete device
function confirmDelete(id) {
  const d = state.devices.get(id);
  if (!d) return;
  const dlg = $('#confirm');
  $('#confirm-title').textContent = `Delete ${d.panelName}?`;
  $('#confirm-body').replaceChildren(
    h('p', { text: `Device ${d.deviceId} (${locationName(d)}) has stopped reporting. Deleting it:` }),
    h('ul', {},
      h('li', { text: 'removes the panel and its relays from the dashboard;' }),
      h('li', { text: 'keeps every recorded relay event, so History and CSV reports still include it;' }),
      h('li', { text: 'clears its retained MQTT messages on the broker.' })),
    h('p', { text: 'If the device reports again later, it is enrolled again automatically and its history is reattached.' }),
  );
  dlg.returnValue = '';
  dlg.showModal();
  dlg.addEventListener('close', async function onClose() {
    dlg.removeEventListener('close', onClose);
    if (dlg.returnValue !== 'ok') return;
    try {
      const r = await api('DELETE', `/api/devices/${id}`);
      state.devices.delete(id);
      renderDiagram();
      toast(`${d.panelName} deleted. History kept.${r.retainedCleared ? '' : ' Retained MQTT messages could not be cleared.'}`, 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Server clock in the top bar, on every page: the server's time in the server's timezone (the clock
// schedules run on), whatever the browser's own clock and timezone are. The difference between the two
// clocks is measured on load, on stream reconnect and every 10 minutes; the display ticks locally.
const CLOCK_RESYNC_MS = 10 * 60_000;
const serverNow = () => Date.now() + (state.serverClock?.skew ?? 0);

async function syncClock() {
  try {
    const t0 = Date.now();
    const c = await api('GET', '/api/clock');
    const t1 = Date.now();
    state.serverClock = { timeZone: c.timeZone, utcOffset: c.utcOffset, skew: c.now - (t0 + t1) / 2, syncedAt: t1 };
    renderClock();
  } catch {
    $('#server-clock').classList.add('unsynced'); // keep showing the last known clock
    if (state.serverClock) state.serverClock.syncedAt = Date.now() - CLOCK_RESYNC_MS + 30_000; // retry in 30 s
  }
}

function renderClock() {
  const c = state.serverClock;
  const el = $('#server-clock');
  if (!c || !state.user) { el.hidden = true; return; }
  el.hidden = false;
  el.classList.remove('unsynced');
  const now = serverNow();
  let text;
  try {
    text = new Date(now).toLocaleString([], { timeZone: c.timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  } catch {
    text = new Date(now).toLocaleTimeString();
  }
  const t = $('#server-clock-time');
  t.textContent = text;
  t.dateTime = new Date(now).toISOString();
  $('#server-clock-tz').textContent = c.timeZone;
  const skewS = Math.round(c.skew / 1000);
  el.title = `Server time, ${c.timeZone} (UTC${c.utcOffset}). Schedules run on this clock.`
    + (Math.abs(skewS) >= 5 ? ` This computer's clock is ${Math.abs(skewS)} s ${skewS > 0 ? 'behind' : 'ahead of'} the server.` : '');
}

setInterval(() => {
  if (!state.user) return;
  if (state.serverClock && Date.now() - state.serverClock.syncedAt > CLOCK_RESYNC_MS) syncClock();
  else renderClock();
}, 1000);

// ---------------------------------------------------------------------------------------------
// Schedules: run by the server for Tasmota relays. Times are the server's wall-clock time (its TZ),
// so they are always shown in the server's timezone, whatever the browser's timezone is.
const DAYS = [['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'], ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun']];
const timers = new Map();
function soon(key, fn, ms) {
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(fn, ms));
}
const schedulesVisible = () => !$('#view-schedules').hidden;

async function loadSchedules() {
  try {
    const { schedules, clock } = await api('GET', '/api/schedules');
    state.schedules = new Map(schedules.map((s) => [s.id, s]));
    state.schedClock = clock;
    onSchedulesChanged();
  } catch (e) {
    if (e.status !== 401) toast(e.message, 'err');
  }
}

function onSchedulesChanged() {
  for (const [id, p] of state.panels) {
    const d = state.devices.get(id);
    if (p.sched && d) updateSchedLink(p.sched, d);
  }
  if (schedulesVisible()) renderSchedules();
}

function updateSchedLink(a, d) {
  const n = [...state.schedules.values()].filter((s) => s.devicePk === d.id).length;
  a.textContent = n ? `Schedules (${n})` : 'Schedules';
  a.setAttribute('aria-label', `${a.textContent} for ${d.panelName}`);
}

function setSchedFilter(v) {
  state.schedFilter = v;
  sessionStorage.setItem('schedFilter', v);
}

/** A time in the server's timezone. */
function fmtServer(ms, opts) {
  try {
    return new Date(ms).toLocaleString([], { timeZone: state.schedClock?.timeZone, ...opts });
  } catch {
    return new Date(ms).toLocaleString([], opts);
  }
}
const fmtRun = (ms) => fmtServer(ms, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const fmtClock = (ms) => fmtServer(ms, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function daysText(days) {
  const k = days.join(',');
  if (days.length === 7) return 'Every day';
  if (k === 'mon,tue,wed,thu,fri') return 'Mon–Fri';
  if (k === 'sat,sun') return 'Sat–Sun';
  return DAYS.filter(([c]) => days.includes(c)).map(([, l]) => l).join(', ');
}

/** [text, detail, kind] for the latest run. "Done" only when the device confirmed the change. */
function lastResult(s) {
  if (s.retry) {
    return [`Waiting to send (${fmtRun(s.retry.dueAt)})`, `${s.retry.error}. Retrying until ${fmtClock(s.retry.until)}.`, 'wait'];
  }
  const l = s.last;
  if (!l) return ['Not run yet', '', ''];
  const due = fmtRun(l.dueAt);
  const late = l.at && l.at - l.dueAt > 5000 ? ` Sent ${Math.max(1, Math.round((l.at - l.dueAt) / 60000))} min late.` : '';
  if (l.status === 'sending') return [`Sending (${due})`, '', 'wait'];
  if (l.status === 'failed') return [`Failed (${due})`, l.error ?? '', 'bad'];
  if (l.status === 'missed') return [`Missed (${due})`, l.error ?? '', 'bad'];
  if (l.confirmed) return [`Done (${due})`, `The device switched ${s.action}.${late}`, 'ok'];
  const relay = state.devices.get(s.devicePk)?.relays.find((r) => r.relayNo === s.relayNo);
  if (relay && relay.state === (s.action === 'ON')) {
    return [`Sent (${due})`, `Accepted by the broker; the device reports ${s.action}.${late}`, 'ok'];
  }
  return [`Sent (${due})`, `Accepted by the broker; the device has not confirmed ${s.action}.${late}`, 'wait'];
}

function renderSchedules() {
  const admin = state.user?.role === 'admin';
  // Device filter: Tasmota devices, plus deleted ones that still have schedules.
  const all = [...state.schedules.values()];
  const opts = new Map();
  for (const d of state.devices.values()) if (d.kind === 'tasmota') opts.set(String(d.id), d.panelName);
  for (const s of all) if (!opts.has(String(s.devicePk))) opts.set(String(s.devicePk), `${s.device.panelName}${s.device.deleted ? ' (deleted)' : ''}`);
  const sel = $('#sched-device');
  sel.replaceChildren(h('option', { value: '', text: `All devices (${all.length} schedule${all.length === 1 ? '' : 's'})` }),
    ...[...opts].sort((a, b) => a[1].localeCompare(b[1])).map(([v, t]) => h('option', { value: v, text: t })));
  if (!opts.has(state.schedFilter)) state.schedFilter = '';
  sel.value = state.schedFilter;

  const rows = all.filter((s) => !state.schedFilter || String(s.devicePk) === state.schedFilter)
    .sort((a, b) => a.device.panelName.localeCompare(b.device.panelName) || a.relayNo - b.relayNo || a.time.localeCompare(b.time));
  $('#sched-body').replaceChildren(...rows.map((s) => {
    const d = state.devices.get(s.devicePk);
    const name = d?.panelName ?? s.device.panelName;
    const relay = d?.relays.find((r) => r.relayNo === s.relayNo);
    const relayName = relay?.name || s.relayName;
    const warn = s.device.deleted ? 'Device deleted: runs will fail until it reports again'
      : d && d.connectivity.status !== 'online' ? 'Device offline' : null;
    const [res, detail, kind] = lastResult(s);
    const enabled = admin
      ? h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(s.enabled),
        'aria-label': `Enabled: ${s.label || `${relayName} ${s.action} at ${s.time}`}`,
        onclick: (e) => toggleSchedule(s, e.currentTarget) }, h('span', { class: 'knob' }), h('span', { class: 'lbl', text: s.enabled ? 'ON' : 'OFF' }))
      : h('span', { text: s.enabled ? 'Yes' : 'No' });
    return h('tr', { class: s.enabled ? '' : 'sched-off' },
      h('td', {},
        h('strong', { text: `${name} · ${relayName}` }),
        h('span', { class: 'sub', text: [s.label, s.device.location ?? d?.location].filter(Boolean).join(' · ') || null }),
        warn ? h('span', { class: 'sub result-bad', text: warn }) : null),
      h('td', {}, h('span', { class: `action-tag${s.action === 'ON' ? ' on' : ''}`, text: s.action })),
      h('td', {}, h('strong', { text: s.time }), h('span', { class: 'sub', text: daysText(s.days) })),
      h('td', { text: s.nextRunAt ? fmtRun(s.nextRunAt) : '—' }),
      h('td', {}, h('span', { class: kind ? `result-${kind}` : '', text: res }), detail ? h('span', { class: 'sub', text: detail }) : null),
      h('td', {}, enabled),
      admin ? h('td', {}, h('div', { class: 'panel-actions' },
        h('button', { class: 'btn small', type: 'button', text: 'Edit…', onclick: () => scheduleDialog(s) }),
        h('button', { class: 'btn small danger', type: 'button', text: 'Delete…', onclick: () => deleteSchedule(s) }))) : null);
  }));
  const empty = $('#sched-empty');
  empty.hidden = rows.length > 0;
  const tasmotaCount = [...state.devices.values()].filter((d) => d.kind === 'tasmota').length;
  empty.textContent = all.length ? 'No schedules for this device.'
    : tasmotaCount ? `No schedules yet.${admin ? ' Use New schedule to add one.' : ''}`
      : 'No Tasmota devices yet. Schedules can be added once a Tasmota device has reported to the portal.';
  $('#sched-new').disabled = tasmotaCount === 0;
}

async function toggleSchedule(s, btn) {
  btn.disabled = true;
  try {
    const { schedule } = await api('PATCH', `/api/schedules/${s.id}`, { enabled: !s.enabled });
    state.schedules.set(schedule.id, schedule);
    renderSchedules();
    toast(`Schedule ${schedule.enabled ? 'enabled' : 'disabled'}`, 'ok');
  } catch (e) {
    btn.disabled = false;
    toast(e.message, 'err');
  }
}

function deleteSchedule(s) {
  const dlg = $('#confirm');
  $('#confirm-title').textContent = 'Delete schedule?';
  $('#confirm-body').replaceChildren(h('p', {
    text: `${s.label ? `"${s.label}": ` : ''}${s.device.panelName} · ${s.relayName}, ${s.action} at ${s.time} (${daysText(s.days)}). Relay history is kept.`,
  }));
  dlg.returnValue = '';
  dlg.showModal();
  dlg.addEventListener('close', async function onClose() {
    dlg.removeEventListener('close', onClose);
    if (dlg.returnValue !== 'ok') return;
    try {
      await api('DELETE', `/api/schedules/${s.id}`);
      state.schedules.delete(s.id);
      onSchedulesChanged();
      toast('Schedule deleted', 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  });
}

/** Create (no argument) or edit a schedule (admins). */
function scheduleDialog(s = null) {
  const dlg = $('#schedule-dialog');
  const c = state.schedClock;
  $('#sd-title').textContent = s ? 'Edit schedule' : 'New schedule';
  $('#sd-tz').textContent = c ? `Server time: ${c.timeZone} (UTC${c.utcOffset}).` : '';
  $('#sd-error').textContent = '';
  const devices = [...state.devices.values()].filter((d) => d.kind === 'tasmota')
    .sort((a, b) => (a.location ?? '').localeCompare(b.location ?? '') || a.panelName.localeCompare(b.panelName));
  const devSel = $('#sd-device');
  devSel.replaceChildren(...devices.map((d) => h('option', { value: String(d.id),
    text: `${d.panelName}${d.location ? ` (${d.location})` : ''}${d.connectivity.status === 'online' ? '' : ' - offline'}` })));
  if (s && !devices.some((d) => d.id === s.devicePk)) {
    devSel.append(h('option', { value: String(s.devicePk), text: `${s.device.panelName} (deleted)` }));
  }
  devSel.value = String(s?.devicePk ?? (state.schedFilter || devices[0]?.id || ''));
  if (!devSel.value && devices[0]) devSel.value = String(devices[0].id);
  const fillRelays = (keep) => {
    const d = state.devices.get(Number(devSel.value));
    const relays = d?.relays ?? (s ? [{ relayNo: s.relayNo, name: s.relayName }] : []);
    $('#sd-relay').replaceChildren(...(relays.length ? relays.map((r) => h('option', { value: String(r.relayNo), text: relayLabel(r.name, r.relayNo) }))
      : [h('option', { value: '', text: 'No relays reported yet', disabled: true })]));
    if (keep && relays.some((r) => r.relayNo === keep)) $('#sd-relay').value = String(keep);
  };
  fillRelays(s?.relayNo);
  devSel.onchange = () => fillRelays();
  for (const r of $$('input[name="sd-action"]')) r.checked = r.value === (s?.action ?? 'ON');
  $('#sd-time').value = s?.time ?? '';
  const days = new Set(s?.days ?? DAYS.map(([c2]) => c2));
  $('#sd-days').replaceChildren(...DAYS.map(([code, l]) => h('label', {},
    h('input', { type: 'checkbox', value: code, checked: days.has(code) }), document.createTextNode(l))));
  for (const b of $$('[data-preset]', dlg)) {
    b.onclick = () => {
      const want = { all: DAYS.map(([c2]) => c2), weekdays: ['mon', 'tue', 'wed', 'thu', 'fri'], weekend: ['sat', 'sun'] }[b.dataset.preset];
      for (const cb of $$('#sd-days input')) cb.checked = want.includes(cb.value);
    };
  }
  $('#sd-label').value = s?.label ?? '';
  $('#sd-enabled').checked = s?.enabled ?? true;
  $('#sd-cancel').onclick = () => dlg.close();
  $('#sd-form').oninput = () => { $('#sd-error').textContent = ''; };
  $('#sd-form').onsubmit = async (e) => {
    e.preventDefault();
    const body = {
      devicePk: Number(devSel.value),
      relayNo: Number($('#sd-relay').value),
      action: $('input[name="sd-action"]:checked').value,
      time: $('#sd-time').value,
      days: $$('#sd-days input:checked').map((cb) => cb.value),
      label: $('#sd-label').value,
      enabled: $('#sd-enabled').checked,
    };
    const err = !body.devicePk ? 'Choose a device' : !body.relayNo ? 'Choose a relay'
      : !/^\d{2}:\d{2}$/.test(body.time) ? 'Enter a time' : !body.days.length ? 'Pick at least one day' : '';
    if (err) { $('#sd-error').textContent = err; return; }
    try {
      const { schedule } = s ? await api('PATCH', `/api/schedules/${s.id}`, body) : await api('POST', '/api/schedules', body);
      state.schedules.set(schedule.id, schedule);
      onSchedulesChanged();
      dlg.close();
      toast(s ? 'Schedule saved' : `Schedule added. Next run: ${schedule.nextRunAt ? fmtRun(schedule.nextRunAt) : '—'}`, 'ok');
    } catch (ex) {
      $('#sd-error').textContent = ex.message;
    }
  };
  dlg.showModal();
}

$('#sched-new').addEventListener('click', () => scheduleDialog());
$('#sched-device').addEventListener('change', (e) => { setSchedFilter(e.target.value); renderSchedules(); });
// Keeps "now", "next run" and retry texts current while the page is open.
setInterval(() => { if (state.user && schedulesVisible()) renderSchedules(); }, 30_000);

// ---------------------------------------------------------------------------------------------
// History: the same Location -> Device -> Relay finder as the dashboard, applied by the server
// (so paging and the CSV export cover exactly what is shown). The menus list what has been recorded,
// including deleted devices and old names/locations.
state.historyOptions = { devices: [], relays: [] };

const histFinder = makeFinder({
  prefix: 'h',
  storageKey: 'historyFilter',
  entries: () => {
    const names = new Map(state.historyOptions.devices.map((d) =>
      [d.id, d.deleted ? `${d.panelName} (deleted)` : d.panelName]));
    return state.historyOptions.relays.map((r) => ({
      loc: r.location, dev: String(r.device), devLabel: names.get(r.device) ?? `#${r.device}`,
      relayNo: r.relayNo, relayName: r.relayName,
    }));
  },
  onChange: () => scheduleHistory(),
});

async function loadHistoryOptions() {
  try {
    state.historyOptions = await api('GET', '/api/history/options');
    histFinder.refresh();
  } catch (e) {
    toast(e.message, 'err');
  }
}

let historyTimer = null;
function scheduleHistory() {
  clearTimeout(historyTimer);
  historyTimer = setTimeout(() => loadHistory(true), 250);
}

function historyParams() {
  const f = new FormData($('#history-form'));
  const p = new URLSearchParams();
  const hf = histFinder.filter;
  const loc = histFinder.locationParam();
  if (loc.location) p.set('location', loc.location);
  if (loc.unassigned) p.set('unassigned', '1');
  if (hf.device) p.set('device', hf.device);
  if (hf.relay.trim()) { p.set('q', hf.relay.trim()); p.set('match', hf.match); }
  if (f.get('type')) p.set('type', f.get('type'));
  if (f.get('origin')) p.set('origin', f.get('origin'));
  for (const k of ['from', 'to']) if (f.get(k)) p.set(k, new Date(f.get(k)).toISOString());
  if (f.get('baseline')) p.set('baseline', '1');
  return p;
}

function relayCell(e) {
  const td = h('td', {}, `${e.relayNo}`);
  if (e.relayName) {
    const name = h('span');
    showMatches(name, e.relayName, histFinder.filter.relay.trim() ? histFinder.filter : null);
    td.append(' · ', name);
  }
  return td;
}

/** A device going offline or coming back online. */
function connectionRow(e) {
  const offline = e.state === 'OFFLINE';
  let detail;
  if (offline) {
    detail = e.reason === 'lwt'
      ? 'Connection lost (the broker reported it, Last Will)'
      : 'No messages within its reporting window';
    if (e.lastSeenAt) detail += ` · last message ${fmtTime(e.lastSeenAt)}`;
  } else {
    detail = e.offlineMs !== null ? `Back after ${fmtDuration(e.offlineMs)} offline` : 'Back online';
  }
  return h('tr', { class: 'conn-row' },
    h('td', { text: fmtTime(e.occurredAt) }),
    h('td', { text: e.location || '—' }),
    h('td', {}, e.panelName, e.deviceDeleted ? h('span', { class: 'tag', text: ' deleted' }) : null),
    h('td', { class: 'muted', text: '—' }),
    h('td', {}, h('span', { class: `state ${offline ? 'offline' : 'online'}`, text: offline ? 'Offline' : 'Online' })),
    h('td', { text: 'Connection' }),
    h('td', { class: 'muted', text: detail }));
}

function historyRow(e) {
  if (e.kind === 'connection') return connectionRow(e);
  const detail = [];
  if (e.origin === 'portal') detail.push(`by ${e.username ?? 'a deleted user'} via portal`);
  if (e.deviceSource) detail.push(SOURCE_LABEL[e.deviceSource] ?? e.deviceSource);
  else detail.push(`source not reported (seen in ${e.detectedVia === 'heartbeat' ? 'periodic status' : 'state message'})`);
  if (e.deviceTime) detail.push(`device clock ${e.deviceTime}`);
  return h('tr', {},
    h('td', { text: fmtTime(e.occurredAt) }),
    h('td', { text: e.location || '—' }),
    h('td', {}, e.panelName, e.deviceDeleted ? h('span', { class: 'tag', text: ' deleted' }) : null),
    relayCell(e),
    h('td', {}, h('span', { class: `state ${e.state === 'ON' ? 'on' : 'off'}`, text: e.state }),
      e.baseline ? h('span', { class: 'tag', text: ' initial' }) : null),
    h('td', { text: e.origin === 'portal' ? 'Portal' : 'Device' }),
    h('td', { class: 'muted', text: detail.join(' · ') }));
}

let historySeq = 0;
async function loadHistory(reset) {
  clearTimeout(historyTimer);
  const p = historyParams();
  const seq = ++historySeq;
  $('#h-csv').href = `/api/history.csv?${p}`;
  if (!reset && state.historyNext) p.set('before', state.historyNext);
  p.set('limit', '100');
  try {
    const { events, nextBefore } = await api('GET', `/api/history?${p}`);
    if (seq !== historySeq) return; // a newer search has started
    const body = $('#history-body');
    if (reset) body.replaceChildren();
    body.append(...events.map(historyRow));
    state.historyNext = nextBefore;
    $('#history-more').hidden = !nextBefore;
    $('#history-empty').hidden = body.children.length > 0;
  } catch (e) {
    toast(e.message, 'err');
  }
}

function onLiveHistoryEvent(e) {
  if ($('#view-history').hidden || !e) return;
  // Keep the menus complete (a new device, relay name or location may have appeared).
  const o = state.historyOptions;
  if (!o.devices.some((d) => d.id === e.devicePk)) {
    o.devices.push({ id: e.devicePk, deviceId: e.deviceId, panelName: e.panelName, deleted: e.deviceDeleted });
  }
  const loc = e.location?.trim() || null;
  if (e.kind === 'connection') {
    // Online/offline entries have no relay: they show unless a relay, origin or "Relay changes" filter is set.
    histFinder.refresh();
    const f = new FormData($('#history-form'));
    if (f.get('origin') || f.get('from') || f.get('to') || f.get('type') === 'relay') return;
    if (histFinder.filter.relay.trim() || !histFinder.matches(e.location, String(e.devicePk), 0, null)) return;
    $('#history-body').prepend(historyRow(e));
    $('#history-empty').hidden = true;
    return;
  }
  if (!o.relays.some((r) => r.device === e.devicePk && r.location === loc && r.relayNo === e.relayNo && r.relayName === e.relayName)) {
    o.relays.push({ device: e.devicePk, location: loc, relayNo: e.relayNo, relayName: e.relayName });
  }
  histFinder.refresh();
  // Prepend it only when it passes the current filters; date and origin filters wait for Apply.
  const f = new FormData($('#history-form'));
  if (f.get('origin') || f.get('from') || f.get('to') || f.get('type') === 'connection') return;
  if (e.baseline && !f.get('baseline')) return;
  if (!histFinder.matches(e.location, String(e.devicePk), e.relayNo, e.relayName)) return;
  $('#history-body').prepend(historyRow(e));
  $('#history-empty').hidden = true;
}

// ---------------------------------------------------------------------------------------------
// Users
async function loadUsers() {
  try {
    const { users } = await api('GET', '/api/users');
    $('#users-body').replaceChildren(...users.map((u) => {
      const role = h('select', { 'aria-label': `Role of ${u.username}` },
        h('option', { value: 'user', text: 'User' }), h('option', { value: 'admin', text: 'Admin' }));
      role.value = u.role;
      role.addEventListener('change', async () => {
        try { await api('PATCH', `/api/users/${u.id}`, { role: role.value }); toast(`${u.username} is now ${role.value}`, 'ok'); }
        catch (e) { role.value = u.role; toast(e.message, 'err'); }
      });
      const reset = h('button', { class: 'btn small', type: 'button', text: 'Reset password', onclick: async () => {
        const pw = prompt(`New password for ${u.username} (min. 8 characters). They will be logged out.`);
        if (!pw) return;
        try { await api('POST', `/api/users/${u.id}/password`, { password: pw }); toast('Password reset', 'ok'); }
        catch (e) { toast(e.message, 'err'); }
      } });
      const del = h('button', { class: 'btn small danger', type: 'button', text: 'Delete', disabled: u.id === state.user.id, onclick: async () => {
        if (!confirm(`Delete user ${u.username}? Their name stays on past history events.`)) return;
        try { await api('DELETE', `/api/users/${u.id}`); loadUsers(); }
        catch (e) { toast(e.message, 'err'); }
      } });
      return h('tr', {}, h('td', { text: u.username }), h('td', {}, role), h('td', { text: fmtTime(u.created_at) }),
        h('td', {}, h('div', { class: 'panel-actions' }, reset, del)));
    }));
  } catch (e) {
    toast(e.message, 'err');
  }
}

// ---------------------------------------------------------------------------------------------
// Wiring
$('#login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  $('#login-error').textContent = '';
  const f = new FormData(ev.target);
  try {
    const { user } = await api('POST', '/api/login', { username: f.get('username'), password: f.get('password') });
    ev.target.reset();
    const me = await api('GET', '/api/me');
    await showApp(user, me.mqtt);
  } catch (e) {
    $('#login-error').textContent = e.message;
  }
});

$('#logout').addEventListener('click', async () => {
  await api('POST', '/api/logout').catch(() => {});
  showLogin();
});

$('#f-relay').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const first = $$('.relay').find((li) => !li.hidden && !li.closest('[hidden]'));
    first?.querySelector('.switch')?.focus();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName) && !$('#view-dashboard').hidden) {
    e.preventDefault();
    $('#f-relay').focus();
  }
});

$('#history-form').addEventListener('submit', (e) => { e.preventDefault(); loadHistory(true); });
$('#history-form').addEventListener('change', (e) => {
  $('#h-csv').href = `/api/history.csv?${historyParams()}`;
  if (!e.target.closest('.finder')) scheduleHistory(); // the finder schedules its own search
});
$('#history-more').addEventListener('click', () => loadHistory(false));

$('#user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api('POST', '/api/users', { username: f.get('username'), password: f.get('password'), role: f.get('role') });
    e.target.reset();
    toast('User added', 'ok');
    loadUsers();
  } catch (err) { toast(err.message, 'err'); }
});

$('#password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  if (f.get('next') !== f.get('next2')) { toast('The new passwords do not match', 'err'); return; }
  try {
    const r = await api('POST', '/api/account/password', { current: f.get('current'), next: f.get('next') });
    e.target.reset();
    toast(r.message, 'ok');
    showLogin();
  } catch (err) { toast(err.message, 'err'); }
});

window.addEventListener('hashchange', route);

// Refresh "last seen / changed … ago" text.
setInterval(() => {
  for (const [id, p] of state.panels) { const d = state.devices.get(id); if (d) updatePanel(d, p); }
  applySearch();
}, 15_000);

(async () => {
  try {
    const me = await api('GET', '/api/me');
    await showApp(me.user, me.mqtt);
  } catch {
    showLogin();
  }
})();
