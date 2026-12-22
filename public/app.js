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
  await loadDevices();
  openStream();
  route();
}

function route() {
  let view = (location.hash || '#dashboard').slice(1);
  if (!['dashboard', 'history', 'users', 'account'].includes(view)) view = 'dashboard';
  if (view === 'users' && state.user?.role !== 'admin') view = 'dashboard';
  $$('[data-view-panel]').forEach((s) => { s.hidden = s.dataset.viewPanel !== view; });
  $$('.tabs a').forEach((a) => {
    if (a.dataset.view === view) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  if (view === 'history') { loadHistoryOptions(); loadHistory(true); }
  if (view === 'users') loadUsers();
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
      if (seenHello) loadDevices(); // reconnected: resync anything missed
      seenHello = true;
    } else if (e.type === 'mqtt') {
      state.mqtt = e.connected;
      renderBroker();
    } else if (e.type === 'device') {
      upsertDevice(e.device);
    } else if (e.type === 'device-removed') {
      state.devices.delete(e.id);
      renderDiagram();
    } else if (e.type === 'relay-event') {
      onLiveHistoryEvent(e.event);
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
  let del = null;
  if (state.user?.role === 'admin' && d.kind === 'tasmota') {
    // Tasmota reports no location, so an admin names the panel and places it (controllers report both).
    actions.append(h('button', { class: 'btn small', type: 'button', text: 'Edit…', title: 'Panel name and location', onclick: () => editDevice(d.id) }));
  }
  if (state.user?.role === 'admin') {
    del = h('button', { class: 'btn small danger', type: 'button', text: 'Delete…', onclick: () => confirmDelete(d.id) });
    actions.append(del);
  }
  const staleNote = h('p', { class: 'stale-note' });
  // Energy readings (Tasmota power-monitoring devices): shown only once the device has sent some.
  const meter = d.kind === 'tasmota' ? h('section', { class: 'meter', 'aria-label': `Energy readings of ${d.panelName}`, hidden: true }) : null;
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
      h('div', { class: 'panel-title' }, h('h3', { id: titleId }), statusPill),
      meta, boards, actions),
    staleNote,
    meter,
    list);
  const wrap = h('div', { class: 'panel-wrap', 'data-device': d.id }, panelEl);
  const p = { el: wrap, panelEl, sig: panelSig(d), statusPill, meta, boards, staleNote, meter, del, refresh, web, relays, title: $(`#${titleId}`, panelEl) };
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
  p.meta.replaceChildren(
    d.kind === 'tasmota'
      ? h('span', { class: 'kind', text: `Tasmota${d.fw ? ` ${d.fw}` : ''}${d.model ? ` · ${d.model}` : ''}` }) : null,
    h('span', { text: `${d.kind === 'tasmota' ? 'Topic' : 'ID'} ${d.deviceId}` }),
    d.ip ? h('span', { text: `IP ${d.ip}` }) : null,
    d.rssi !== null ? h('span', { text: `RSSI ${d.rssi} dBm` }) : null,
    h('span', { text: `Last seen ${fmtAgo(d.lastSeenAt)}` }),
  );
  p.boards.replaceChildren(...(d.modulesEnabled ?? []).map((en, i) => {
    if (!en) return null;
    const up = d.modulesOnline?.[i] !== false;
    return h('span', { class: `board${up ? '' : ' down'}`, text: `Board ${i + 1} ${up ? 'OK' : 'not responding'}` });
  }).filter(Boolean));
  p.staleNote.textContent = online ? ''
    : `${offlineReason[d.connectivity.reason] ?? 'Offline'}. Relay states${d.meter ? ' and readings' : ''} shown are the last known.`;
  if (p.meter) renderMeter(p.meter, d);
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
  onChange: () => applySearch(),
});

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
    for (const r of d.relays) {
      total++;
      const el = p.relays.get(r.relayNo);
      const ok = dashFinder.matches(d.location, String(id), r.relayNo, r.name);
      el.li.hidden = !ok;
      el.li.classList.toggle('match', ok && hasText);
      showMatches(el.nameEl, el.nameEl.dataset.text ?? el.nameEl.textContent, ok && hasText ? f : null);
      if (ok) visible++;
    }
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
function renderMeter(el, d) {
  const m = d.meter;
  const keys = m ? METER_ORDER.filter((k) => typeof m.readings[k] === 'number') : [];
  el.hidden = keys.length === 0;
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

// Panel name and location of a Tasmota device (admins).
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
  $('#edit-error').textContent = '';
  dlg.returnValue = '';
  dlg.showModal();
  const form = $('form', dlg);
  $('#edit-cancel').onclick = () => dlg.close();
  form.onsubmit = async (e) => {
    e.preventDefault(); // Save (also by pressing Enter)
    try {
      const r = await api('PATCH', `/api/devices/${id}`, { name: $('#edit-name').value, location: $('#edit-location').value });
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

function historyRow(e) {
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
  if (!o.relays.some((r) => r.device === e.devicePk && r.location === loc && r.relayNo === e.relayNo && r.relayName === e.relayName)) {
    o.relays.push({ device: e.devicePk, location: loc, relayNo: e.relayNo, relayName: e.relayName });
  }
  histFinder.refresh();
  // Prepend it only when it passes the current filters; date and origin filters wait for Apply.
  const f = new FormData($('#history-form'));
  if (f.get('origin') || f.get('from') || f.get('to')) return;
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
