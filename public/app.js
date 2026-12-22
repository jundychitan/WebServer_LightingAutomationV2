// Lighting Automation Portal: browser client (no build step, no external resources).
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
  filter: loadFilter(), // drill-down: { location, device, relay }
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
  if (view === 'history') { fillDeviceFilter(); loadHistory(true); }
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

const panelSig = (d) => `${d.location ?? ''}|${d.relays.map((r) => r.relayNo).join(',')}|${state.user?.role}`;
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
  if (state.user?.role === 'admin') {
    del = h('button', { class: 'btn small danger', type: 'button', text: 'Delete…', onclick: () => confirmDelete(d.id) });
    actions.append(del);
  }
  const staleNote = h('p', { class: 'stale-note' });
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
    list);
  const wrap = h('div', { class: 'panel-wrap', 'data-device': d.id }, panelEl);
  const p = { el: wrap, panelEl, sig: panelSig(d), statusPill, meta, boards, staleNote, del, refresh, web, relays, title: $(`#${titleId}`, panelEl) };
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
    h('span', { text: `ID ${d.deviceId}` }),
    d.ip ? h('span', { text: `IP ${d.ip}` }) : null,
    d.rssi !== null ? h('span', { text: `RSSI ${d.rssi} dBm` }) : null,
    h('span', { text: `Last seen ${fmtAgo(d.lastSeenAt)}` }),
  );
  p.boards.replaceChildren(...(d.modulesEnabled ?? []).map((en, i) => {
    if (!en) return null;
    const up = d.modulesOnline?.[i] !== false;
    return h('span', { class: `board${up ? '' : ' down'}`, text: `Board ${i + 1} ${up ? 'OK' : 'not responding'}` });
  }).filter(Boolean));
  p.staleNote.textContent = online ? '' : `${offlineReason[d.connectivity.reason] ?? 'Offline'}. Relay states shown are the last known.`;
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
// Relay finder: drill down by location, then device (panel), then relay name or number.
function loadFilter() {
  try {
    const f = JSON.parse(sessionStorage.getItem('relayFilter') || '{}');
    return { location: String(f.location ?? ''), device: String(f.device ?? ''), relay: String(f.relay ?? '') };
  } catch { return { location: '', device: '', relay: '' }; }
}
function saveFilter() {
  try { sessionStorage.setItem('relayFilter', JSON.stringify(state.filter)); } catch { /* private mode */ }
}

const devicesInScope = () => [...state.devices.values()]
  .filter((d) => !state.filter.location || locationName(d) === state.filter.location);

function setOptions(select, options) {
  // Rebuild only when the list changed, so an open drop-down is not disturbed by live updates.
  const sig = JSON.stringify(options);
  if (select.dataset.sig === sig) return;
  select.dataset.sig = sig;
  select.replaceChildren(...options.map(([value, label]) => h('option', { value, text: label })));
}

function refreshFinder() {
  const f = state.filter;
  const locs = [...new Set([...state.devices.values()].map(locationName))].sort((a, b) => a.localeCompare(b));
  if (f.location && !locs.includes(f.location)) f.location = '';
  setOptions($('#f-location'), [['', `All locations (${locs.length})`], ...locs.map((l) => [l, l])]);
  $('#f-location').value = f.location;

  const devs = devicesInScope().sort((a, b) =>
    locationName(a).localeCompare(locationName(b)) || a.panelName.localeCompare(b.panelName));
  if (f.device && !devs.some((d) => String(d.id) === f.device)) f.device = '';
  const dupes = new Set(devs.map((d) => d.panelName).filter((n, i, a) => a.indexOf(n) !== i));
  setOptions($('#f-device'), [['', `All devices (${devs.length})`], ...devs.map((d) => [String(d.id),
    `${f.location ? '' : `${locationName(d)} › `}${d.panelName}${dupes.has(d.panelName) ? ` (${d.deviceId})` : ''}`])]);
  $('#f-device').value = f.device;

  const names = new Set();
  for (const d of devs) {
    if (f.device && String(d.id) !== f.device) continue;
    for (const r of d.relays) names.add(r.name || `Relay ${r.relayNo}`);
  }
  setOptions($('#f-relay-list'), [...names].sort((a, b) => a.localeCompare(b)).map((n) => [n, '']));
  $('#f-relay').value = f.relay;
  $('#f-clear').disabled = !f.location && !f.device && !f.relay;
}

function highlight(el, query) {
  const text = el.dataset.text ?? el.textContent;
  const i = query ? text.toLowerCase().indexOf(query) : -1;
  if (i < 0) { el.textContent = text; return; }
  el.replaceChildren(text.slice(0, i), h('mark', { text: text.slice(i, i + query.length) }), text.slice(i + query.length));
}

// Does a relay match the typed text? Every word must match the relay's name or number;
// a number matches whole numbers only ("3" finds relay 3, not 13 or 23).
function relayMatches(r, tokens) {
  const words = `${r.name || ''} r${r.relayNo} relay ${r.relayNo}`.toLowerCase();
  return tokens.every((t) => (/^\d+$/.test(t) ? new RegExp(`(^|\\D)${t}(\\D|$)`).test(words) : words.includes(t)));
}

function applySearch() {
  refreshFinder();
  const f = state.filter;
  const q = f.relay.trim().toLowerCase();
  const tokens = q.split(/\s+/).filter(Boolean);
  let matches = 0;
  let total = 0;
  for (const [id, p] of state.panels) {
    const d = state.devices.get(id);
    if (!d) continue;
    const inScope = (!f.location || locationName(d) === f.location) && (!f.device || String(id) === f.device);
    let visible = 0;
    for (const r of d.relays) {
      total++;
      const el = p.relays.get(r.relayNo);
      const ok = inScope && relayMatches(r, tokens);
      el.li.hidden = !ok;
      el.li.classList.toggle('match', ok && tokens.length > 0);
      highlight(el.nameEl, ok && tokens.length === 1 ? tokens[0] : '');
      if (ok) visible++;
    }
    // A chosen device stays visible even if it has no matching relay, so the "no match" is obvious.
    p.el.hidden = !inScope || (visible === 0 && !(f.device && tokens.length));
    matches += visible;
  }
  $$('.location').forEach((s) => { s.hidden = !$$('.panel-wrap', s).some((w) => !w.hidden); });
  const active = f.location || f.device || tokens.length;
  $('#search-count').textContent = active ? `Showing ${matches} of ${total} relay${total === 1 ? '' : 's'}` : '';
  $('#no-match').hidden = !(active && matches === 0 && state.devices.size > 0);
}

function setFilter(patch) {
  Object.assign(state.filter, patch);
  saveFilter();
  applySearch();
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
// History
function fillDeviceFilter() {
  const sel = $('#h-device');
  const cur = sel.value;
  sel.replaceChildren(h('option', { value: '', text: 'All panels' }),
    ...[...state.devices.values()]
      .sort((a, b) => `${locationName(a)} ${a.panelName}`.localeCompare(`${locationName(b)} ${b.panelName}`))
      .map((d) => h('option', { value: d.id, text: `${locationName(d)} · ${d.panelName}` })));
  sel.value = cur;
}

function historyParams() {
  const f = new FormData($('#history-form'));
  const p = new URLSearchParams();
  for (const k of ['device', 'relay', 'origin']) if (f.get(k)) p.set(k, f.get(k));
  for (const k of ['from', 'to']) if (f.get(k)) p.set(k, new Date(f.get(k)).toISOString());
  if (f.get('baseline')) p.set('baseline', '1');
  return p;
}

function historyRow(e) {
  const detail = [];
  if (e.origin === 'portal') detail.push(`by ${e.username ?? 'a deleted user'} via portal`);
  if (e.deviceSource) detail.push(SOURCE_LABEL[e.deviceSource] ?? e.deviceSource);
  else detail.push(`source not reported (seen in ${e.detectedVia === 'heartbeat' ? 'heartbeat' : 'state message'})`);
  if (e.deviceTime) detail.push(`device clock ${e.deviceTime}`);
  return h('tr', {},
    h('td', { text: fmtTime(e.occurredAt) }),
    h('td', { text: e.location || '—' }),
    h('td', {}, e.panelName, e.deviceDeleted ? h('span', { class: 'tag', text: ' deleted' }) : null),
    h('td', { text: `${e.relayNo}${e.relayName ? ` · ${e.relayName}` : ''}` }),
    h('td', {}, h('span', { class: `state ${e.state === 'ON' ? 'on' : 'off'}`, text: e.state }),
      e.baseline ? h('span', { class: 'tag', text: ' initial' }) : null),
    h('td', { text: e.origin === 'portal' ? 'Portal' : 'Device' }),
    h('td', { class: 'muted', text: detail.join(' · ') }));
}

async function loadHistory(reset) {
  const p = historyParams();
  $('#h-csv').href = `/api/history.csv?${p}`;
  if (!reset && state.historyNext) p.set('before', state.historyNext);
  p.set('limit', '100');
  try {
    const { events, nextBefore } = await api('GET', `/api/history?${p}`);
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
  const p = historyParams();
  if ([...p.keys()].length) return; // filtered view: user can re-apply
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

$('#f-location').addEventListener('change', (e) => setFilter({ location: e.target.value, device: '' }));
$('#f-device').addEventListener('change', (e) => {
  const d = state.devices.get(Number(e.target.value)) ?? state.devices.get(e.target.value);
  // Picking a device narrows the location to its block too, so the next step lists its relays.
  setFilter({ device: e.target.value, ...(d ? { location: locationName(d) } : {}) });
});
$('#f-relay').addEventListener('input', (e) => setFilter({ relay: e.target.value }));
$('#f-relay').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const first = $$('.relay').find((li) => !li.hidden && !li.closest('[hidden]'));
    first?.querySelector('.switch')?.focus();
  } else if (e.key === 'Escape' && e.target.value) {
    e.preventDefault();
    setFilter({ relay: '' });
  }
});
$('#f-clear').addEventListener('click', () => {
  setFilter({ location: '', device: '', relay: '' });
  $('#f-location').focus();
});
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName) && !$('#view-dashboard').hidden) {
    e.preventDefault();
    $('#f-relay').focus();
  }
});

$('#history-form').addEventListener('submit', (e) => { e.preventDefault(); loadHistory(true); });
$('#history-form').addEventListener('change', () => { $('#h-csv').href = `/api/history.csv?${historyParams()}`; });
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
