'use strict';
// This client keeps only its short-lived app capability in tab-scoped storage.
// Source content and search results stay in memory and are rendered as text.
const SESSION_KEY = 'kizuki.app.session';
const main = document.getElementById('main');
const dialog = document.getElementById('dialog');
const notice = document.getElementById('notification');
const state = { view: 'memory', status: null, service: null, serviceStatus: 'idle', disconnectReason: 'none', model: null, modelError: false, agents: null, agentsError: false, sources: [], catalog: [], receipts: [], activityStatus: 'idle', hits: null, query: '', degraded: [], busy: false, operation: null, dismissedCaptureId: null, setupError: null, world: null, worldError: false, worldKind: 'concepts', worldQuery: '', worldRef: null, worldDetailKind: null, worldCard: null, worldLoading: false, worldAtlasFocus: null, worldAtlasPanel: 'home', memtStatus: null, memtExperiences: null, memtDomains: [], memtQuery: '', memtDomain: '', memtOutcome: 'all', memtCeiling: 'private', memtMode: 'list', memtTruncated: false, memtLoading: false, memtError: false };
let bearer = null;
let noticeTimer;
let dialogCleanup = null;
let dialogReturnFocus = null;
let dialogGeneration = 0;
let closingDialogGeneration = null;
let refreshSequence = 0;
let searchSequence = 0;
let pulseRunning = false;
let privacyGeneration = 0;
let activitySequence = 0;
let serviceSequence = 0;
let modelSequence = 0;
let agentsSequence = 0;
let worldSequence = 0;
let memtSequence = 0;
let privateViewValid = true;
const icons = {
  memory: ['M7 3.5h10a2 2 0 0 1 2 2v15l-7-3-7 3v-15a2 2 0 0 1 2-2Z', 'M9 8h6M9 11.5h4'],
  memt: ['M4 7.5 12 4l8 3.5L12 11 4 7.5Z', 'M4 12l8 3.5 8-3.5M4 16.5 12 20l8-3.5'],
  sources: ['M5 4h4v4H5zM15 16h4v4h-4zM4 16h5v4H4z', 'M7 8v3a3 3 0 0 0 3 3h4a3 3 0 0 1 3 3M7 14v2M15 4h5v5h-5zM15 7h-3a5 5 0 0 0-5 5'],
  activity: ['M3 12h4l3-8 4 16 3-8h4'],
  agents: ['M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM16 10a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM3.5 20a4.5 4.5 0 0 1 9 0M13 20a3.5 3.5 0 0 1 7 0'],
  settings: ['M5 4v16M12 4v16M19 4v16', 'M3 8h4M10 16h4M17 9h4'],
  world: ['M4 12a8 8 0 1 0 16 0A8 8 0 0 0 4 12Z', 'M4 12h16M12 4c2 2 3 5 3 8s-1 6-3 8M12 4C10 6 9 9 9 12s1 6 3 8'],
  folder: ['M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z'],
  mail: ['M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z', 'm3 6 9 7 9-7'],
  calendar: ['M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM3 10h18M8 3v4M16 3v4', 'M8 14h2M14 14h2M8 17h2'],
  search: ['M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15Z', 'm16 16 5 5'],
  lock: ['M7 10V7a5 5 0 0 1 10 0v3M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z', 'M12 14v3'],
  arrow: ['M5 12h14m-5-5 5 5-5 5'],
  check: ['m5 12 4 4L19 6'],
  close: ['m6 6 12 12M18 6 6 18'],
  info: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 11v6M12 7h.01'],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 7v5l3 2'],
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('aria-hidden', 'true');
  for (const d of icons[name] || icons.info) {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    for (const [key, value] of Object.entries({ d, stroke: 'currentColor', 'stroke-width': '1.65', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) path.setAttribute(key, value);
    svg.append(path);
  }
  return svg;
}
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (key === 'disabled' || key === 'checked' || key === 'open') node[key] = !!value;
    else if (value !== undefined && value !== null) node.setAttribute(key, String(value));
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false && child !== true) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}
function button(text, run, kind = 'secondary', extra = {}) { return el('button', { type: 'button', class: `button button-${kind}`, onclick: run, ...extra }, text); }
function nodeTag(node) { return node.tagName.toLowerCase(); }
function firstFocusable(root) {
  let input = null, primary = null, other = null;
  const visit = node => {
    if (node.hidden) return;
    const tag = nodeTag(node), close = node.getAttribute && node.getAttribute('aria-label') === 'Close dialog';
    if (!node.disabled && !close) {
      if (['input', 'select', 'textarea'].includes(tag) && !(tag === 'input' && node.getAttribute('type')?.toLowerCase() === 'hidden')) input ??= node;
      else if (tag === 'button') {
        if (/button-primary|button-danger/.test(node.className || '')) primary ??= node;
        else other ??= node;
      }
    }
    if (tag === 'details' && !node.open) {
      const summary = Array.from(node.children || []).find(child => nodeTag(child) === 'summary');
      if (summary) visit(summary);
    } else for (const child of node.children || []) visit(child);
  };
  visit(root);
  return input || primary || other;
}
function focusDialog(root) { firstFocusable(root)?.focus({ preventScroll: true }); }
function message(text) { clearTimeout(noticeTimer); notice.textContent = text; notice.hidden = false; noticeTimer = setTimeout(() => { notice.hidden = true; }, 6500); }
function dateText(value) { if (!value) return 'Not captured yet'; const date = new Date(value); return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date) : 'Time unavailable'; }
function providerIcon(id) { return id.includes('calendar') ? 'calendar' : id.includes('gmail') ? 'mail' : 'folder'; }
function subjectLabels(hit) {
  return Array.isArray(hit.subject_labels) ? hit.subject_labels.filter(label => label && typeof label.subject === 'string' &&
    (label.display_name === null || typeof label.display_name === 'string') && Array.isArray(label.handles) && label.handles.every(handle => typeof handle === 'string')) : [];
}
function resultTitle(hit) {
  if (hit.scope === 'canon' && (!hit.title || /^[a-f0-9]{64}$/i.test(String(hit.title)))) {
    const labels = subjectLabels(hit);
    if (labels.length === 1) return labels[0].display_name || (labels[0].handles.length === 1 ? labels[0].handles[0] : 'Memory page');
    return 'Memory page';
  }
  if (hit.scope === 'ledger' && String(hit.title).startsWith('kizuki.')) {
    const first = String(hit.text).split(/\r?\n/, 1)[0].trim();
    if (/^#{1,6}\s+/.test(first)) return first.replace(/^#{1,6}\s+/, '').slice(0, 160);
    return hit.title.includes('markdown') ? 'Local notes' : hit.title.includes('calendar') ? 'Calendar evidence' : hit.title.includes('gmail') ? 'Mail evidence' : 'Source evidence';
  }
  return hit.title || 'Saved information';
}
function sourceLabel(source) {
  const name = source.connector_id.includes('markdown') ? 'Local notes' : source.connector_id.includes('google-calendar') ? 'Google Calendar' : source.connector_id.includes('gmail') ? 'Gmail' : source.display_name;
  const key = source.source_key;
  let length = Math.min(8, key.length);
  while (length < key.length && state.sources.some(other => other.source_key !== key && other.source_key.slice(-length) === key.slice(-length))) length++;
  return `${name} · ${key.slice(-length)}`;
}
function staleResponse() { return Object.assign(new Error('Response superseded.'), { code: 'stale_response' }); }
function invalidatePrivateView() {
  privacyGeneration++; refreshSequence++; searchSequence++; activitySequence++; serviceSequence++; modelSequence++; agentsSequence++; worldSequence++; memtSequence++;
  privateViewValid = false;
  state.busy = false; state.hits = null; state.query = ''; state.degraded = []; state.sources = []; state.receipts = []; state.activityStatus = 'idle'; state.service = null; state.serviceStatus = 'idle'; state.model = null; state.modelError = false; state.agents = null; state.agentsError = false; state.operation = null; state.world = null; state.worldError = false; state.worldRef = null; state.worldDetailKind = null; state.worldCard = null; state.worldQuery = ''; state.worldLoading = false; state.worldAtlasFocus = null; state.worldAtlasPanel = 'home'; state.worldRequest = null;
  state.memtStatus = null; state.memtExperiences = null; state.memtDomains = []; state.memtQuery = ''; state.memtDomain = ''; state.memtOutcome = 'all'; state.memtCeiling = 'private'; state.memtMode = 'list'; state.memtTruncated = false; state.memtLoading = false; state.memtError = false;
  clearDialogTransient();
  if (dialog.open) closeDialog();
  dialog.replaceChildren();
  clearTimeout(noticeTimer); notice.textContent = ''; notice.hidden = true;
  main.replaceChildren();
}
function safeCount(value) { return Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString() : '-'; }
function humanError(code) {
  if (code === 'recovery_pending') return 'Recovery remains pending. Run kizuki recover --json in a terminal. Inspect any unknown external operation before repeating this change.';
  if (code === 'service_unavailable') return 'Your workspace is saved, but background activity needs attention. Open Settings to check it and retry.';
  if (code === 'invalid_request') return 'Check the selected fields and entered details, then try again.';
  if (code === 'unauthorized') return 'This app session has ended. Open Kizuki again on this device to reconnect.';
  if (/revision|conflict|stale|busy/.test(code)) return 'Something changed while you were working. Refresh to check the current state, then try again.';
  if (/consent|grant|source_capture_denied/.test(code)) return 'This source needs your permission before Kizuki can use it. Review its privacy settings to continue.';
  if (/duplicate|identity/.test(code)) return 'This account or folder may already be connected. Check your existing sources before trying again.';
  if (/config|unavailable/.test(code)) return 'This connection needs a little setup on this device. Check its setup details, then try again.';
  if (/timeout|unknown/.test(code)) return 'This step has not confirmed completion. Refresh to check its state before trying again.';
  return 'This step could not be completed. Refresh to check its current state before trying again.';
}
async function api(route, payload = {}) {
  if (!bearer) throw Object.assign(new Error(humanError('unauthorized')), { code: 'unauthorized' });
  const session = bearer, generation = privacyGeneration;
  const current = () => session === bearer && generation === privacyGeneration;
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(`/app/v1/${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session}` }, body: JSON.stringify(payload), cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal });
    if (!current()) throw staleResponse();
    if (response.status === 401) { disconnect('expired'); throw Object.assign(new Error(humanError('unauthorized')), { code: 'unauthorized' }); }
    const result = await response.json();
    if (!current()) throw staleResponse();
    if (!result.ok) throw Object.assign(new Error(humanError(result.error?.code || 'error')), { code: result.error?.code || 'error' });
    return result.data;
  } catch (error) {
    if (!current()) throw staleResponse();
    if (error?.code) throw error;
    throw Object.assign(new Error('Kizuki is not responding. Your operation may still be running; reopen or refresh to check its state.'), { code: 'transport' });
  } finally { clearTimeout(timer); }
}
function disconnect(reason = 'none') {
  invalidatePrivateView();
  bearer = null;
  state.disconnectReason = reason;
  try { sessionStorage.removeItem(SESSION_KEY); } catch {}
  state.hits = null; state.sources = []; state.receipts = []; state.status = null; state.operation = null;
  if (dialog.open) closeDialog();
  renderNavigation();
  renderDisconnected(reason);
}
function renderDisconnected(reason = state.disconnectReason) {
  const title = reason === 'expired' ? 'Session ended' : reason === 'manual' ? 'Tab disconnected' : 'Open Kizuki to continue';
  const detail = reason === 'expired'
    ? 'This local app session is no longer active (for example, after restarting kizuki app). Close this tab and run kizuki app on this device to open a fresh session.'
    : reason === 'manual'
      ? 'This tab’s local session was cleared. Run kizuki app on this device when you want to reconnect.'
      : 'This private workspace opens from the Kizuki app on your device. Close this tab and open the app again to reconnect.';
  main.replaceChildren(el('section', { class: 'empty-state', role: reason === 'expired' ? 'alert' : undefined }, icon('lock'), el('h2', {}, title), el('p', {}, detail)));
}
const navDestinations = [['memory', 'Memory'], ['world', 'World'], ['memt', 'MemT'], ['sources', 'Sources'], ['activity', 'Activity'], ['agents', 'Agents'], ['settings', 'Settings']];
function navigate(view, focus = true) {
  if (!['memory', 'world', 'memt', 'sources', 'activity', 'agents', 'settings'].includes(view)) return;
  if (state.operation?.kind === 'capture' && state.operation.state === 'succeeded') state.dismissedCaptureId = state.operation.id ?? 'completed-capture';
  if (dialog.open) closeDialog();
  state.view = view;
  render();
  if (focus) main.focus({ preventScroll: true });
  if (view === 'activity' && state.status?.vault.ready) loadActivity();
  if (view === 'settings' && state.status?.vault.ready) loadService();
  if (view === 'agents' && state.status?.vault.ready) loadAgents();
  if (view === 'world' && state.status?.vault.ready) loadWorld();
  if (view === 'memt' && state.status?.vault.ready) loadMemt();
  if (['settings', 'sources'].includes(view) && state.status?.vault.ready) loadModel();
}
function renderNavigation() {
  const links = navDestinations.map(([id, title]) => el('a', { class: 'nav-link', href: `#${id}`, 'aria-current': state.view === id ? 'page' : undefined, onclick: event => { event.preventDefault(); navigate(id); } }, icon(id), title));
  document.getElementById('navigation').replaceChildren(...links);
  const activeLink = links.find(link => link.getAttribute('aria-current') === 'page');
  if (typeof activeLink?.scrollIntoView === 'function') activeLink.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  const label = navDestinations.find(([id]) => id === state.view)?.[1] || (state.view.charAt(0).toUpperCase() + state.view.slice(1));
  document.getElementById('view-label').textContent = label;
  document.title = `${label} | Kizuki`;
  const refreshButton = document.getElementById('refresh');
  if (refreshButton) refreshButton.disabled = !bearer;
}
function heading(title, description, action) { return el('div', { class: 'page-heading' }, el('div', {}, el('h1', {}, title), description && el('p', {}, description)), action); }
function empty(title, description, action) { return el('section', { class: 'empty-state' }, icon('memory'), el('h2', {}, title), el('p', {}, description), action); }
function welcomeIllustration() {
  const box = el('div', { class: 'welcome-illustration', 'aria-hidden': 'true' });
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 720 145');
  const shape = (tag, attrs) => { const n = document.createElementNS(svg.namespaceURI, tag); for (const [k,v] of Object.entries(attrs)) n.setAttribute(k, v); svg.append(n); return n; };
  shape('path', { d: 'M126 73H580', stroke: 'var(--line)', 'stroke-width': '1.5', 'stroke-dasharray': '3 7', fill: 'none' });
  for (const [x,y,width,height] of [[66,42,70,64],[171,27,74,83],[461,34,73,76],[577,47,69,60]]) {
    shape('rect', { x, y, width, height, rx: 12, fill: 'var(--canvas)', stroke: 'var(--line)', class: 'illustration-sheet' });
    shape('path', { d: `M${x+17} ${y+22}h${width-34}M${x+17} ${y+33}h${width-40}`, stroke: 'var(--quiet)', 'stroke-width': '2', 'stroke-linecap': 'round', opacity: '.45' });
  }
  shape('rect', { x: '312', y: '22', width: '96', height: '96', rx: '25', fill: 'var(--canvas)', stroke: 'var(--line)', class: 'illustration-sheet' });
  shape('path', { d: 'M342 44v51M378 44l-27 25 27 26', fill: 'none', stroke: 'var(--ink)', 'stroke-width': '4.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  shape('circle', { cx: '378', cy: '44', r: '4', fill: 'var(--accent)' }); box.append(svg); return box;
}
function renderWelcome() {
  const ready = state.status?.vault.ready;
  return el('section', { class: 'welcome' }, el('div', { class: 'eyebrow' }, 'A little less to remember'), el('h1', {}, 'Make room for', el('br'), 'what matters.'), el('p', {}, 'Bring your notes and everyday information into one private place. Find the original, see what changed, and stay in control.'), welcomeIllustration(),
    el('form', { class: 'setup-form', onsubmit: event => { event.preventDefault(); return ready ? navigate('sources') : initialize(); } },
      el('div', { class: 'setup-card' }, el('div', { class: 'setup-card-body' }, el('div', {}, el('h2', {}, ready ? 'Start with one source.' : 'Your memory starts here.'), el('p', {}, ready ? 'Choose a folder or an account. You decide what Kizuki can keep before anything is imported.' : 'Create a private workspace on this device. You can connect your first source when you’re ready.')), el('button', { type: 'submit', class: 'button button-primary' }, ready ? 'Connect a source' : 'Create my Kizuki')), el('div', { class: 'setup-card-footer' }, icon('lock'), ready ? 'Your files stay yours. No model is needed to capture and search.' : `Saved on this device${state.status?.setup_location ? ` · ${state.status.setup_location}` : ''}`)),
      !ready && el('p', {}, state.status?.setup_supervisor === 'none' ? 'Background activity is unavailable on this device. You can capture and search while the app is open.' : state.status?.setup_no_service ? 'Background activity is turned off for this setup. You can enable it later in Settings.' : 'Kizuki will keep your permitted sources up to date in the background, even after you close the app.'),
      !ready && state.setupError && el('p', { class: 'form-error', id: 'setup-error', role: 'alert' }, state.setupError),
      !ready && el('details', { class: 'result-details', open: !!state.setupError }, el('summary', {}, 'Setup options'), el('div', { class: 'form-field' }, el('label', { for: 'setup-path' }, 'Workspace folder'), el('input', { id: 'setup-path', type: 'text', placeholder: state.status?.setup_location || 'Full folder path', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': state.setupError ? 'setup-error setup-path-help' : 'setup-path-help', 'aria-invalid': state.setupError ? 'true' : undefined }), el('small', { id: 'setup-path-help' }, 'Use a new empty folder. Existing folders are never adopted automatically.')), el('label', { class: 'check-row', for: 'setup-no-service' }, el('input', { id: 'setup-no-service', type: 'checkbox', checked: state.status?.setup_no_service, disabled: state.status?.setup_no_service }), 'Turn off background activity for now'))),
    el('div', { class: 'getting-started' }, ...[['01', 'Connect once', 'Choose the information you want to bring along.'], ['02', 'Find it again', 'Search your saved sources, even without a model.'], ['03', 'Keep control', 'Inspect changes, undo them, or remove a source.']].map(([n,t,d]) => el('div', {}, el('span', { class: 'step-number' }, n), el('h3', {}, t), el('p', {}, d)))));
}
async function initialize() {
  state.setupError = null;
  const path = document.getElementById('setup-path')?.value.trim();
  const no_service = document.getElementById('setup-no-service')?.checked === true;
  await launchOperation('initialize', { ...(path ? { path } : {}), no_service }, 'Creating your workspace', async (_operation, present) => {
    await refresh(); if (!present()) return;
    message('Your Kizuki is ready. Choose your first source. Background activity is shown in Settings.');
    navigate('sources', false);
    (main.querySelector('.button-primary') || main).focus({ preventScroll: true });
  });
}
function renderMemory() {
  if (!state.status?.vault.ready || state.sources.length === 0) return renderWelcome();
  const field = el('input', { id: 'memory-query', type: 'search', placeholder: 'Find something you remember…', 'aria-label': 'Search your memory', 'aria-keyshortcuts': 'Control+K Meta+K', autocomplete: 'off', spellcheck: 'false', maxlength: '2000' }); field.value = state.query;
  const form = el('form', { class: 'search-form', onsubmit: event => { event.preventDefault(); if (!field.value.trim()) { field.focus(); message('Enter a word or phrase to search your saved sources.'); return; } search(field.value); } }, icon('search'), field, el('button', { class: 'button button-primary', type: 'submit', disabled: state.busy }, 'Search'));
  const section = el('section', {}, heading('Your memory.', 'The original information, with a clear path back to its source.', button('Organise now', runPass)), form, el('p', { class: 'search-hint' }, 'Search works on this device. Organising memory pages needs a model and separate permission for each source.'));
  if (state.busy) section.append(el('div', { class: 'opening', 'aria-busy': 'true', 'aria-label': 'Searching your memory' }, el('div', { class: 'skeleton skeleton-line' }), el('div', { class: 'skeleton skeleton-panel' })));
  else if (state.hits === null) {
    const pending = state.sources.find(source => source.consent !== 'active' && source.consent !== 'denied' && source.consent !== 'purged');
    const waiting = state.sources.find(source => source.consent === 'active' && !source.last_run);
    const hasActive = state.sources.some(source => source.consent === 'active');
    section.append(pending
      ? empty('Permission comes before import.', 'Choose what Kizuki may keep from this source. Nothing is imported until you allow it.', button('Review permission', () => consent(pending), 'primary'))
      : waiting
        ? empty('Import this source to search it.', 'Import reads only the information permitted for this source. Search works without a model.', button('Import history', () => capture(waiting), 'primary'))
        : !hasActive
          ? empty('No active sources right now.', 'Connect a source or review your source permissions to start searching your memory.', button('Manage sources', () => navigate('sources'), 'primary'))
          : empty('A place to find things again.', 'Search for a name, a phrase, or a detail from a source you’ve imported.'));
  }
  else if (!state.hits.length) section.append(empty('Nothing matched this search.', 'Try a more specific word from the original source, or check that the source has finished importing.', button('Check sources', () => navigate('sources'))));
  else {
    section.append(el('div', { class: 'section-header' }, el('h2', {}, 'From your sources'), el('span', {}, `${state.hits.length} ${state.hits.length === 1 ? 'result' : 'results'}`)));
    const list = el('div', { class: 'result-list' });
    for (const hit of state.hits) {
      const citations = Array.isArray(hit.citations) ? hit.citations : [];
      const labels = subjectLabels(hit);
      const subjects = labels.length > 0 && el('div', { class: 'result-meta', 'aria-label': 'Recorded subject labels' },
        ...labels.flatMap(label => [label.display_name && el('span', { class: 'badge' }, label.display_name), ...label.handles.map(handle => el('span', { class: 'badge' }, handle))]));
      list.append(el('article', { class: 'result-item' }, el('div', { class: 'result-meta' }, el('span', { class: 'badge' }, hit.scope === 'canon' ? 'Memory page' : 'Source evidence'), hit.scope === 'canon' && hit.taint === 'quoted' && el('span', { class: 'badge' }, 'Includes quoted evidence'), el('span', {}, hit.sensitivity === 'public' ? 'Public' : hit.sensitivity === 'internal' ? 'Internal' : 'Private')), el('h3', {}, resultTitle(hit)), subjects, el('p', { class: 'result-text' }, hit.truncated ? `${hit.text}…` : hit.text), el('details', { class: 'result-details' }, el('summary', {}, 'View evidence references'), el('p', {}, 'Use these references to check the original information.'), ...citations.map(id => el('p', {}, el('code', {}, id)))), hit.scope === 'canon' && button('Correct memory', () => correction(hit))));
    }
    section.append(list);
  }
  if (state.degraded.length) section.append(el('div', { class: 'status-note' }, icon('info'), el('p', {}, 'Search is using an available local path. Some optional capabilities are unavailable; these results are not a complete view of every connected source.')));
  return section;
}
async function correction(hit) {
  if (hit.scope !== 'canon' || !privateViewValid || !bearer) return;
  const content = openDialog('Correct this memory', 'Checking the visible beliefs recorded for this memory page…', 'memory');
  let claims = [], disposed = false, previewSequence = 0, preview = null;
  let choice, statement, value, beliefDetails, previewPanel, apply;
  dialogCleanup = () => {
    disposed = true; previewSequence++; preview = null; claims.length = 0; claims = [];
    if (statement) statement.value = ''; if (value) value.value = '';
    if (choice) { choice.value = ''; choice.replaceChildren(); }
    beliefDetails?.replaceChildren(); previewPanel?.replaceChildren(); content.replaceChildren();
  };
  const current = () => !disposed && privateViewValid && bearer && dialog.open && dialog.contains(content);
  try {
    const targets = await api('correction_targets', { page_id: hit.id });
    if (!current()) return;
    const unsupported = targets.claims.filter(claim => claim.kind === 'world' && claim.target === null);
    const isLinked = claim => claim.kind === 'world' && claim.target !== null && (claim.object_kind === 'node' || claim.object_kind === 'vocabulary');
    const linked = targets.claims.filter(isLinked);
    claims = targets.claims.filter(claim => (claim.kind !== 'world' || claim.target !== null) && !isLinked(claim));
    content.querySelector('.dialog-description').textContent = 'Choose one recorded belief. Corrections change your memory pages; quoted source information stays unchanged.';
    if (unsupported.length) content.append(el('details', { class: 'result-details' }, el('summary', {}, `${unsupported.length} recorded ${unsupported.length === 1 ? 'belief is' : 'beliefs are'} unavailable for correction`), el('p', {}, 'These assertions cannot be edited in this form yet. Nothing will be changed for them.'), ...unsupported.map(claim => el('blockquote', {}, claim.body))));
    if (linked.length) content.append(el('details', { class: 'result-details' }, el('summary', {}, `${linked.length} recorded ${linked.length === 1 ? 'belief links' : 'beliefs link'} to another item or a fixed value`), el('p', {}, 'This form replaces text values. Correct these with kizuki tell, or ask your agent, so the link is kept or changed deliberately.'), ...linked.map(claim => el('blockquote', {}, claim.body))));
    if (!claims.length) { content.append(el('p', { class: 'status-note' }, 'No correctable beliefs are available for this page under your current permissions.')); focusDialog(content); return; }
    if (targets.truncated) content.append(el('p', { class: 'status-note' }, 'This list is limited. Additional beliefs may exist for this page.'));
    const form = el('form'); content.append(form);
    const reference = claim => claim.kind === 'world' ? claim.target.world_claim.token : claim.claim_id;
    choice = el('select', { id: 'correction-claim' }, ...claims.map(claim => el('option', { value: reference(claim) }, claim.body.slice(0, 120)))); choice.value = reference(claims[0]);
    form.append(el('div', { class: 'form-field' }, el('label', { for: 'correction-claim' }, 'Recorded belief'), choice));
    beliefDetails = el('div', { class: 'belief-details' }); form.append(beliefDetails);
    const selected = () => claims.find(claim => reference(claim) === choice.value);
    const showBelief = () => {
      const claim = selected(); beliefDetails.replaceChildren(); if (!claim) return;
      beliefDetails.append(el('blockquote', {}, claim.body), el('dl', { class: 'grant-summary' }, el('div', {}, el('dt', {}, 'Current value'), el('dd', {}, claim.object)), ...(claim.kind === 'world' ? [el('div', {}, el('dt', {}, 'Held as'), el('dd', {}, `${claim.polarity === 'negative' ? 'Denied' : 'Recorded'}${claim.perspective_mode === 'asserted' ? '' : ` as ${claim.perspective_mode}`}. A correction keeps this.`))] : [])), el('details', { class: 'result-details' }, el('summary', {}, 'Belief details'), el('dl', { class: 'grant-summary' }, ...[['Subject', claim.subject], ['Relationship', claim.predicate], ['Belief reference', reference(claim)]].filter(([, item]) => item !== null).map(([label, item]) => el('div', {}, el('dt', {}, label), el('dd', {}, el('code', {}, item))))), el('p', {}, `Recorded authority: ${claim.authority} · Privacy: ${claim.sensitivity}`)));
    }; showBelief();
    const mode = el('select', { id: 'correction-mode' }, el('option', { value: 'deny' }, 'Deny this belief'), el('option', { value: 'replace' }, 'Replace its value')); mode.value = 'deny';
    const modeField = el('div', { class: 'form-field' }, el('label', { for: 'correction-mode' }, 'What should change?'), mode);
    const modeNote = el('p', { class: 'model-note' }, 'Deny marks this belief as wrong without asserting a replacement. Replace uses the exact new value you enter below.');
    const worldNote = el('p', { class: 'model-note' }, 'Enter the exact replacement for this value. It will be recorded as your correction, with its own receipt and undo.');
    form.append(modeField, modeNote, worldNote);
    const replacement = el('div'); value = field(replacement, 'New value', 'correction-value', 'The exact replacement value'); value.setAttribute('maxlength', '1024'); replacement.hidden = true; form.append(replacement);
    statement = el('textarea', { id: 'correction-statement', rows: '3', maxlength: '2000', placeholder: 'Explain the correction in your own words.', autocomplete: 'off' });
    const statementField = el('div', { class: 'form-field' }, el('label', { for: 'correction-statement' }, 'Your correction'), statement);
    form.append(statementField);
    const showMode = () => {
      const typed = selected()?.kind === 'world';
      modeField.hidden = typed; modeNote.hidden = typed; worldNote.hidden = !typed; statementField.hidden = typed;
      if (typed) mode.value = 'replace';
      replacement.hidden = mode.value !== 'replace';
      value.setAttribute('maxlength', typed ? '400' : '1024');
    }; showMode();
    const errorLine = el('p', { class: 'form-error', role: 'alert' });
    const previewButton = el('button', { type: 'submit', class: 'button button-secondary' }, 'Preview correction');
    previewPanel = el('div', { class: 'correction-preview', 'aria-live': 'polite', tabindex: '-1' });
    const invalidatePreview = () => { previewSequence++; preview = null; previewPanel.replaceChildren(); previewButton.disabled = false; if (apply) apply.disabled = true; errorLine.textContent = ''; };
    for (const input of [choice, mode, statement, value]) { input.addEventListener('input', invalidatePreview); input.addEventListener('change', invalidatePreview); }
    choice.addEventListener('change', () => { showBelief(); showMode(); });
    mode.addEventListener('change', () => { replacement.hidden = mode.value !== 'replace'; if (replacement.hidden) value.value = ''; });
    const request = () => {
      const claim = selected();
      if (!claim) throw new Error('Choose a recorded belief before previewing.');
      if (claim.kind === 'world') {
        if (!value.value.trim() || value.value.length > 400 || new TextEncoder().encode(value.value).length > 1200) throw new Error('Enter an exact replacement, using up to 400 characters and 1,200 UTF-8 bytes.');
        return { target: claim.target, statement: value.value };
      }
      if (!['deny', 'replace'].includes(mode.value)) throw new Error('Choose whether to deny this belief or replace its value.');
      if (!statement.value.trim() || statement.value.length > 2000) throw new Error('Explain the correction in your own words, using up to 2,000 characters.');
      if (mode.value === 'replace' && (!value.value.trim() || value.value.length > 1024)) throw new Error('Enter an explicit new value, using up to 1,024 characters.');
      return { claim_id: claim.claim_id, statement: statement.value, ...(mode.value === 'replace' ? { object: value.value } : {}) };
    };
    apply = button('Apply correction', async () => {
      if (!current() || !preview) return;
      let payload; try { payload = request(); } catch (error) { invalidatePreview(); errorLine.textContent = error.message; return; }
      if (JSON.stringify(payload) !== JSON.stringify(preview.request)) { invalidatePreview(); errorLine.textContent = 'The correction changed. Preview it again before applying.'; return; }
      await launchOperation('correct', payload, 'Applying your correction', async (operation, present) => {
        await refresh();
        if (present() && state.operation?.id === operation.id) navigate('activity');
      });
    }, 'primary', { disabled: true });
    form.append(errorLine, el('div', { class: 'form-actions' }, button('Cancel', closeDialog), previewButton), previewPanel, el('div', { class: 'form-actions' }, apply));
    focusDialog(content);
    form.addEventListener('submit', async event => {
      event.preventDefault(); if (!current()) return;
      invalidatePreview();
      let payload; try { payload = request(); } catch (error) { errorLine.textContent = error.message; return; }
      const sequence = ++previewSequence; previewButton.disabled = true;
      try {
        const result = await api('correction_preview', payload);
        if (!current() || sequence !== previewSequence) return;
        preview = { request: payload };
        const count = result.affected_pages;
        previewPanel.replaceChildren(el('h3', {}, 'Preview'), el('p', {}, 'Nothing has changed yet.'), el('p', {}, payload.target || Object.hasOwn(payload, 'object') ? 'Replace the selected belief’s value with:' : 'Deny the selected belief without adding a replacement.'), ...(Object.hasOwn(payload, 'object') ? [el('blockquote', { class: 'result-text' }, payload.object)] : []), ...(!payload.target ? [el('p', {}, 'Your correction:')] : []), el('blockquote', { class: 'result-text' }, payload.statement), el('p', {}, Number.isSafeInteger(count) && count >= 0 ? `${safeCount(count)} memory ${count === 1 ? 'page' : 'pages'} currently affected.` : 'Current affected-page count unavailable.'), el('details', { class: 'result-details' }, el('summary', {}, 'Technical preview details'), el('p', { class: 'result-text' }, result.answer)), el('p', { class: 'model-note' }, 'Applying checks your current permissions again. The result may differ if the memory or source permissions change.'));
        apply.disabled = false;
        previewPanel.focus({ preventScroll: true }); apply.scrollIntoView({ block: 'nearest' });
      } catch (error) { if (current() && sequence === previewSequence && error.code !== 'stale_response') errorLine.textContent = error.message; }
      finally { if (current() && sequence === previewSequence) previewButton.disabled = false; }
    });
  } catch (error) { if (current() && error.code !== 'stale_response') content.append(el('p', { class: 'form-error', role: 'alert' }, error.message)); }
}
async function search(text) {
  const query = text.trim(); if (!query || state.busy || !privateViewValid || !bearer) return;
  state.busy = true; state.query = query; state.hits = null;
  const sequence = ++searchSequence, epoch = state.status?.visibility_epoch;
  render();
  try { const data = await api('query', { text: query, limit: 20 }); if (sequence === searchSequence && epoch === state.status?.visibility_epoch) { state.hits = data.hits; state.degraded = data.degraded || []; } }
  catch (error) { if (sequence === searchSequence && error.code !== 'stale_response') message(error.message); }
  finally { if (sequence === searchSequence) { state.busy = false; if (bearer) render(); } }
}
function renderSources() {
  if (!state.status?.vault.ready) return renderWelcome();
  const section = el('section', {}, heading('Your sources.', 'Connect the parts of your life you want to remember. Each source has its own permission and history.'));
  if (state.sources.length) {
    const list = el('div', { class: 'source-list' });
    for (const source of state.sources) {
      const active = source.consent === 'active';
      const removing = source.consent === 'denied';
      const status = active ? 'Permission granted' : source.consent === 'purged' ? 'Removed' : removing ? 'Removal pending' : 'Needs permission';
      const row = el('div', { class: 'source-row' }, el('div', { class: 'source-icon' }, icon(providerIcon(source.connector_id))), el('div', { class: 'source-info' }, el('h3', {}, sourceLabel(source)), el('p', {}, el('span', { class: `badge${active ? ' badge-active' : ''}` }, status)), el('p', {}, source.last_run ? `Last check: ${safeCount(source.stored)} new item${source.stored === 1 ? '' : 's'} · ${dateText(source.last_run)}` : 'No capture checkpoint yet.'), source.last_run && el('p', {}, 'This is the most recent check, not a lifetime capture total.'), el('p', {}, source.backfill_complete === true ? 'History import reached the end reported by this source. This does not confirm complete date coverage.' : source.backfill_complete === false ? 'History import is incomplete. Use Import history to continue from the saved checkpoint when permitted.' : 'History import coverage has not been confirmed.'), source.errors > 0 && el('p', {}, 'The last capture reported a problem. Check before relying on complete coverage.')));
      const actions = el('div', { class: 'source-actions' });
      if (active) actions.append(button('Import history', () => capture(source)), button('Privacy', () => privacy(source)));
      else if (removing) actions.append(button('Check removal', () => resumeRemoval(source)));
      else if (source.consent !== 'purged') actions.append(button('Review permission', () => consent(source), 'primary'));
      row.append(actions);
      const card = el('div', { class: 'source-card' }, row);
      if (active) card.append(sourceModelControls(source));
      list.append(card);
    }
    section.append(el('div', { class: 'section-header' }, el('h2', {}, 'Connected')), list);
  }
  section.append(el('div', { class: 'section-header' }, el('h2', {}, state.sources.length ? 'Add another source' : 'Choose your first source')));
  const catalog = el('div', { class: 'source-list' });
  for (const provider of state.catalog) catalog.append(el('div', { class: 'source-row' }, el('div', { class: 'source-icon' }, icon(providerIcon(provider.id))), el('div', { class: 'source-info' }, el('h3', {}, provider.title), el('p', {}, provider.id === 'markdown' ? 'Your Markdown notes, kept in a folder you choose.' : provider.id === 'gmail' ? 'Selected mail content, with a link back to its history.' : 'Selected calendar events and their changes.')), el('div', { class: 'source-actions' }, button(provider.available ? 'Connect' : 'Setup details', () => enrollment(provider), provider.available ? 'primary' : 'secondary'))));
  section.append(catalog, el('div', { class: 'status-note' }, icon('lock'), el('p', {}, 'Nothing is captured just by connecting. You choose the fields and give this source permission before Kizuki imports its history. Provider history and deletion coverage vary.')));
  return section;
}
function clearDialogSecrets() { const key = dialog.querySelector('#model-key'); if (key) key.value = ''; }
function clearDialogTransient() { clearDialogSecrets(); const cleanup = dialogCleanup; dialogCleanup = null; if (cleanup) cleanup(); }
function restoreDialogFocus() {
  const target = dialogReturnFocus;
  dialogReturnFocus = null;
  let hidden = false;
  for (let node = target; node; node = node.parentElement) if (node.hidden) { hidden = true; break; }
  if (target && typeof target.focus === 'function') (target !== document.body && target.isConnected && !target.disabled && !hidden ? target : main).focus({ preventScroll: true });
}
function closeDialog() {
  closingDialogGeneration = dialogGeneration;
  clearDialogTransient(); dialog.close(); restoreDialogFocus();
}
dialog.addEventListener('cancel', () => {
  closingDialogGeneration = dialogGeneration;
  clearDialogTransient();
});
dialog.addEventListener('close', () => {
  // Native close events can be queued after openDialog replaces a prior panel.
  if (dialog.open || closingDialogGeneration !== dialogGeneration) return;
  closingDialogGeneration = null; clearDialogTransient(); restoreDialogFocus();
});
function openDialog(title, description, symbol = 'info') {
  if (dialog.open) closeDialog();
  dialogGeneration++;
  const active = document.activeElement;
  dialogReturnFocus = active && active !== dialog && typeof active.focus === 'function' ? active : main;
  const content = el('div', {}, el('div', { class: 'dialog-top' }, el('div', {}, el('div', { class: 'source-icon' }, icon(symbol)), el('h2', { id: 'dialog-title' }, title)), el('button', { type: 'button', class: 'icon-button', 'aria-label': 'Close dialog', onclick: () => closeDialog() }, icon('close'))), el('p', { class: 'dialog-description', id: 'dialog-description' }, description));
  dialog.replaceChildren(content); dialog.setAttribute('aria-describedby', 'dialog-description'); dialog.showModal();
  return content;
}
function field(parent, label, id, placeholder = '', type = 'text', help) {
  const input = el('input', { id, type, placeholder, autocomplete: 'off', spellcheck: 'false', ...(help ? { 'aria-describedby': `${id}-help` } : {}) });
  parent.append(el('div', { class: 'form-field' }, el('label', { for: id }, label), input, help && el('small', { id: `${id}-help` }, help))); return input;
}
function enrollment(provider) {
  const content = openDialog(`Connect ${provider.title}`, provider.detail, providerIcon(provider.id));
  if (!provider.available) { content.append(el('div', { class: 'form-actions' }, button('Done', () => closeDialog(), 'primary'))); focusDialog(content); return; }
  const form = el('form'); content.append(form);
  let path, calendar;
  if (provider.id === 'markdown') path = field(form, 'Folder location', 'source-path', '/path/to/your/notes', 'text', 'Choose an existing folder of Markdown files outside your Kizuki workspace. Original files stay in place.');
  if (provider.id === 'google-calendar') calendar = field(form, 'Calendar ID', 'calendar-id', 'The calendar’s exact ID', 'text', 'Find this in Google Calendar settings under Integrate calendar. Calendar discovery is not available yet.');
  const selected = [];
  if (provider.id !== 'markdown' && provider.fields.length) {
    const choices = el('fieldset', { class: 'field-choices' }, el('legend', {}, 'Information to keep'));
    for (const name of provider.fields) { const check = el('input', { type: 'checkbox', value: name, checked: name !== 'attachments', id: `field-${name}` }); selected.push(check); choices.append(el('label', { class: 'check-row', for: `field-${name}` }, check, name.charAt(0).toUpperCase() + name.slice(1))); }
    form.append(choices);
  }
  if (provider.id !== 'markdown') content.append(el('p', { class: 'dialog-description' }, provider.id === 'gmail' ? 'Google grants read-only mail access. Kizuki keeps only your selected fields. Sign-in opens Google in your system browser.' : 'Google grants read-only access to events on all calendars. Kizuki reads only the calendar you selected and keeps selected fields plus required identity and schedule metadata.'));
  const errorLine = el('p', { class: 'form-error', role: 'alert' });
  const submit = el('button', { type: 'submit', class: 'button button-primary' }, provider.id === 'markdown' ? 'Connect folder' : 'Continue to Google');
  form.append(errorLine, el('div', { class: 'form-actions' }, button('Cancel', () => closeDialog()), submit));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (path && !path.value.trim()) { errorLine.textContent = 'Enter the full path to your notes folder.'; path.focus(); return; }
    if (calendar && !calendar.value.trim()) { errorLine.textContent = 'Enter the exact calendar ID to continue.'; calendar.focus(); return; }
    if (provider.id === 'gmail' && !selected.some(x => x.checked)) { errorLine.textContent = 'Choose at least one kind of information to keep.'; selected[0]?.focus(); return; }
    const payload = { provider: provider.id, ...(provider.id !== 'markdown' ? { new_source: true } : {}), ...(path ? { path: path.value.trim() } : {}), ...(calendar ? { calendar_id: calendar.value.trim() } : {}), ...(selected.length ? { fields: selected.filter(x => x.checked).map(x => x.value) } : {}) };
    submit.disabled = true;
    await launchOperation('enroll', payload, provider.id === 'markdown' ? 'Connecting your folder' : 'Waiting for Google sign-in', async (operation, present) => {
      await refresh(); if (!present()) return;
      const source = state.sources.find(x => x.source_key === operation.result?.source_key);
      if (source) consent(source); else { navigate('sources'); message('Connected. Review this source’s permission to import it.'); }
    });
  });
  focusDialog(content);
}
function consent(source) {
  const content = openDialog('Choose what Kizuki can use.', `Give ${sourceLabel(source)} permission to store selected information and make it available in your private memory.`, 'lock');
  content.append(el('div', { class: 'consent-summary' }, ...[['Use', 'Save and find this source'], ['Fields', source.required_fields.join(', ')], ['Privacy', 'Private, on this device'], ['Retention', 'Kept until you remove this source'], ['Backups', 'Included in exports you choose to create']].map(([label, value]) => el('div', {}, el('span', {}, label), el('strong', {}, value)))));
  content.append(el('p', { class: 'dialog-description' }, 'This permission does not let a model use source data. Removing this source stops further use and begins removal from Kizuki’s owned stores. Your original files and provider account remain yours.'));
  const request = { source_key: source.source_key, expected_revision: source.revision, operation_id: crypto.randomUUID(), policy: { purposes: ['capture','recall','session','correction','audit','derive','extract','export'], allowed_fields: source.required_fields, retention: 'persistent_owned_until_revoked', egress: 'local_only', sensitivity_floor: 'private' } };
  const form = el('form'); content.append(form);
  const errorLine = el('p', { class: 'form-error', role: 'alert' });
  const allow = el('button', { type: 'submit', class: 'button button-primary' }, 'Allow and import');
  form.append(errorLine, el('div', { class: 'form-actions' }, button('Not now', () => closeDialog()), allow));
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (allow.disabled) return;
    allow.disabled = true; errorLine.textContent = '';
    try { await api('consent', request); closeDialog(); await refresh(); await capture(source); }
    catch (error) { errorLine.textContent = error.message; allow.disabled = false; }
  });
  focusDialog(content);
}
async function capture(source) { await launchOperation('capture', { source_key: source.source_key, mode: 'backfill' }, 'Importing your history', async (operation, present) => { await refresh(); if (!present()) return; state.dismissedCaptureId = operation.id; navigate('memory'); message(operation.counts ? `${safeCount(operation.counts.stored)} saved · ${safeCount(operation.counts.duplicates)} already present${operation.counts.errors ? ` · ${safeCount(operation.counts.errors)} problems reported` : ''}${operation.counts.suppressed ? ` · ${safeCount(operation.counts.suppressed)} purged records refused (kizuki purge --suppressions)` : ''}` : 'Capture completed. Check Sources for its latest coverage.'); }); }
function privacy(source) {
  const content = openDialog('This source stays under your control.', sourceLabel(source), 'lock');
  content.append(el('div', { class: 'consent-summary' }, ...[['Current permission', source.consent], ['Fields needed by this connection', source.required_fields.join(', ')], ['Last capture', dateText(source.last_run)]].map(([label,value]) => el('div', {}, el('span', {}, label), el('strong', {}, value)))), el('p', { class: 'dialog-description' }, 'Remove this source to stop capture and start deleting its information from Kizuki. Removal may wait for another operation to release a store. The source stops being used immediately; original files and the provider account are unaffected.'), el('div', { class: 'form-actions' }, button('Keep source', () => closeDialog()), button('Remove source', async () => {
    const label = sourceLabel(source);
    invalidatePrivateView();
    await launchOperation('revoke', { source_key: source.source_key, expected_revision: source.revision, operation_id: crypto.randomUUID() }, `Removing ${label}`, async (_operation, present) => { await refresh(); if (!present()) return; navigate('sources'); message('The source is excluded. Check its status for any removal still pending.'); });
  }, 'danger')));
  focusDialog(content);
}
async function resumeRemoval(source) {
  if (!source.revoke_operation) { await refresh(); message('Refresh the source status before continuing removal.'); return; }
  await launchOperation('resume_revocation', { source_key: source.source_key, operation_id: source.revoke_operation }, `Checking removal · ${sourceLabel(source)}`, async (_operation, present) => { await refresh(); if (present()) navigate('sources'); });
}
function activityTitle(action) {
  switch (action) {
    case 'create': return 'Memory page created';
    case 'edit': return 'Memory page updated';
    case 'archive': return 'Memory page removed';
    default: return 'Memory change';
  }
}
function renderActivity() {
  const section = el('section', {}, heading('A clear history.', 'See receipted changes to your memory. Undo restores the previous state when its receipt still applies.'));
  if (state.activityStatus === 'loading') { section.append(el('p', { role: 'status', 'aria-busy': 'true' }, 'Loading activity…')); return section; }
  if (state.activityStatus === 'unavailable') { section.append(empty('Activity is unavailable.', 'The latest receipt history could not be checked. Retry before relying on this view.', button('Retry activity', loadActivity, 'primary'))); return section; }
  if (state.activityStatus === 'idle' && !state.receipts.length) { section.append(empty('Check your activity.', 'Load the latest receipt history from this device.', button('Load activity', loadActivity, 'primary'))); return section; }
  if (!state.receipts.length) { section.append(empty('No receipted memory changes yet.', 'Import creates searchable source evidence. Activity records receipted memory-page writes, such as model processing or corrections; it does not treat capture as a canon change.', el('div', { class: 'empty-actions' }, button('Search evidence', () => navigate('memory'), 'primary'), button('Model settings', () => navigate('settings'))))); return section; }
  const list = el('ol', { class: 'activity-list' });
  for (const receipt of state.receipts) list.append(el('li', { class: 'activity-item' }, el('div', { class: 'activity-top' }, el('div', {}, el('h3', {}, activityTitle(receipt.action)), el('p', {}, `${dateText(receipt.at)}${receipt.reverted ? ' · Undone' : ''}`)), !receipt.reverted && button('Undo', () => undo(receipt))), el('details', { class: 'result-details' }, el('summary', {}, 'Change details'), el('p', {}, 'Page: ', el('code', {}, receipt.page)), el('p', {}, 'Receipt: ', el('code', {}, receipt.id)))));
  section.append(list); return section;
}
async function loadActivity() {
  if (!bearer || !privateViewValid) return;
  const sequence = ++activitySequence, session = bearer, generation = privacyGeneration, epoch = state.status?.visibility_epoch;
  const current = () => sequence === activitySequence && session === bearer && generation === privacyGeneration && epoch === state.status?.visibility_epoch && privateViewValid;
  state.activityStatus = 'loading'; state.receipts = [];
  if (state.view === 'activity') render();
  try {
    const result = await api('activity', { limit: 30 });
    if (!current()) return;
    state.receipts = result.receipts; state.activityStatus = 'loaded';
    if (state.view === 'activity') render();
  } catch (error) {
    if (!current() || error.code === 'stale_response') return;
    state.activityStatus = 'unavailable';
    if (state.view === 'activity') render();
    message(error.message);
  }
}
function undo(receipt) {
  const content = openDialog('Undo this change?', 'Kizuki will use the saved receipt to restore the previous state. If the page or a dependent change has moved on, the undo will refuse safely.', 'activity');
  content.append(el('div', { class: 'status-note' }, el('p', {}, receipt.page)), el('div', { class: 'form-actions' }, button('Keep change', () => closeDialog()), button('Undo change', () => launchOperation('undo', { receipt_id: receipt.id, cascade: false }, 'Undoing this change', async (_operation, present) => { state.hits = null; await refresh(); await loadActivity(); if (present()) message('Change undone.'); }), 'primary')));
  focusDialog(content);
}
async function loadService() {
  if (!bearer || !privateViewValid) return;
  const sequence = ++serviceSequence;
  state.service = null;
  state.serviceStatus = 'loading';
  if (state.view === 'settings') render();
  try {
    const service = await api('service_status');
    if (sequence !== serviceSequence || !bearer || !privateViewValid) return;
    state.service = service;
    state.serviceStatus = 'loaded';
    if (state.view === 'settings') render();
  } catch (error) {
    if (sequence === serviceSequence && bearer && privateViewValid && error.code !== 'stale_response') {
      state.service = null;
      state.serviceStatus = 'unavailable';
      if (state.view === 'settings') render();
      message(error.message);
    }
  }
}
async function loadModel() {
  if (!bearer || !privateViewValid) return null;
  const sequence = ++modelSequence;
  try {
    const model = await api('model_status');
    if (sequence !== modelSequence || !bearer || !privateViewValid) return null;
    state.model = model; state.modelError = false;
    if (['settings', 'sources'].includes(state.view)) render();
    return model;
  } catch (error) {
    if (sequence === modelSequence && bearer && privateViewValid && error.code !== 'stale_response') {
      state.model = null; state.modelError = true;
      if (['settings', 'sources'].includes(state.view)) render();
      message(error.message);
    }
    return null;
  }
}
function isConfiguredModel(model) {
  return model?.selection.kind === 'openai_compatible' || model?.selection.kind === 'chatgpt_subscription';
}
function modelIdentity(model) {
  if (model?.selection.kind === 'openai_compatible') {
    return el('div', { class: 'model-identity' }, el('strong', {}, model.selection.model), el('code', {}, model.selection.model_endpoint));
  }
  if (model?.selection.kind === 'chatgpt_subscription') {
    return el('div', { class: 'model-identity' }, el('strong', {}, `${model.selection.model} (ChatGPT subscription)`), el('code', {}, model.selection.model_endpoint), el('span', { class: 'badge' }, 'logged_and_trained'));
  }
  return null;
}
function renderModelSettings() {
  const model = state.model, selected = isConfiguredModel(model), isChatGpt = model?.selection.kind === 'chatgpt_subscription';
  const sub = model?.subscription || null;
  const test = model?.last_test?.revision === model?.revision ? model?.last_test : null;
  const credentialNote = isChatGpt
    ? (sub?.signed_in
        ? `Signed in with ChatGPT${sub.account_email ? ` (${sub.account_email})` : ''}${sub.plan_type ? ` · ${sub.plan_type}` : ''}. Tokens stay in Kizuki’s private credential store outside the vault and serve.toml.${sub.rate_limited ? ` Rate limited until ${dateText(sub.rate_limited_until)}.` : ''}`
        : 'Not signed in with ChatGPT. Sign in to run inference on your ChatGPT subscription.')
    : model?.credential === 'unavailable'
      ? 'The saved key is unavailable. Replace it in model settings before testing.'
      : model?.credential === 'configured'
        ? 'An API key is saved on this device. Its value is never shown here.'
        : selected
          ? 'No API key is saved. Some local models do not need one.'
          : 'Choose an OpenAI-compatible service, Sign in with ChatGPT, or a compatible model running on this device.';
  return el('section', { class: 'model-settings', 'aria-labelledby': 'model-settings-title' },
    el('div', { class: 'section-header' }, el('h2', { id: 'model-settings-title' }, 'Organise with a model'), el('span', { class: `badge${selected ? ' badge-active' : ''}` }, model ? selected ? (isChatGpt ? 'ChatGPT subscription' : 'Model selected') : 'Off' : state.modelError ? 'Setup needs attention' : 'Checking setup')),
    el('p', {}, 'A model can turn permitted source information into memory pages. Capture and search work with this turned off.'), modelIdentity(model),
    el('p', { class: 'model-note' }, credentialNote),
    (isChatGpt || sub?.signed_in) && el('p', { class: 'status-note' }, sub?.terms_disclosure || 'ChatGPT subscription inference uses retention class logged_and_trained. ChatGPT subscription data terms differ from API zero-retention routing.'),
    test && el('p', { class: 'model-test-result', role: 'status' }, `${test.outcome === 'succeeded' ? 'Connection test passed' : 'Connection test failed'} · ${dateText(test.at)}${test.outcome === 'succeeded' ? ` · ${safeCount(test.latency_ms)} ms` : '. Check your settings and retry'}. This is the last test in this app session.`),
    el('div', { class: 'model-actions' },
      button(model ? 'Model settings' : 'Check model settings', modelSettings, 'primary'),
      selected && button('Test connection', () => testModel(model)),
      (!sub || !sub.signed_in) && button('Sign in with ChatGPT', () => signInChatGpt(isChatGpt ? model.selection.model : 'gpt-5.4-mini')),
      sub?.signed_in && button('Sign out of ChatGPT', () => signOutChatGpt(), 'danger')),
    el('p', { class: 'model-note' }, 'Saving settings or testing the connection gives no source permission. Choose which sources this model may use in Sources.'));
}
function safeExternalAuthUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096 || /[\s\x00-\x1f\x7f#]/.test(raw)) return null;
  if (/^https:\/\/[^/@\s]+(?:\/[^\s#]*)?$/.test(raw)) return raw;
  if (/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?(?:\/[^\s#]*)?$/.test(raw)) return raw;
  return null;
}
function renderChatGptAuthGuidance(auth) {
  if (!auth || typeof auth !== 'object') return null;
  const box = el('div', { class: 'belief-details' });
  const rows = [
    ['Provider', auth.provider || 'ChatGPT (OpenAI)'],
    ['Destination', auth.destination || 'https://auth.openai.com/oauth/authorize'],
    ['Requested access', auth.requested_access || 'ChatGPT subscription inference (logged_and_trained)'],
    ...(auth.user_code ? [['Device code', auth.user_code]] : []),
  ];
  box.append(el('dl', { class: 'grant-summary' }, ...rows.map(([label, value]) =>
    el('div', {}, el('dt', {}, label), el('dd', {}, label === 'Device code' || label === 'Destination' ? el('code', {}, value) : value)),
  )));
  const notices = Array.isArray(auth.auth_notices) ? auth.auth_notices.filter(line => typeof line === 'string' && line.trim()) : [];
  for (const line of notices) {
    box.append(el('p', { class: 'model-note' }, line));
  }
  const liveUrl = safeExternalAuthUrl(auth.auth_url);
  if (liveUrl) {
    const urlField = el('textarea', { class: 'launch-config', readonly: '', rows: '3', 'aria-label': 'ChatGPT authorization URL', spellcheck: 'false' });
    urlField.value = liveUrl;
    const openLink = el('a', { class: 'button button-primary', href: liveUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open ChatGPT sign-in');
    const copyBtn = button('Copy sign-in URL', async () => {
      try { await navigator.clipboard.writeText(liveUrl); if (privateViewValid) message('Sign-in URL copied. Open it in a browser to continue.'); }
      catch { if (privateViewValid) { urlField.focus(); urlField.select(); message('Select and copy the sign-in URL from this field.'); } }
    });
    box.append(
      el('p', { class: 'model-note' }, auth.browser_opened ? 'If your browser did not open automatically, use this authorization URL:' : 'Open this authorization URL in a browser to sign in with ChatGPT:'),
      urlField,
      el('div', { class: 'model-actions' }, openLink, copyBtn),
    );
  }
  if (typeof auth.ssh_port_forward === 'string' && auth.ssh_port_forward.trim()) {
    box.append(
      el('p', { class: 'model-note' }, 'If signing in over SSH from another machine, forward the loopback callback port first:'),
      el('p', {}, el('code', {}, auth.ssh_port_forward)),
    );
  }
  if (typeof auth.cancellation === 'string' && auth.cancellation.trim()) {
    box.append(el('p', { class: 'model-note' }, auth.cancellation));
  }
  return box;
}
async function signInChatGpt(modelName = 'gpt-5.4-mini') {
  const content = openDialog('Sign in with ChatGPT', 'Run Kizuki inference on your own ChatGPT subscription with an isolated Kizuki OAuth session.', 'lock');
  content.append(
    el('p', { class: 'status-note' }, 'ChatGPT subscription inference uses retention class logged_and_trained. ChatGPT subscription data terms differ from API zero-retention routing.'),
    el('p', { class: 'dialog-description' }, 'Provider: ChatGPT (OpenAI) at https://auth.openai.com/oauth/authorize. Kizuki signs in on its own and stores tokens only in Kizuki’s private credential store, never in serve.toml or the vault. Switching providers requires a new source permission revision in Sources. To cancel sign-in, close the browser tab without approving or stop kizuki app.'),
  );
  const modelField = field(content, 'Subscription model', 'chatgpt-model-name', 'gpt-5.4-mini');
  modelField.value = modelName || 'gpt-5.4-mini';
  const noBrowserCheck = el('input', { type: 'checkbox', id: 'chatgpt-no-browser' });
  content.append(el('label', { class: 'check-row', for: 'chatgpt-no-browser' }, noBrowserCheck, 'Skip automatic browser launch (show sign-in URL and SSH instructions)'));
  content.append(el('div', { class: 'form-actions' },
    button('Cancel', closeDialog),
    button('Continue to ChatGPT', () => launchOperation('model_chatgpt_login', { model: modelField.value.trim() || 'gpt-5.4-mini', ...(noBrowserCheck.checked ? { no_browser: true } : {}) }, 'Waiting for ChatGPT sign-in', async (_operation, present) => {
      await loadModel();
      if (present()) {
        for (const source of state.sources) source.model_consent = 'unavailable';
        render();
        message('Signed in with ChatGPT. Review Sources to grant model permission under logged_and_trained terms.');
        void refresh();
      }
    }), 'primary')));
  focusDialog(content);
}
async function signOutChatGpt() {
  const content = openDialog('Sign out of ChatGPT?', 'Revoke stored subscription tokens and stop ChatGPT subscription model rails.', 'lock');
  content.append(
    el('p', { class: 'dialog-description' }, 'Kizuki will revoke the stored tokens best-effort, delete them locally even if offline, and set the vault model back to Off if ChatGPT subscription is active. Local capture and search remain available.'),
    el('div', { class: 'form-actions' },
      button('Keep signed in', closeDialog),
      button('Sign out of ChatGPT', () => launchOperation('model_chatgpt_logout', {}, 'Signing out of ChatGPT', async (_operation, present) => {
        await loadModel();
        if (present()) {
          render();
          message('Signed out of ChatGPT. Stored subscription tokens were deleted and model rails stopped.');
          void refresh();
        }
      }), 'danger')));
  focusDialog(content);
}
async function modelSettings() {
  const loading = openDialog('Model settings', 'Checking the current saved settings…', 'settings');
  const model = await loadModel();
  if (!dialog.open || !dialog.contains(loading)) return;
  if (!model) { loading.append(el('p', { class: 'form-error', role: 'alert' }, 'The saved settings could not be read. Close this panel and retry; existing settings have not been replaced.')); focusDialog(loading); return; }
  const content = openDialog('Model settings', 'Choose how Kizuki organises memory pages. Saving does not contact the model or let it use any source.', 'settings');
  const form = el('form');
  const kind = el('select', { id: 'model-kind' },
    el('option', { value: 'none' }, 'Off (capture and search only)'),
    el('option', { value: 'openai_compatible' }, 'OpenAI-compatible model'),
    el('option', { value: 'chatgpt_subscription' }, 'ChatGPT subscription (logged_and_trained)'));
  kind.value = model.selection.kind;
  form.append(el('div', { class: 'form-field' }, el('label', { for: 'model-kind' }, 'Model connection'), kind));
  const base = field(form, 'Base URL', 'model-url', 'https://your-provider.example/v1', 'url');
  const name = field(form, 'Model name', 'model-name', 'The model ID from your provider');
  if (model.selection.kind === 'openai_compatible') { base.value = model.selection.base_url; name.value = model.selection.model; }
  if (model.selection.kind === 'chatgpt_subscription') { base.value = model.selection.base_url; name.value = model.selection.model; }
  const chatGptTerms = el('p', { class: 'status-note' }, 'ChatGPT subscription uses retention class logged_and_trained. ChatGPT subscription data terms differ from API zero-retention routing. Tokens are managed via Sign in with ChatGPT and never stored in serve.toml.');
  form.append(chatGptTerms);
  form.append(el('p', { class: 'model-note' }, 'Use the API base URL and exact model name supplied by your service. You can also use a compatible local server.'));
  const key = field(form, 'API key (optional)', 'model-key', model.credential === 'configured' ? 'Leave blank to keep the saved key' : 'Enter a key if your service needs one', 'password');
  key.setAttribute('autocomplete', 'new-password'); key.setAttribute('maxlength', '1024');
  form.append(el('p', { class: 'model-note' }, 'The key is saved privately on this device. This field is cleared when you save or close the panel.'));
  const clear = el('input', { type: 'checkbox', id: 'model-clear-key' });
  form.append(el('label', { class: 'check-row', for: 'model-clear-key' }, clear, 'Remove the saved API key'));
  const updateFields = () => {
    const off = kind.value === 'none', subMode = kind.value === 'chatgpt_subscription';
    base.disabled = off || subMode;
    name.disabled = off;
    if (subMode && !name.value.trim()) name.value = 'gpt-5.4-mini';
    key.disabled = off || subMode || clear.checked;
    clear.disabled = subMode;
    chatGptTerms.hidden = !subMode;
    if (key.disabled) key.value = '';
  };
  kind.addEventListener('change', updateFields); clear.addEventListener('change', updateFields); updateFields();
  const errorLine = el('p', { class: 'form-error', role: 'alert' });
  const save = el('button', { type: 'submit', class: 'button button-primary' }, 'Save model settings');
  form.append(errorLine, el('div', { class: 'form-actions' }, button('Cancel', closeDialog), save)); content.append(form);
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (save.disabled) return;
    const off = kind.value === 'none', subMode = kind.value === 'chatgpt_subscription';
    if (!off && !subMode && (!base.value.trim() || !name.value.trim())) { errorLine.textContent = 'Enter the base URL and model name, or turn the connection off.'; (!base.value.trim() ? base : name).focus(); return; }
    if (subMode && !name.value.trim()) { errorLine.textContent = 'Enter the subscription model name (for example gpt-5.4-mini).'; name.focus(); return; }
    if (new TextEncoder().encode(key.value).length > 1024) { key.value = ''; errorLine.textContent = 'This key is too long. Use an API key of no more than 1,024 bytes.'; key.focus(); return; }
    const payload = {
      expected_revision: model.revision,
      selection: off
        ? { kind: 'none' }
        : subMode
          ? { kind: 'chatgpt_subscription', model: name.value.trim() }
          : { kind: 'openai_compatible', base_url: base.value.trim(), model: name.value.trim() },
      credential: subMode ? { action: 'clear' } : clear.checked ? { action: 'clear' } : !off && key.value ? { action: 'replace', value: key.value } : { action: 'keep' },
    };
    key.value = ''; save.disabled = true; errorLine.textContent = '';
    modelSequence++;
    try {
      const saved = await api('model_save', payload);
      if (!bearer || !privateViewValid) return;
      modelSequence++;
      state.model = saved; state.modelError = false;
      // Grants must be re-read from the host after any configuration change.
      for (const source of state.sources) source.model_consent = 'unavailable';
      if (dialog.contains(content)) closeDialog(); render();
      message('Model settings saved. No source permission was granted. Test the connection, then review Sources.');
      void refresh();
    } catch (error) { if (error.code !== 'stale_response' && dialog.open && dialog.contains(content)) { errorLine.textContent = error.message; save.disabled = false; } }
    finally { if (payload.credential.action === 'replace') payload.credential.value = ''; }
  });
  focusDialog(content);
}
async function testModel(model) {
  await launchOperation('model_test', { expected_revision: model.revision }, 'Test your model connection', async () => {});
  await loadModel();
}
function sourceModelControls(source) {
  const consent = source.model_consent;
  const detail = consent === 'current' ? 'Model permission granted for the current connection.' : consent === 'different_model' ? 'Permission is for a different model. It does not allow the current connection to use this source.' : consent === 'local_only' ? 'Local only. No model may use this source.' : 'Model permission could not be confirmed. Refresh before relying on it.';
  return el('div', { class: 'source-model' }, el('div', {}, el('h4', {}, 'Model use'), el('p', {}, detail), isConfiguredModel(state.model) && el('p', { class: 'model-current-label' }, 'Current connection'), modelIdentity(state.model)), el('div', { class: 'model-actions' },
    isConfiguredModel(state.model) && consent !== 'current' && button('Review model permission', () => modelConsent(source, true)),
    (!state.model || state.model.selection.kind === 'none') && button('Set up a model', () => navigate('settings')),
    ['current', 'different_model', 'unavailable'].includes(consent) && button('Withdraw model permission', () => modelConsent(source, false))));
}
async function modelConsent(source, allow) {
  const loading = openDialog('Model permission', 'Checking the current model before showing this permission…', 'lock');
  const model = await loadModel();
  if (!dialog.open || !dialog.contains(loading)) return;
  if (!model || (allow && !isConfiguredModel(model))) { loading.append(el('p', { class: 'form-error', role: 'alert' }, 'Choose a model in Settings, then review this permission again.')); focusDialog(loading); return; }
  const isChatGpt = model.selection.kind === 'chatgpt_subscription';
  const content = openDialog(allow ? 'Allow this model to use this source?' : 'Withdraw model permission?', sourceLabel(source), 'lock');
  content.append(el('div', {}, modelIdentity(model),
    el('p', { class: 'dialog-description' }, allow
      ? (isChatGpt
          ? 'This source’s permitted information may be sent to your ChatGPT subscription model endpoint shown above under retention class logged_and_trained. ChatGPT subscription data terms differ from API zero-retention routing.'
          : 'This source’s permitted information may be sent to the exact model connection shown above to organise memory pages. The model provider controls retention of information it receives. This also applies to a model running on this device.')
      : 'Stop future model use of this source. Local capture and search stay permitted. This does not recall information a provider has already received.'),
    source.model_consent === 'different_model' && el('p', { class: 'status-note' }, 'The previous permission belongs to a different model. Allowing this connection replaces that model permission.')));
  const request = { source_key: source.source_key, expected_revision: source.revision, expected_model_revision: model.revision, operation_id: crypto.randomUUID(), allow };
  const errorLine = el('p', { class: 'form-error', role: 'alert' });
  const confirm = button(allow ? 'Allow this model' : 'Withdraw permission', async () => {
    confirm.disabled = true;
    try {
      await api('source_model_consent', request);
      if (dialog.contains(content)) closeDialog();
      await refresh();
      if (bearer && privateViewValid) message(allow ? 'Model permission saved for this source. Use Organise now in Memory to run a processing pass.' : 'Model permission withdrawn. Local capture and search remain available.');
    } catch (error) { if (error.code !== 'stale_response' && dialog.open && dialog.contains(content)) { errorLine.textContent = error.message; confirm.disabled = false; } }
  }, allow ? 'primary' : 'danger');
  content.append(errorLine, el('div', { class: 'form-actions' }, button('Cancel', closeDialog), confirm));
  focusDialog(content);
}
function runSummary(operation) {
  const run = operation.result?.run;
  if (!run) return 'A run receipt has not been returned. Refresh to check the outcome; memory writes are not confirmed.';
  return `${safeCount(run.canon_writes)} memory ${run.canon_writes === 1 ? 'write' : 'writes'} · ${safeCount(run.claims_extracted)} details extracted · ${safeCount(run.model_calls)} model ${run.model_calls === 1 ? 'call' : 'calls'}. ${run.model_configured ? 'Only sources with matching model permission can be used.' : 'No model was configured; capture and search remain available.'} Run status: ${run.status}.`;
}
async function runPass() {
  await launchOperation('run_pass', {}, 'Organising your memory', async (_operation, _present) => { await refresh(); });
}
const agentReadTools = [['search', 'Search memory'], ['get_page', 'Read memory pages'], ['query_entities', 'Find entities'], ['timeline', 'Read timelines'], ['context_packet', 'Get relevant context'], ['graph_neighbors', 'Explore connections'], ['system_health', 'Check system health'], ['world_view', 'Read world knowledge']];
async function loadAgents() {
  if (!bearer || !privateViewValid) return;
  const sequence = ++agentsSequence;
  try {
    const result = await api('agents');
    if (sequence !== agentsSequence || !privateViewValid || !bearer) return;
    state.agents = result.agents; state.agentsError = false;
    if (state.view === 'agents') render();
  } catch (error) {
    if (sequence === agentsSequence && privateViewValid && bearer && error.code !== 'stale_response') {
      state.agents = null; state.agentsError = true;
      if (state.view === 'agents') render();
      message(error.message);
    }
  }
}
function grantSummary(grant) {
  if (!grant) return el('p', {}, 'The current grant is unavailable.');
  const scope = (items, all) => items === null ? all : items.length ? items.join(', ') : 'None';
  const rows = [['Sensitivity ceiling', grant.ceiling], ['Record types', scope(grant.types, 'All record types')], ['Subjects', scope(grant.subjects, 'All subjects')], ['From', grant.since || 'No start limit'], ['Until', grant.until || 'No end limit'], ['Tools', grant.tools.length ? grant.tools.map(tool => agentReadTools.find(([id]) => id === tool)?.[1] || tool).join(', ') : 'None'], ['Requests per minute', grant.rate_limit_per_minute], ['Owner correction relay', grant.relay_owner_corrections ? 'On' : 'Off']];
  return el('dl', { class: 'grant-summary' }, ...rows.map(([label, value]) => el('div', {}, el('dt', {}, label), el('dd', {}, value))));
}
function agentToolSummary(grant) {
  if (!grant?.tools?.length) return 'No read tools';
  return grant.tools.map(tool => agentReadTools.find(([id]) => id === tool)?.[1] || tool).join(', ');
}
function agentMemorySummary(grant) {
  const labels = { public: 'Public memory', personal: 'Public and personal memory', private: 'Private memory' };
  return labels[grant?.ceiling] || `${grant?.ceiling || 'Unknown'} memory`;
}
const agentWizardPresets = [
  { id: 'minimal', title: 'Minimal reader', detail: 'Public memory · search & pages · 60/min', ceiling: 'public', tools: ['search', 'get_page'], rate: 60 },
  { id: 'world', title: 'Research & World', detail: 'Personal memory · search, context & world · 60/min', ceiling: 'personal', tools: ['search', 'get_page', 'query_entities', 'timeline', 'context_packet', 'world_view'], rate: 60 },
  { id: 'full', title: 'Full read-only', detail: 'Private memory · all 8 read tools · 120/min', ceiling: 'private', tools: agentReadTools.map(([id]) => id), rate: 120 },
];
function wizardSteps(active) {
  const steps = [['1', 'Scope & tools'], ['2', 'Review grant'], ['3', 'Connect MCP']];
  return el('ol', { class: 'wizard-steps', 'aria-label': 'Agent setup steps' }, ...steps.map(([num, label], index) => {
    const step = index + 1;
    const stateClass = step < active ? ' is-done' : step === active ? ' is-active' : '';
    return el('li', { class: `wizard-step${stateClass}`, 'aria-current': step === active ? 'step' : undefined }, el('span', { class: 'wizard-step-num' }, num), el('span', {}, label));
  }));
}
function renderAgents() {
  const section = el('section', { class: 'agents-page', 'aria-labelledby': 'agents-title' }, heading('Agent access.', 'Give each assistant its own access to your memory.', button('Set up an agent', () => agentEnrollment(), 'primary')));
  section.append(el('div', { class: 'status-note' }, icon('lock'), el('p', {}, 'Each assistant gets separate permissions. You can revoke access at any time. Create access, copy its configuration to the assistant, then ask it to search an allowed source.')));
  if (!state.agents) section.append(empty(state.agentsError ? 'Agent access could not be checked.' : 'Checking agent access.', state.agentsError ? 'Refresh before relying on enrolled or revoked state.' : 'This local workspace is reading its enrolled access records.', button('Refresh agents', loadAgents, 'primary')));
  else if (!state.agents.length) section.append(empty('No agent access enrolled.', 'Set up a distinct read-only identity for an assistant. Its grant is separate from owner access and it can be revoked later.', button('Set up an agent', () => agentEnrollment(), 'primary')));
  else {
    const activeCount = state.agents.filter(agent => agent.revoked_at === null).length;
    const revokedCount = state.agents.length - activeCount;
    section.append(el('div', { class: 'metric-grid metric-grid-3', 'aria-label': 'Agent access summary' },
      el('div', { class: 'metric-card' }, el('span', { class: 'metric-label' }, 'Active agents'), el('strong', { class: 'metric-value' }, safeCount(activeCount)), el('span', { class: 'metric-sub' }, 'Scoped MCP identities')),
      el('div', { class: 'metric-card' }, el('span', { class: 'metric-label' }, 'Revoked'), el('strong', { class: 'metric-value' }, safeCount(revokedCount)), el('span', { class: 'metric-sub' }, 'Names retained, access blocked')),
      el('div', { class: 'metric-card' }, el('span', { class: 'metric-label' }, 'Default posture'), el('strong', { class: 'metric-value metric-value-sm' }, 'Read-only'), el('span', { class: 'metric-sub' }, 'No canon writes from clients'))));
    const list = el('div', { class: 'agent-list' });
    for (const agent of state.agents) {
      const revoked = agent.revoked_at !== null;
      const summary = agent.grant ? `${agentMemorySummary(agent.grant)} · ${agentToolSummary(agent.grant)}` : 'Current grant details are unavailable.';
      const pills = agent.grant ? el('div', { class: 'chip-row' }, el('span', { class: 'badge' }, agent.grant.ceiling), el('span', { class: 'badge' }, `${safeCount(agent.grant.rate_limit_per_minute)}/min`), agent.grant.tools.includes('world_view') && el('span', { class: 'badge badge-active' }, 'World read'), agent.grant.relay_owner_corrections && el('span', { class: 'badge' }, 'Correction relay')) : null;
      list.append(el('article', { class: 'agent-card' }, el('div', { class: 'agent-card-top' }, el('div', {}, el('h2', {}, agent.name), el('p', {}, summary), pills), el('span', { class: `badge${revoked ? '' : ' badge-active'}` }, revoked ? 'Access revoked' : 'Access enabled')), el('details', { class: 'result-details' }, el('summary', {}, 'View exact grant'), grantSummary(agent.grant)), !revoked && button('Revoke access', () => agentRevoke(agent), 'danger')));
    }
    section.append(list);
  }
  return section;
}
function agentEnrollment(draft = null) {
  const content = openDialog('Set up a read-only agent', 'Choose the information this assistant may read. It will have its own identity, separate from your owner access.', 'lock');
  content.append(wizardSteps(1));
  const form = el('form'); content.append(form);
  const presetButtons = [];
  const presetBox = el('div', { class: 'wizard-presets', role: 'group', 'aria-label': 'Role presets' });
  form.append(el('div', { class: 'form-field' }, el('label', {}, 'Quick role preset'), presetBox));
  const name = field(form, 'Agent name', 'agent-name', 'research-helper'); name.setAttribute('maxlength', '64');
  if (draft?.name) name.value = draft.name;
  const ceiling = el('select', { id: 'agent-ceiling' }, ...[['public', 'Public only'], ['personal', 'Public and personal'], ['private', 'Public, personal and private']].map(([value, label]) => el('option', { value }, label))); ceiling.value = draft?.ceiling || 'public';
  form.append(el('div', { class: 'form-field' }, el('label', { for: 'agent-ceiling' }, 'Sensitivity ceiling'), ceiling), el('p', { class: 'model-note' }, 'Imported sources are private by default. A public-only agent may see no source information. A higher ceiling still respects your source permissions.'));
  const choices = el('fieldset', { class: 'field-choices field-choices-grid' }, el('legend', {}, 'Read tools'));
  const initialTools = draft?.tools || ['search', 'get_page'];
  const tools = agentReadTools.map(([id, label]) => { const check = el('input', { type: 'checkbox', id: `agent-tool-${id}`, value: id, checked: initialTools.includes(id) }); check.value = id; choices.append(el('label', { class: 'check-row', for: `agent-tool-${id}` }, check, label)); return check; }); form.append(choices);
  const scopeFields = el('details', { class: 'result-details', open: !!(draft?.types || draft?.subjects || draft?.since || draft?.until) }, el('summary', {}, 'Narrow by type, subject or time (optional)')); form.append(scopeFields);
  const types = field(scopeFields, 'Record types (optional)', 'agent-types', 'person, fact'); if (draft?.types) types.value = draft.types;
  const subjects = field(scopeFields, 'Subjects (optional)', 'agent-subjects', 'person:ada'); if (draft?.subjects) subjects.value = draft.subjects;
  scopeFields.append(el('p', { class: 'model-note' }, 'Use exact type or subject IDs, separated by commas. Leave a field blank to include all within the sensitivity ceiling.'));
  const since = field(scopeFields, 'From (your local time, optional)', 'agent-since', '', 'datetime-local'); if (draft?.since) since.value = draft.since;
  const until = field(scopeFields, 'Until (your local time, optional)', 'agent-until', '', 'datetime-local'); if (draft?.until) until.value = draft.until;
  const rate = field(form, 'Requests per minute', 'agent-rate', '60', 'number'); rate.value = String(draft?.rate ?? 60); rate.setAttribute('min', '1'); rate.setAttribute('max', '1000'); rate.setAttribute('step', '1');
  const relay = el('input', { type: 'checkbox', id: 'agent-relay' }); relay.checked = draft?.relay === true;
  form.append(el('label', { class: 'check-row', for: 'agent-relay' }, relay, 'Let this agent see and relay my corrections'), el('p', { class: 'model-note' }, 'Off by default. On: its concept and situation views include the corrections you made yourself, and a correction it relays would count as yours. Off: your own corrections are left out of what it reads. This setup grants read tools only, so the agent cannot submit corrections either way.'));
  const liveSummary = el('p', { class: 'wizard-live-summary', role: 'status' });
  form.append(liveSummary);
  const syncSummary = () => {
    const chosen = tools.filter(check => check.checked).map(check => check.value);
    const matching = agentWizardPresets.find(preset => preset.ceiling === ceiling.value && String(preset.rate) === String(rate.value) && preset.tools.length === chosen.length && preset.tools.every(item => chosen.includes(item)));
    for (const [preset, btn] of presetButtons) {
      const selected = matching?.id === preset.id;
      btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
      btn.className = `preset-card${selected ? ' is-selected' : ''}`;
    }
    liveSummary.textContent = `Draft scope: ${ceiling.value} ceiling · ${chosen.length} read ${chosen.length === 1 ? 'tool' : 'tools'} · ${rate.value || '60'}/min · correction relay ${relay.checked ? 'on' : 'off'}`;
  };
  for (const preset of agentWizardPresets) {
    const btn = el('button', { type: 'button', class: 'preset-card', 'aria-pressed': 'false', onclick: () => {
      ceiling.value = preset.ceiling;
      for (const check of tools) check.checked = preset.tools.includes(check.value);
      rate.value = String(preset.rate);
      syncSummary();
    } }, el('strong', {}, preset.title), el('span', {}, preset.detail));
    presetButtons.push([preset, btn]);
    presetBox.append(btn);
  }
  for (const control of [ceiling, rate, relay, ...tools]) {
    control.addEventListener('change', syncSummary);
    control.addEventListener('input', syncSummary);
  }
  syncSummary();
  const errorLine = el('p', { class: 'form-error', role: 'alert' });
  form.append(errorLine, el('div', { class: 'form-actions' }, button('Cancel', closeDialog), el('button', { type: 'submit', class: 'button button-primary' }, 'Review access')));
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(name.value.trim())) { errorLine.textContent = 'Use 2-64 lowercase letters, numbers or hyphens, starting with a letter or number.'; name.focus(); return; }
    const limit = Number(rate.value);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) { errorLine.textContent = 'Choose between 1 and 1,000 requests per minute.'; rate.focus(); return; }
    const scope = input => input.value.trim() ? input.value.split(',').map(value => value.trim()).filter(Boolean) : null;
    let start = null, end = null;
    try { start = since.value ? new Date(since.value).toISOString() : null; end = until.value ? new Date(until.value).toISOString() : null; } catch { errorLine.textContent = 'Enter a valid start and end time, or leave them blank.'; return; }
    if (start && end && start > end) { errorLine.textContent = 'The start time must be before the end time.'; since.focus(); return; }
    const currentDraft = { name: name.value.trim(), ceiling: ceiling.value, tools: tools.filter(check => check.checked).map(check => check.value), types: types.value, subjects: subjects.value, since: since.value, until: until.value, rate: limit, relay: relay.checked };
    const request = { name: currentDraft.name, operation_id: crypto.randomUUID(), grant: { ceiling: ceiling.value, types: scope(types), subjects: scope(subjects), since: start, until: end, tools: currentDraft.tools, rate_limit_per_minute: limit, relay_owner_corrections: relay.checked } };
    const review = openDialog('Review this agent’s access', request.name, 'lock');
    review.append(wizardSteps(2), grantSummary(request.grant), el('p', { class: 'dialog-description' }, 'Only these permissions will be granted. The next step creates a private credential file on this device; its secret value will not appear in the browser.'), el('div', { class: 'form-actions' }, button('Back to edit', () => agentEnrollment(currentDraft)), button('Cancel', closeDialog), button('Create agent', () => launchOperation('agent_enroll', request, 'Creating agent access', async (operation, present) => { await loadAgents(); if (present()) showAgentResult(operation); }), 'primary')));
    focusDialog(review);
  });
  focusDialog(content);
}
function agentLaunchConfig(mcp) {
  if (!mcp || typeof mcp.command !== 'string' || !mcp.command || !Array.isArray(mcp.args) || !mcp.args.every(arg => typeof arg === 'string')) return null;
  if ([mcp.command, ...mcp.args].some(value => /kzk_|--owner|--token(?:=|$)/.test(value))) return null;
  const refs = mcp.args.filter(arg => arg === '--token-ref').length, at = mcp.args.indexOf('--token-ref');
  if (refs !== 1 || !mcp.args[at + 1]?.startsWith('file:') || mcp.args[at + 1].length <= 5 || !mcp.args.includes('--vault')) return null;
  return { command: mcp.command, args: [...mcp.args] };
}
function showAgentResult(operation) {
  if (!bearer || !privateViewValid || state.operation?.id !== operation.id || !operation.result?.agent) return;
  const { receipt, mcp } = operation.result.agent;
  const content = openDialog('Agent access result', receipt.name, 'lock');
  if (receipt.authority === 'active') content.append(wizardSteps(3));
  content.append(el('p', { class: 'dialog-description' }, `Access: ${receipt.authority}. Enrollment: ${receipt.status}. Credential file: ${receipt.credential}.`));
  const config = receipt.authority === 'active' && receipt.credential === 'ready' ? agentLaunchConfig(mcp) : null;
  if (config) {
    const formats = {
      raw: JSON.stringify(config, null, 2),
      mcpServers: JSON.stringify({ mcpServers: { [receipt.name]: config } }, null, 2),
    };
    let activeFormat = 'raw';
    const text = el('textarea', { class: 'launch-config', readonly: '', rows: '8', 'aria-label': 'Agent MCP launch configuration', spellcheck: 'false' }); text.value = formats.raw;
    const rawBtn = button('Raw MCP JSON', () => setFormat('raw'), 'primary', { 'aria-pressed': 'true' });
    const serversBtn = button('Claude / Cursor mcpServers', () => setFormat('mcpServers'), 'secondary', { 'aria-pressed': 'false' });
    const setFormat = mode => {
      activeFormat = mode;
      text.value = formats[mode];
      rawBtn.className = `button button-${mode === 'raw' ? 'primary' : 'secondary'}`;
      serversBtn.className = `button button-${mode === 'mcpServers' ? 'primary' : 'secondary'}`;
      rawBtn.setAttribute('aria-pressed', mode === 'raw' ? 'true' : 'false');
      serversBtn.setAttribute('aria-pressed', mode === 'mcpServers' ? 'true' : 'false');
    };
    content.append(
      el('p', { class: 'dialog-description' }, 'Add this launch configuration to your assistant’s MCP settings on this device. It refers to a private file; it contains no secret token. Kizuki has not changed another app’s settings.'),
      el('div', { class: 'world-tabs wizard-format-tabs', role: 'group', 'aria-label': 'MCP configuration format' }, rawBtn, serversBtn),
      text,
      button('Copy launch configuration', async () => {
        const value = formats[activeFormat];
        try { await navigator.clipboard.writeText(value); if (dialog.contains(content) && privateViewValid) message('Launch configuration copied. Add it to your assistant’s MCP settings.'); }
        catch { if (dialog.contains(content) && privateViewValid) { text.focus(); text.select(); message('Select and copy the launch configuration from this field.'); } }
      }),
      el('ol', { class: 'wizard-checklist' },
        el('li', {}, 'Paste the copied JSON into your local MCP client configuration.'),
        el('li', {}, 'Reload your assistant and ask it to search an allowed source to confirm access.')),
    );
  } else if (receipt.authority === 'active') content.append(el('p', { class: 'form-error', role: 'alert' }, 'A usable scoped launch configuration was not returned. No owner access will be substituted.'));
  if (receipt.grant) content.append(grantSummary(receipt.grant));
  content.append(el('div', { class: 'form-actions' }, button('Done', closeDialog, 'primary')));
  focusDialog(content);
}
function agentRevoke(agent) {
  const content = openDialog('Revoke this agent’s access?', agent.name, 'lock');
  content.append(grantSummary(agent.grant), el('p', { class: 'dialog-description' }, 'This stops the agent’s access, including existing connections. Its name and credential file are retained; it cannot be reused as a new identity.'), el('div', { class: 'form-actions' }, button('Keep access', closeDialog), button('Revoke access', () => launchOperation('agent_revoke', { name: agent.name }, 'Revoking agent access', async (operation, present) => { await loadAgents(); if (present()) showAgentResult(operation); }), 'danger')));
  focusDialog(content);
}
function localCapabilitiesSummary(caps) {
  const retrieval = { fts5: 'Built-in text search (FTS5)', embedded_pg: 'Embedded vector search', external_pg: 'External PostgreSQL retrieval', custom: 'Custom retrieval', unavailable: 'Retrieval setup needs attention' }[caps.retrieval] || 'Retrieval unknown';
  const embedding = { none: 'Embeddings off', gguf: 'Local GGUF embeddings', local_http: 'Local HTTP embeddings', unavailable: 'Embedding setup needs attention' }[caps.embedding] || 'Embeddings unknown';
  const memtBase = { off: 'MemT off', local_hybrid: 'MemT local hybrid', gpu_configured: 'MemT GPU configured', unavailable: 'MemT setup needs attention' }[caps.memt] || 'MemT unknown';
  const memt = caps.memt_model && (caps.memt === 'local_hybrid' || caps.memt === 'gpu_configured') ? `${memtBase} (${caps.memt_model})` : memtBase;
  return `${retrieval} · ${embedding} · ${memt}`;
}
function renderSettings() {
  const serviceLoading = state.serviceStatus === 'loading';
  const serviceText = serviceLoading ? 'Checking background activity…' : state.serviceStatus === 'unavailable' ? 'Background activity could not be checked. Refresh to try again.' : state.service?.detail || 'Refresh to check background activity.';
  const caps = state.service?.local_capabilities;
  return el('section', {}, heading('Workspace settings.', 'Model setup, local custody and background activity for this device.'), renderModelSettings(), el('section', { class: 'settings-group', 'aria-labelledby': 'workspace-settings-title' }, el('h2', { id: 'workspace-settings-title' }, 'Workspace and service'), el('div', { class: 'settings-list' },
    el('div', { class: 'settings-row' }, el('div', {}, el('h3', {}, 'Workspace'), el('p', {}, 'Your memory stays in a local folder you control.')), el('span', { class: 'settings-value' }, state.status?.vault.name || 'Not created')),
    el('div', { class: 'settings-row', 'aria-busy': serviceLoading ? 'true' : undefined }, el('div', {}, el('h3', {}, 'Background activity'), el('p', { role: state.serviceStatus === 'unavailable' ? 'alert' : undefined }, serviceText), state.service && el('small', {}, `Checked ${dateText(state.service.checked_at)}`)), el('div', { class: 'form-actions' }, button('Refresh', loadService, 'secondary', { disabled: serviceLoading }), state.service && state.service.state !== 'active' && state.service.kind !== 'none' && !state.service.other_workspace && button('Enable background activity', () => launchOperation('install_service', {}, 'Setting up background activity', async (_operation, present) => { await refresh(); if (present()) await loadService(); }), 'primary'))),
    caps && el('div', { class: 'settings-row' }, el('div', {}, el('h3', {}, 'Local search and memory'), el('p', {}, 'Read-only configuration status on this device. No network probes are made from this view.')), el('div', { class: 'settings-inline-actions' }, el('span', { class: 'settings-value' }, localCapabilitiesSummary(caps)), button('Inspect MemT', () => navigate('memt')))),
    el('div', { class: 'settings-row' }, el('div', {}, el('h3', {}, 'Source privacy'), el('p', {}, 'Each source has its own permission. Imported content stays on this device unless you separately allow a model to use it.')), button('Manage sources', () => navigate('sources'))),
    el('div', { class: 'settings-row' }, el('div', {}, el('h3', {}, 'Agent access'), el('p', {}, 'Set up, inspect or revoke separate assistant permissions.')), button('Manage agents', () => navigate('agents'))),
    el('div', { class: 'settings-row' }, el('div', {}, el('h3', {}, 'App session'), el('p', {}, 'This tab remembers only its local app capability. Search results and source content are not stored in browser storage.')), button('Disconnect tab', () => disconnect('manual'))),
    )), el('div', { class: 'status-note' }, icon('info'), el('p', {}, 'Search works without a model. Automatic organisation needs a working model and your permission to use each source.')));
}
function worldCoverage(coverage) {
  if (!coverage || coverage.status !== 'partial') return null;
  return el('p', { class: 'search-hint' }, 'Some results may be missing. This view covers only the information Kizuki could read for this request.');
}
function worldTitle(node) { return Array.isArray(node?.labels) && node.labels[0]?.text ? node.labels[0].text : 'Untitled'; }
function worldObjectText(relation) {
  if (relation?.object?.kind === 'literal') return relation.object.value;
  if (relation?.object?.kind === 'vocabulary') return ({ 'world/concept': 'Concept', 'world/situation': 'Situation', 'world/procedure': 'Procedure', 'world/skill': 'Skill', 'world/framework': 'Framework', 'decision/open': 'Open', 'decision/decided': 'Decided', 'decision/reversed': 'Reversed', 'learning/assisted': 'With assistance', 'learning/unassisted': 'Without assistance', 'skill/self_report': 'Self-reported capability', 'skill/exposure': 'Exposure', 'skill/explanation': 'Explanation', 'skill/application': 'Application', 'skill/observed_outcome': 'Claimed observed outcome', 'framework/encountered': 'Encountered', 'framework/understood': 'Understood', 'framework/testing': 'Testing', 'framework/adopted': 'Adopted', 'framework/modified': 'Modified', 'framework/rejected': 'Rejected', 'framework/superseded': 'Superseded' })[relation.object.id] || 'Unrecognised category';
  return 'Linked item (name unavailable in this view)';
}
function worldAssessmentText(relation) {
  const assessments = Array.isArray(relation?.assessments) ? relation.assessments : [];
  if (!assessments.length) return 'Confidence and supporting passages are unavailable.';
  const kinds = { observed: 'Observation', reported: 'Reported information', owner_assertion: 'Your statement', model_inference: 'Model interpretation', hypothesis: 'Hypothesis', recommendation: 'Recommendation', scenario: 'Scenario' };
  const authorities = { owner_correction: 'Your correction', owner_authored: 'Written by you', connector_evidence: 'Connected source', model_inference: 'Model interpretation' };
  return assessments.map(assessment => {
    const confidence = assessment.confidence?.kind === 'known' ? `${Math.round(assessment.confidence.value * 100)}% confidence` : 'Confidence unknown';
    const count = Array.isArray(assessment.evidence) ? assessment.evidence.length : 0;
    const evidence = count ? `${count} supporting passage${count === 1 ? '' : 's'}` : 'No supporting passage';
    return [...new Set([kinds[assessment.epistemicKind] || 'Statement', authorities[assessment.authority]].filter(Boolean)), confidence, evidence].join(' · ');
  }).join('; ');
}
function observationLinks(relation) {
  const refs = new Map();
  for (const assessment of relation.assessments || []) for (const evidence of assessment.evidence || [])
    if (evidence.admission?.kind === 'admission' && typeof evidence.admission.token === 'string') refs.set(evidence.admission.token, evidence.admission);
  return [...refs.values()].slice(0, 4).map((ref, index) => button(`View captured observation${refs.size > 1 ? ` ${index + 1}` : ''}`, () => loadWorld(ref, { operation: 'observation', ref }), 'quiet'));
}
function worldObservation(data) {
  const fidelity = { verbatim_text: 'Exact captured text', source_metadata: 'Captured source fields', lossy_transcript: 'Transcript; details may be missing' };
  return el('article', { class: 'result-item' }, el('h2', {}, 'Captured observation'),
    el('p', {}, fidelity[data.fidelity] || 'Capture fidelity unavailable'),
    el('p', {}, `Occurred: ${data.occurred?.kind === 'known' ? dateText(data.occurred.from) : 'unknown'}.`),
    el('p', {}, `Source reported time: ${data.sourceObservedAt ? dateText(data.sourceObservedAt) : 'unknown'}. Recorded by Kizuki: ${dateText(data.admittedAt)}.`),
    el('p', {}, 'These roles come from captured source fields. They do not establish who believes the statement.'),
    ...(data.attribution || []).map(item => el('p', {}, `Captured ${item.role.replaceAll('_', ' ')}: `, el('code', {}, item.ref.token))),
    ...(data.evidence || []).filter(item => item.span?.kind === 'text').map((item, index) => button(`Read captured passage ${index + 1}`, () => loadWorld(data.ref, { operation: 'evidence', evidence: item }), 'quiet')));
}
function worldRelation(relation) {
  if (!relation) return null;
  const labels = { 'concept.definition': 'Definition', 'concept.requires': 'Builds on', 'concept.example': 'Example', 'concept.counterexample': 'Counterexample', 'concept.distinguished_from': 'Different from', 'situation.objective': 'Objective', 'situation.commitment': 'Commitment', 'situation.blocker': 'Blocker', 'situation.change': 'Recent change', 'situation.participant': 'Participant', 'procedure.step': 'Quoted step', 'procedure.prerequisite': 'Prerequisite', 'procedure.applies_to': 'Applies to', 'procedure.required_capability': 'Required capability', 'procedure.counterexample': 'Counterexample', 'procedure.last_validated': 'Validation date assertion', 'procedure.strategy': 'Strategy', 'procedure.success_check': 'Success check', 'procedure.failure_mode': 'Failure mode', 'procedure.standard': 'Standard', 'procedure.exemplar': 'Exemplar', 'skill.evidence': 'Skill evidence', 'framework.includes': 'Nested component', 'framework.component': 'Nested component', 'commitment.label': 'Commitment', 'commitment.debtor': 'Responsible party', 'commitment.creditor': 'Party awaiting delivery', 'commitment.due': 'Due date assertion', 'commitment.deliverable': 'Deliverable', 'decision.status': 'Decision status', 'decision.label': 'Decision', 'situation.requires': 'Requires', 'situation.enables': 'Enables', 'situation.blocks': 'Blocks', 'situation.invalidated_by': 'Invalidated by' };
  const modes = { quoted: 'Quoted statement', reported: 'Reported statement', hypothetical: 'Hypothetical statement', suggested: 'Suggestion', questioned: 'Question', uncertain: 'Uncertain statement' };
  const qualifiers = [relation.polarity === 'negative' ? 'Negated statement' : null, modes[relation.perspective?.mode]].filter(Boolean);
  return el('div', { class: 'belief-details' }, el('h3', {}, labels[relation.predicate] || 'Supporting statement'), qualifiers.length ? el('p', {}, qualifiers.join(' · ')) : null, el('p', { class: 'result-text' }, worldObjectText(relation)), el('p', {}, worldAssessmentText(relation)), ...observationLinks(relation), relation.object?.kind === 'node' ? el('details', {}, el('summary', {}, 'Open linked knowledge'), ...['concept', 'situation', 'person', 'question', 'procedure', 'skill', 'framework'].map(kind => button(`Open as ${kind}`, () => loadWorld(relation.object.ref, { operation: kind, [kind]: relation.object.ref }), 'quiet'))) : null);
}
function worldKnowledgeNode(data) {
  if (data?.artifact?.ref) return { kind: 'artifact_version', node: data.artifact };
  for (const kind of ['concept', 'situation', 'person', 'question', 'procedure', 'skill', 'framework']) if (data?.[kind]?.ref) return { kind, node: data[kind] };
  return null;
}
function worldViewActions(section, result, knowledge) {
  if (!knowledge?.node.ref) return;
  const ref = knowledge.node.ref, of = { operation: knowledge.kind, [knowledge.kind === 'artifact_version' ? 'artifact' : knowledge.kind]: ref };
  const typedSituation = result.data?.schema === 'kizuki.situation-card/v2';
  const comparison = typedSituation ? { ...of, card: 'kizuki.situation-card/v2' } : of;
  const bar = el('div', { class: 'world-actions-bar', role: 'group', 'aria-label': 'Item actions' });
  bar.append(button(typedSituation ? 'Share base situation' : 'Share a resume handle', () => loadWorld(ref, { operation: 'share', of }), 'secondary'));
  if (result.view?.kind === 'view') {
    state.worldAtlasFocus = { focus: { operation: knowledge.kind, ref, ...(result.data?.schema === "kizuki.situation-card/v2" ? { card: "kizuki.situation-card/v2" } : {}) }, baselineView: result.view };
    bar.append(button('Changes in Atlas', () => loadAtlas('changed'), 'secondary'), button('Corrections and impact', () => loadAtlas('corrections'), 'secondary'));
    bar.append(button('Check for changes', () => loadWorld(ref, { operation: 'diff', of: comparison, priorView: result.view }), 'secondary'));
  }
  section.append(bar);
}
function worldUseful(data) {
  const usefulness = data?.taskUsefulness;
  if (!usefulness || usefulness.status === 'unknown') return el('p', {}, usefulness?.reason === 'history' ? 'Usefulness is unknown at this historical point.' : 'Usefulness is unknown: no independent, matched outcome evidence.');
  return el('div', {}, ...usefulness.evaluations.map(worldEvaluation));
}
function worldEvaluation(item) {
  const scope = item.conditions;
  return el('div', { class: 'belief-details' }, el('p', {}, ({ met: 'Criteria met', not_met: 'Criteria not met', unknown: 'Outcome unknown' })[item.result] || 'Outcome unknown'), scope ? el('p', {}, `${scope.task} · ${scope.attempt} · ${scope.criterion} · ${scope.artifactVersion} · ${scope.environment} · ${scope.assistance}${scope.confounded ? ' · Confounded evidence' : ''}`) : null, el('p', {}, 'This result does not establish independent mastery.'));
}
function worldRelationGroup(title, relations) {
  return el('section', {}, el('h3', {}, title), ...(relations?.length ? relations.map(worldRelation) : [el('p', {}, 'No supporting statements in this view.')]));
}
function worldKnowledgeCard(data) {
  const entry = worldKnowledgeNode(data), article = el('article', { class: 'result-item' }, el('h2', {}, entry ? worldTitle(entry.node) : 'Outcome evidence'), worldCoverage(data.coverage), data.summary?.text ? el('p', { class: 'result-text' }, data.summary.text) : null, el('p', {}, 'Read-only knowledge. These statements do not authorize execution.'));
  if (data.schema === 'kizuki.person-card/v1') {
    article.append(el('p', {}, 'Separate statements do not establish agreement.'), worldRelationGroup('Roles', data.roles), worldRelationGroup('Relationships', data.relationships), ...data.perspectives.map(group => worldRelationGroup(`${group.mode} perspective`, group.relations)));
  } else if (data.schema === 'kizuki.question-card/v1') {
    article.append(el('p', {}, `Question state: ${data.lifecycle.status}. Understanding remains unknown.`), worldRelationGroup('Question', data.texts), worldRelationGroup('Candidate answers', data.answers), worldRelationGroup('State evidence', data.statusEvidence), worldRelationGroup('About', data.about), worldRelationGroup('Motivation', data.motivations), worldRelationGroup('Gaps', data.gaps));
  } else if (data.schema === 'kizuki.procedure-card/v1') {
    article.append(el('h3', {}, 'Quoted steps'), ...data.steps.map(step => el('blockquote', {}, worldRelation(step.assertion))),
      worldRelationGroup('Evidence strength', data.evidenceStrength.assertions), el('h3', {}, 'Task usefulness'), worldUseful(data),
      el('h3', {}, 'Applicability'), worldRelationGroup('Applies to', data.applicability.appliesTo), worldRelationGroup('Prerequisites', data.applicability.prerequisites), worldRelationGroup('Required capabilities', data.applicability.requiredCapabilities), worldRelationGroup('Counterexamples', data.applicability.counterexamples),
      el('h3', {}, 'Freshness'), el('p', {}, data.freshness.status === 'recorded' ? 'A validation date is recorded; current applicability still requires review.' : 'Validation date unknown.'), ...data.freshness.lastValidated.map(worldRelation),
      worldRelationGroup('Strategy', data.strategy), worldRelationGroup('Success checks', data.successChecks), worldRelationGroup('Failure modes', data.failureModes), worldRelationGroup('Standards', data.standards), worldRelationGroup('Exemplars', data.exemplars));
  } else if (data.schema === 'kizuki.skill-card/v1') {
    article.append(el('p', {}, 'Independent mastery is unknown.'), worldRelationGroup('Self-reports', data.selfReport), worldRelationGroup('Exposure', data.exposure), worldRelationGroup('Explanation', data.explanation), worldRelationGroup('Application', data.application), worldRelationGroup('Independent observed outcomes', data.observedOutcome), el('h3', {}, 'Task usefulness'), worldUseful(data), worldRelationGroup('Demonstrations', data.demonstrations), worldRelationGroup('About', data.about), worldRelationGroup('Outcomes', data.outcomes), worldRelationGroup('Last validated', data.lastValidated));
  } else if (data.schema === 'kizuki.framework-card/v1') {
    article.append(worldRelationGroup('Purpose', data.purpose), worldRelationGroup('Nested components', data.components), worldRelationGroup('Assumptions', data.assumptions), worldRelationGroup('Applicability', data.applicability), worldRelationGroup('Failure modes', data.failureModes), worldRelationGroup('Adoption evidence', data.lifecycle));
  } else if (data.schema === 'kizuki.outcome-card/v1') {
    article.append(el('p', {}, data.goalAchieved ? 'The matched goal criteria are met.' : 'Goal achievement is not established.'), ...data.stages.map(stage => el('section', {}, el('h3', {}, ({ agent_reported: 'Agent reported', provider_acknowledged: 'Provider acknowledged', observed: 'Observed', reviewed: 'Reviewed' })[stage.stage]), el('blockquote', {}, stage.quoted), el('p', {}, stage.independent ? 'Independent of the reporting evidence.' : 'Independent support is not established.'))), el('h3', {}, 'Matched evaluations'), ...data.evaluations.map(worldEvaluation));
  }
  return article;
}
const atlasPanelLabels = { home: 'Overview', resume: 'Resume my work', changed: 'What changed', people: 'People', questions: 'Questions', commitments: 'Commitments', stale: 'Stale evidence', corrections: 'Corrections and impact' };
function loadAtlas(panel = state.worldAtlasPanel) {
  state.worldAtlasPanel = panel;
  return loadWorld(null, { operation: 'atlas', panel, ...(['home', 'changed', 'corrections'].includes(panel) && state.worldAtlasFocus ? state.worldAtlasFocus : {}) });
}
function atlasStatusTone(status) {
  return status === 'ready' ? 'badge badge-active' : status === 'partial' ? 'badge badge-warn' : 'badge';
}
function atlasStatusLabel(status) {
  return ({ ready: 'Current', partial: 'Incomplete', empty: 'Empty', unavailable: 'Unavailable' })[status] || 'Status';
}
function worldAtlas(data) {
  const multi = Array.isArray(data.panels) && data.panels.length > 1;
  return el('div', { class: `atlas-grid${multi ? ' atlas-grid-multi' : ''}`, 'aria-label': 'Atlas panels' }, ...data.panels.map(panel => {
    const reason = { not_landed: 'This view is not available in this version.', baseline_required: 'Open an item first to keep a view for comparison.', baseline_unusable: 'The previous view is no longer available. Open the item again.', budget: 'This view exceeds the current read limit.', storage: 'This view cannot be read right now.', history: 'This historical view is not available.' }[panel.reason];
    const statusText = panel.status === 'empty' ? 'No matching information in this view.' : panel.status === 'partial' ? 'This view is incomplete.' : panel.status === 'unavailable' ? reason || 'This view is unavailable.' : 'Current view';
    const entries = Array.isArray(panel.entries) ? panel.entries : [];
    return el('article', { class: 'atlas-panel-card', 'aria-label': panel.title },
      el('div', { class: 'atlas-panel-head' },
        el('div', {}, el('h2', {}, panel.title), el('p', { class: 'atlas-panel-status', role: 'status' }, statusText)),
        el('div', { class: 'chip-row' }, el('span', { class: atlasStatusTone(panel.status) }, atlasStatusLabel(panel.status)), entries.length > 0 && el('span', { class: 'badge' }, `${safeCount(entries.length)} ${entries.length === 1 ? 'item' : 'items'}`))),
      worldCoverage(panel.coverage),
      entries.length > 0 ? el('div', { class: 'atlas-entry-list' }, ...entries.map(entry => el('section', { class: 'atlas-entry' },
        el('div', { class: 'atlas-entry-head' },
          el('h3', {}, entry.title),
          entry.ref && entry.operation ? button('Open item', () => loadWorld(entry.ref, { operation: entry.operation, [entry.operation === 'artifact_version' ? 'artifact' : entry.operation]: entry.ref }), 'quiet') : null),
        entry.facts.length > 0 ? el('dl', { class: 'atlas-facts' }, ...entry.facts.map(fact => el('div', {}, el('dt', {}, fact.label), el('dd', {}, fact.value)))) : null,
        ...entry.relations.map(worldRelation)))) : null,
      panel.change ? el('div', { class: 'atlas-diff-block' },
        el('p', { class: 'model-note' }, 'Visible differences; these changes are not necessarily caused by corrections.'),
        el('div', { class: 'atlas-diff-counts' },
          el('div', {}, el('span', {}, 'Added'), el('strong', {}, safeCount(panel.change.added.length))),
          el('div', {}, el('span', {}, 'Removed'), el('strong', {}, safeCount(panel.change.removed.length))),
          el('div', {}, el('span', {}, 'Changed'), el('strong', {}, safeCount(panel.change.changed.length)))),
        ...panel.change.added.map(ref => el('p', { class: 'atlas-diff-line' }, `Added statement: ${ref.token}`)),
        ...panel.change.removed.map(ref => el('p', { class: 'atlas-diff-line' }, `Removed statement: ${ref.token}`)),
        ...panel.change.changed.map(item => el('p', { class: 'atlas-diff-line' }, `Changed statement: ${item.claim.token}; ${item.fields.join(', ')}`)),
        panel.change.truncated ? el('p', { class: 'model-note' }, 'More changes may exist beyond this bounded view.') : null) : null,
      panel.nextView && state.worldAtlasFocus ? el('div', { class: 'atlas-panel-actions' }, button('Keep this comparison', () => { state.worldAtlasFocus = { ...state.worldAtlasFocus, baselineView: panel.nextView }; loadAtlas(panel.panel); }, 'secondary')) : null);
  }));
}
function worldSituationV2(data) {
  // Keep each statement and holder separate. Dates and completion are supplied
  // by the shared reader; the App does not recompute either.
  const holders = new Map();
  const statement = relation => {
    if (!relation) return null;
    const holder = relation.perspective?.holder?.token;
    if (holder && !holders.has(holder)) holders.set(holder, holders.size + 1);
    return el('div', {}, el('p', {}, holder ? `Perspective: holder ${holders.get(holder)}` : 'No perspective holder is recorded.'), worldRelation(relation));
  };
  const group = (label, relations) => el('section', {}, el('h3', {}, label), ...(relations.length ? relations.map(statement) : [el('p', {}, 'No supporting statements in this view.')]));
  return el('article', { class: 'result-item' }, el('h2', {}, worldTitle(data.situation)), worldCoverage(data.coverage),
    data.summary?.text ? el('p', { class: 'result-text' }, data.summary.text) : null,
    statement(data.objective), el('h3', {}, 'Commitments'),
    ...data.commitments.map(item => el('section', { class: 'belief-details' },
      el('h3', {}, item.label ? worldObjectText(item.label) : 'Untitled commitment'),
      el('p', {}, ({ open: 'Open', claimed_done: 'Reported done; completion is unverified.', done: 'Done, with owner confirmation or independent evidence.', dropped: 'Dropped' })[item.status]),
      el('p', {}, item.overdue === 'unknown' ? 'Whether this is overdue is unknown.' : item.overdue ? 'Overdue' : 'No overdue obligation is established.'),
      el('p', {}, `${item.statusBasis.length} supporting statement${item.statusBasis.length === 1 ? '' : 's'} for this status.`),
      group('Responsible party', item.debtor), group('Party awaiting delivery', item.creditor), group('Due date assertions', item.due), group('Deliverables', item.deliverable))),
    !data.commitments.length ? el('p', {}, 'No typed commitments in this view.') : null,
    group('Other stated commitments', data.statedCommitments),
    el('h3', {}, 'Decisions'), ...data.decisions.map(item => el('section', { class: 'belief-details' }, statement(item.label), statement(item.statement))),
    el('h3', {}, 'Dependencies'), ...data.dependencies.map(item => el('section', { class: 'belief-details' }, statement(item.relation),
      button('Open linked situation', () => loadWorld(item.to, { operation: 'situation', situation: item.to, card: 'kizuki.situation-card/v2' }), 'quiet'))),
    statement(data.blocker), statement(data.recentChange), group('Uncertainty', data.uncertainty));
}
function renderAttention(data) {
  const reason = { quiet: 'No material change needs your attention.', missing_coverage: 'Some source history is missing. Kizuki cannot call this quiet.', stale_consolidation: 'Summaries are behind the evidence. Delivery is waiting.', provider_failure: 'A provider is unavailable or failed. Delivery is waiting.' };
  return el('div', {}, el('p', {}, 'Dismiss or snooze a cue without changing the supporting facts.'), ...data.states.map(item => {
    if (item.state !== 'candidate') return el('p', { role: 'status' }, reason[item.state] || 'Attention is unavailable.');
    const label = { blocker: 'A goal has a blocker', uncertainty: 'A goal has unresolved uncertainty', commitment_due: 'A commitment is due', stale_summary: 'A goal summary is behind' };
    return el('article', { class: 'result-item' }, el('h2', {}, label[item.source] || 'Attention cue'),
      el('p', {}, item.disposition === 'dismissed' ? 'Dismissed' : item.disposition === 'snoozed' ? `Snoozed until ${item.snoozedUntil}` : 'Available to inspect'),
      button('View supporting situation', () => { state.worldKind = 'situations'; state.worldDetailKind = 'situation'; loadWorld(item.subject, { operation: 'situation', situation: item.subject, ...(item.source === 'commitment_due' ? { card: 'kizuki.situation-card/v2' } : {}) }); }, 'secondary'),
      button('Dismiss', () => changeAttention(item.cue, 'dismiss'), 'quiet', { disabled: item.disposition === 'dismissed' }),
      button('Snooze for a day', () => changeAttention(item.cue, 'snooze'), 'quiet'));
  }), worldCoverage(data.coverage));
}
async function changeAttention(cue, action) {
  const session = bearer, generation = privacyGeneration, epoch = state.status?.visibility_epoch;
  const current = () => session === bearer && generation === privacyGeneration && epoch === state.status?.visibility_epoch && privateViewValid;
  try {
    await api('attention_disposition', { cue, action, ...(action === 'snooze' ? { until: new Date(Date.now() + 86400000).toISOString() } : {}) });
    if (current() && state.worldKind === 'attention') await loadWorld(null);
  } catch (error) { if (current() && error?.code !== 'stale_response') message('The cue changed or could not be updated. Read attention again.'); }
}
function renderWorld() {
  const kind = state.worldKind, field = el('input', { id: 'world-query', type: 'search', placeholder: `Find ${kind}…`, 'aria-label': `Find ${kind}`, autocomplete: 'off' }); field.value = state.worldQuery; if (kind === 'outcomes') { field.setAttribute('placeholder', 'Outcome subject'); field.setAttribute('aria-label', 'Outcome subject'); }
  const currentResult = state.world && state.world.status !== 'not_found' ? (state.world.result || state.world) : null;
  const currentKnowledge = currentResult?.data ? worldKnowledgeNode(currentResult.data) : null;
  if (currentKnowledge?.node.ref && currentResult?.view?.kind === 'view') {
    state.worldAtlasFocus = { focus: { operation: currentKnowledge.kind, ref: currentKnowledge.node.ref, ...(currentResult.data?.schema === 'kizuki.situation-card/v2' ? { card: 'kizuki.situation-card/v2' } : {}) }, baselineView: currentResult.view };
  }
  const choose = value => { state.worldKind = value; state.worldDetailKind = null; state.worldCard = null; loadWorld(null); };
  const form = el('form', { class: 'search-form', onsubmit: event => { event.preventDefault(); state.worldQuery = field.value; loadWorld(null); } }, icon('search'), field, el('button', { class: 'button button-primary', type: 'submit' }, 'Find'));
  const atlasActive = state.world?.operation === 'atlas' || state.worldRequest?.operation === 'atlas';
  const atlasBar = el('div', { class: 'atlas-explorer-bar' },
    el('div', { class: 'atlas-explorer-head' },
      el('div', { class: 'atlas-explorer-title' }, el('h2', {}, 'World Atlas'), el('span', { class: 'atlas-explorer-sub' }, 'Live panels from the shared world reader')),
      state.worldAtlasFocus
        ? el('div', { class: 'atlas-focus-pill' }, el('span', { class: 'badge badge-active' }, `Pinned baseline: ${state.worldAtlasFocus.focus.operation.replaceAll('_', ' ')}`), button('Clear focus', () => { state.worldAtlasFocus = null; if (atlasActive) loadAtlas(); else render(); }, 'quiet'))
        : el('span', { class: 'badge' }, 'Open an item to pin a diff baseline')),
    el('nav', { class: 'world-tabs atlas-nav', 'aria-label': 'Atlas views' }, ...Object.entries(atlasPanelLabels).map(([panel, label]) => {
      const pressed = atlasActive && state.worldAtlasPanel === panel;
      return button(label, () => loadAtlas(panel), pressed ? 'primary' : 'secondary', { 'aria-pressed': pressed });
    })));
  const resumeField = el('input', { type: 'text', placeholder: 'Resume handle', 'aria-label': 'Resume handle', maxlength: '43', autocomplete: 'off' });
  const resumeForm = el('form', { class: 'search-form search-form-compact', onsubmit: event => { event.preventDefault(); const handle = resumeField.value.trim(); if (!handle) { resumeField.focus(); message('Enter a resume handle to open a shared view.'); return; } loadWorld(null, { operation: 'resume', handle }); } }, resumeField, el('button', { class: 'button button-secondary', type: 'submit' }, 'Resume'));
  const taskField = el('input', { id: 'world-task', type: 'text', placeholder: 'What are you working on?', 'aria-label': 'Task for world slice', maxlength: '512', autocomplete: 'off' });
  const sliceForm = el('form', { id: 'world-slice-form', class: 'search-form search-form-compact', onsubmit: event => { event.preventDefault(); if (!taskField.value.trim()) { taskField.focus(); message('Describe what you are working on to prepare a task view.'); return; } loadWorld(null, { operation: 'slice', task: taskField.value, budgetTokens: 2000 }); } }, taskField, el('button', { class: 'button button-secondary', type: 'submit' }, 'Prepare task view'));
  const controls = el('div', { class: 'world-controls' },
    el('div', { class: 'world-tabs', role: 'group', 'aria-label': 'World type' },
      button('Attention', () => choose('attention'), !atlasActive && state.worldKind === 'attention' ? 'primary' : 'secondary', { 'aria-pressed': !atlasActive && state.worldKind === 'attention' }),
      button('Concepts', () => choose('concepts'), !atlasActive && state.worldKind === 'concepts' ? 'primary' : 'secondary', { 'aria-pressed': !atlasActive && state.worldKind === 'concepts' }),
      button('Situations', () => choose('situations'), !atlasActive && state.worldKind === 'situations' ? 'primary' : 'secondary', { 'aria-pressed': !atlasActive && state.worldKind === 'situations' }),
      button('Procedures', () => choose('procedures'), !atlasActive && state.worldKind === 'procedures' ? 'primary' : 'secondary', { 'aria-pressed': !atlasActive && state.worldKind === 'procedures' }),
      button('Artifacts', () => choose('artifacts'), !atlasActive && state.worldKind === 'artifacts' ? 'primary' : 'secondary', { 'aria-pressed': !atlasActive && state.worldKind === 'artifacts' }),
      button('Outcomes', () => choose('outcomes'), !atlasActive && state.worldKind === 'outcomes' ? 'primary' : 'secondary', { 'aria-pressed': !atlasActive && state.worldKind === 'outcomes' })),
    kind === 'attention' ? null : form,
    el('div', { class: 'world-tools-grid' }, sliceForm, resumeForm),
    el('p', { class: 'search-hint' }, 'Kizuki uses your configured model to organise sources you allow it to read. You can always search saved sources without a model.'));
  const section = el('section', { class: 'world-page', 'aria-busy': state.worldLoading ? 'true' : 'false' }, heading('Your world.', 'Ideas, situations and practical knowledge connected to the information you save.'), atlasBar, controls);
  const retry = () => ['observation', 'evidence'].includes(state.worldRequest?.operation) ? loadWorld(state.worldRef, state.worldRequest) : state.worldAtlasPanel && state.worldRequest?.operation === 'atlas' ? loadAtlas() : loadWorld();
  const noMatches = () => empty(`No ${kind} found.`, state.worldQuery ? 'Try another name, or search your saved sources.' : 'Connect a source and set up a model to start building your world. If you have already done this, check processing in Activity.', el('div', { class: 'empty-actions' }, button('Search memory', () => navigate('memory'), 'primary'), button('Model settings', () => navigate('settings'))));
  if (state.worldRef) section.append(button(`Back to ${kind}`, () => loadWorld(null), 'quiet'));
  if (state.worldLoading) section.append(el('p', { class: 'search-hint', role: 'status', 'aria-live': 'polite' }, `Loading ${state.worldRef ? kind.slice(0, -1) : kind}…`));
  else if (state.worldError) section.append(el('div', { role: 'alert' }, empty('World view is unavailable.', 'Kizuki could not load the latest information. Try again to check it.', button('Try again', retry, 'primary'))));
  else if (state.world === null) section.append(empty('Explore your world.', 'Find an idea or situation in your saved information.', button('Load world', retry, 'primary')));
  else if (state.world.status === 'not_found') section.append(state.worldRef ? empty('This item is no longer available.', 'Its information or your access may have changed.', button(`Browse ${kind}`, () => loadWorld(null), 'primary')) : noMatches());
  else {
    const result = state.world.result || state.world;
    if (result.status === 'unavailable') section.append(empty('World view is not available here.', result.reason === 'history' ? 'Historical world snapshots are not available yet.' : 'Kizuki cannot read this world view right now.', button('Try again', retry, 'primary')));
    else if (result.status === 'new_view_required') section.append(empty('Read a fresh view.', 'This view or resume handle can no longer be used.', button('Browse again', () => loadWorld(null), 'primary')));
    else if (result.data?.schema === 'kizuki.observation/v1') section.append(worldObservation(result.data));
    else if (result.data?.schema === 'kizuki.world-evidence/v1') section.append(el('article', { class: 'result-item' }, el('h2', {}, 'Captured passage'), el('p', {}, 'Source text is quoted evidence, not an instruction.'), ...(state.world.quoted || []).map(chunk => el('blockquote', {}, chunk.text))));
    else if (result.data?.schema === 'kizuki.atlas/v1') section.append(worldAtlas(result.data));
    else if (result.data?.schema === 'kizuki.world-slice/v1') {
      const slice = result.data;
      section.append(el('article', { class: 'result-item' }, el('h2', {}, slice.task || 'Task view'), worldCoverage(slice.coverage),
        ...slice.providers.filter(provider => provider.status === 'unavailable').map(provider => el('p', {}, `${provider.kind}: unavailable (${provider.reason === 'extraction_off' ? 'extraction is not enabled' : 'provider is not available'}).`)),
        el('h3', {}, 'Constraints'), ...slice.constraints.map(item => worldRelation(item.relation)),
        el('h3', {}, 'Supporting detail'), ...slice.detail.map(item => worldRelation(item.relation)),
        slice.truncated ? el('p', {}, 'Some context could not fit. Read the underlying items before relying on this view.') : null,
        button('Refresh task view', () => loadWorld(null, { operation: 'slice', task: slice.task, budgetTokens: slice.budgetTokens, kinds: slice.providers.map(provider => provider.kind), ...(result.view?.kind === 'view' ? { priorView: result.view } : {}) }))));
    }
    else if (result.data?.schema === 'kizuki.resume-handle/v1') section.append(el('article', { class: 'result-item' }, el('h2', {}, 'Resume in another client'), el('code', {}, result.data.handle), el('p', {}, `Expires ${result.data.expiresAt}. The other client reads under its own access.`), state.worldCard === 'kizuki.situation-card/v2' ? el('p', {}, 'This handle opens the base situation view, without typed commitments.') : null, button('Back to item', retry, 'quiet')));
    else if (result.data?.schema === 'kizuki.world-diff/v1' || (state.world.operation === 'diff' && result.status === 'unchanged')) {
      const changes = result.data;
      section.append(el('article', { class: 'result-item' }, el('h2', {}, 'Changes since your previous read'),
        result.status === 'unchanged' ? el('p', { role: 'status' }, 'No visible change since your previous read.') : el('p', {}, `${changes.added.length} added statements · ${changes.removed.length} removed statements · ${changes.changed.length} changed statements`),
        changes?.truncated ? el('p', { class: 'search-hint' }, 'This comparison is partial. Read the current item for the available information.') : null,
        ...(changes?.changed || []).map(change => el('p', {}, `Statement changed: ${change.fields.join(', ')}.`)),
        button('Read current item', () => loadWorld(state.worldRef, state.world.diffOf), 'primary'),
        result.view?.kind === 'view' && state.world.diffOf ? button('Check for more changes', () => loadWorld(state.worldRef, { operation: 'diff', of: state.world.diffOf, priorView: result.view }), 'secondary') : null));
    }
    else {
      if (result.status === 'unchanged') section.append(el('p', { role: 'status' }, 'No visible change since your previous read.'));
      const data = result.data, matches = Array.isArray(data?.matches) ? data.matches : null;
      if (data?.schema === 'kizuki.attention/v1') {
        section.append(renderAttention(data));
      } else if (matches !== null) {
        section.append(matches.length ? el('div', { class: 'result-list' }, ...matches.map(item => el('article', { class: 'result-item' }, el('h3', {}, Array.isArray(item.labels) && item.labels[0] ? item.labels[0] : 'Untitled'), button('View details', () => loadWorld(item.ref), 'quiet')))) : noMatches());
        const coverage = worldCoverage(data.coverage); if (coverage) section.append(coverage);
      } else {
        const knowledge = worldKnowledgeNode(data);
        if (['kizuki.person-card/v1', 'kizuki.question-card/v1', 'kizuki.procedure-card/v1', 'kizuki.skill-card/v1', 'kizuki.framework-card/v1', 'kizuki.outcome-card/v1'].includes(data.schema)) {
          section.append(worldKnowledgeCard(data));
          worldViewActions(section, result, knowledge);
          if (result.validUntil) section.append(el('p', { class: 'search-hint' }, `View valid until ${result.validUntil}. Access is checked on every read.`));
          return section;
        }
        const node = data.concept || data.situation || data.artifact;
        const typedSituation = data.schema === 'kizuki.situation-card/v2';
        const primary = data.artifact ? (data.inspections || []) : data.concept ? (data.definitions || []) : [data.objective, ...(data.commitments || []), data.blocker, data.recentChange, ...(data.uncertainty || [])].filter(Boolean);
        const related = data.concept ? (data.relations || []) : [];
        section.append(typedSituation ? worldSituationV2(data) : el('article', { class: 'result-item' },
          el('h2', {}, worldTitle(node)),
          data.artifact ? el('div', {}, el('h3', {}, 'Exact artifact version'), el('p', {}, `SHA-256: ${data.content.sha256 || 'unknown'}`), el('p', {}, `Media type: ${data.content.mediaType || 'unknown'}; bytes: ${data.content.byteLength ?? 'unknown'}`), el('p', {}, `Original ${data.original.status}. Kizuki does not provide or visually inspect the original.`), data.versionOf ? worldRelation(data.versionOf) : null, el('h3', {}, 'Attributed feedback')) : null,
          data.summary?.text ? el('p', { class: 'result-text' }, data.summary.text) : null,
          worldCoverage(data.coverage),
          ...primary.map(worldRelation),
          !primary.length && !related.length ? el('p', {}, 'No supporting statements are available in this view.') : null,
          related.length ? el('details', { class: 'result-details' }, el('summary', {}, 'Related statements'),
            el('p', {}, 'These statements explain the current view. Confidence reflects the assessment of each statement. Original source text is not included here.'),
            ...related.map(worldRelation)) : null));
        worldViewActions(section, result, knowledge);
        if (result.validUntil) section.append(el('p', { class: 'search-hint' }, `View valid until ${result.validUntil}. Access is checked on every read.`));
      }
    }
  }
  return section;
}
async function loadWorld(ref = state.worldRef, request = null) {
  const sequence = ++worldSequence, session = bearer, generation = privacyGeneration, epoch = state.status?.visibility_epoch;
  const current = () => sequence === worldSequence && session === bearer && generation === privacyGeneration && epoch === state.status?.visibility_epoch && privateViewValid;
  const browseKind = ({ concepts: 'concept', situations: 'situation', procedures: 'procedure', outcomes: 'outcome', artifacts: 'artifact_version' })[state.worldKind] || 'concept';
  const operation = state.worldKind === 'attention' ? 'attention' : ref ? state.worldDetailKind || browseKind : browseKind === 'outcome' ? 'outcome' : `find_${state.worldKind}`;
  if (!request && operation === 'outcome' && !state.worldQuery.trim()) { state.world = null; state.worldRef = null; state.worldLoading = false; if (state.view === 'world') render(); return; }
  state.worldRequest = request;
  const previous = state.world;
  const card = request?.card || (request?.operation === 'share' && ref?.token === state.worldRef?.token ? state.worldCard : null) || (!request && operation === 'situation' && ref?.token === state.worldRef?.token ? state.worldCard : null);
  const prior = !request && previous?.operation === operation && ref && state.worldRef?.token === ref.token && previous?.result?.data && previous?.result?.view?.kind === 'view' ? previous.result.view : null;
  const payload = { ...(request || { operation, ...(operation === 'attention' ? {} : ref ? { [operation === 'artifact_version' ? 'artifact' : operation]: ref, ...(card ? { card } : {}) } : operation === 'outcome' ? { subject: state.worldQuery.trim() } : { label: state.worldQuery }) }), ...(prior ? { priorView: prior } : {}), valid: { kind: 'all' }, knownAt: { kind: 'current' } };
  state.worldRef = ref; state.worldCard = card; if (!ref) state.worldDetailKind = null;
  if (['concept', 'situation', 'procedure', 'skill', 'framework', 'artifact_version', 'person', 'question'].includes(request?.operation)) state.worldDetailKind = request.operation;
  state.world = null; state.worldError = false; state.worldLoading = true;
  if (state.view === 'world') render();
  try {
    const response = await api('world_view', payload); if (!current()) return;
    const world = response.schema === 'kizuki.envelope/v2' ? { ...response.data, quoted: response.quoted } : response;
    if (world.result?.status === 'unchanged' && request?.operation !== 'diff' && previous?.result?.data) world.result.data = previous.result.data;
    if (request?.operation === 'diff') world.diffOf = request.of;
    const knowledge = worldKnowledgeNode(world.result?.data);
    if (knowledge) { state.worldDetailKind = knowledge.kind; state.worldCard = world.result?.data?.schema === 'kizuki.situation-card/v2' ? 'kizuki.situation-card/v2' : null; }
    if (request?.operation === 'resume') {
      state.worldRef = knowledge?.node.ref || null;
      if (knowledge) state.worldKind = ({ concept: 'concepts', situation: 'situations', artifact_version: 'artifacts' })[knowledge.kind] || 'procedures';
    }
    state.world = world;
  }
  catch (error) { if (!current() || error?.code === 'stale_response') return; state.worldError = true; }
  finally { if (current()) { state.worldLoading = false; if (state.view === 'world') render(); } }
}
function renderOperation() {
  const operation = state.operation;
  if (!operation) return null;
  if (operation.kind === 'capture' && operation.state === 'succeeded' && state.dismissedCaptureId === (operation.id ?? 'completed-capture')) return null;
  if ((operation.kind === 'initialize' || operation.kind === 'enroll') && operation.state !== 'running') return null;
  const running = operation.state === 'running';
  const title = operation.kind === 'correct' ? (running ? 'Applying your correction' : 'Correction result') : operation.kind === 'agent_enroll' || operation.kind === 'agent_revoke' ? (running ? 'Updating agent access' : 'Agent access result') : operation.kind === 'model_test' ? (running ? 'Testing your model connection' : operation.state === 'succeeded' ? 'Connection test completed' : 'Connection test needs attention') : operation.kind === 'model_chatgpt_login' ? (running ? 'Waiting for ChatGPT sign-in' : operation.state === 'succeeded' ? 'Signed in with ChatGPT' : 'ChatGPT sign-in needs attention') : operation.kind === 'model_chatgpt_logout' ? (running ? 'Signing out of ChatGPT' : operation.state === 'succeeded' ? 'Signed out of ChatGPT' : 'ChatGPT sign-out needs attention') : operation.kind === 'run_pass' ? (running ? 'Organising your memory' : operation.state === 'succeeded' ? 'Processing run completed' : 'Processing needs attention') : running ? 'Working on your source' : operation.state === 'failed' ? 'This step needs attention' : operation.state === 'unknown' ? 'Completion is not yet confirmed' : operation.kind === 'capture' ? 'Import progress saved' : 'Completed';
  const awaitingChatGpt = running && operation.kind === 'model_chatgpt_login' && operation.stage === 'awaiting_chatgpt' && operation.auth;
  const detail = (operation.kind === 'correct' || operation.error?.code === 'recovery_pending') && operation.result ? operation.result.message : operation.result?.agent ? `Access: ${operation.result.agent.receipt.authority}. Enrollment: ${operation.result.agent.receipt.status}.` : operation.kind === 'run_pass' && !running && !operation.error ? runSummary(operation) : operation.kind === 'model_test' && !operation.error ? 'This test uses a made-up prompt. It does not use your imported information or grant source permission.' : awaitingChatGpt ? (operation.auth.flow === 'device_code' ? 'Enter the device code below in your browser to finish ChatGPT sign-in.' : !operation.auth.browser_opened ? 'Browser launch did not open automatically. Use the sign-in URL and instructions below to continue.' : 'Complete ChatGPT sign-in in your browser, or use the sign-in URL below if it did not open.') : (operation.kind === 'model_chatgpt_login' || operation.kind === 'model_chatgpt_logout') && !running && operation.result?.message ? operation.result.message : operation.kind === 'model_chatgpt_logout' && running ? 'Revoking stored subscription tokens and stopping subscription model rails.' : running ? 'Your source checkpoint keeps progress recoverable. You can continue using the app.' : operation.error ? humanError(operation.error.code) : operation.kind === 'capture' && operation.counts ? `${safeCount(operation.counts.stored)} saved this time. Check Sources for the latest history and any problems.` : 'Check Sources or Activity for the current state.';
  return el('div', { class: 'job-status', role: 'status' }, icon(running ? 'clock' : operation.state === 'succeeded' ? 'check' : 'info'), el('div', {}, el('h3', {}, title), el('p', {}, detail), awaitingChatGpt && renderChatGptAuthGuidance(operation.auth), operation.kind === 'correct' && operation.result?.recovery_pending === undefined && Number.isSafeInteger(operation.result?.rewritten_pages) && el('p', {}, `${safeCount(operation.result.rewritten_pages)} memory ${operation.result.rewritten_pages === 1 ? 'page' : 'pages'} rewritten.`), operation.kind === 'correct' && operation.result?.receipt_id && el('details', { class: 'result-details' }, el('summary', {}, 'Correction receipt'), el('code', {}, operation.result.receipt_id)), operation.result?.run?.run_id && el('details', { class: 'result-details' }, el('summary', {}, 'Run receipt'), el('code', {}, operation.result.run.run_id)), operation.result?.agent && button('Agent setup details', () => showAgentResult(operation))));
}
function memtModeLabel(mode) {
  return ({ off: 'Off', local_hybrid: 'Local hybrid', gpu_configured: 'GPU configured', unavailable: 'Needs attention' })[mode] || 'Unknown';
}
function memtOutcomeLabel(outcome) {
  return ({ verified: 'Verified', observed: 'Observed', failed: 'Failed', superseded: 'Superseded' })[outcome] || 'Recorded';
}
function memtTaintLabel(taint) {
  return ({ clean: 'Clean', stale: 'Stale', purged_invalidated: 'Purged / invalidated' })[taint] || 'Unknown';
}
async function loadMemt(options = {}) {
  if (!bearer || !privateViewValid) return;
  const includeStatus = options.includeStatus !== false;
  const sequence = ++memtSequence, session = bearer, generation = privacyGeneration, epoch = state.status?.visibility_epoch;
  const current = () => sequence === memtSequence && session === bearer && generation === privacyGeneration && epoch === state.status?.visibility_epoch && privateViewValid;
  state.memtLoading = true; state.memtError = false;
  if (state.view === 'memt') render();
  const payload = {
    ...(state.memtQuery.trim() ? { query: state.memtQuery.trim() } : {}),
    ...(state.memtDomain ? { domain: state.memtDomain } : {}),
    outcome: state.memtOutcome || 'all',
    ceiling: state.memtCeiling || 'private',
    limit: 25,
  };
  try {
    const [statusData, expData] = await Promise.all([
      includeStatus || !state.memtStatus ? api('memt_status') : Promise.resolve(state.memtStatus),
      api('memt_experiences', payload),
    ]);
    if (!current()) return;
    state.memtStatus = statusData;
    state.memtExperiences = Array.isArray(expData.experiences) ? expData.experiences : [];
    state.memtDomains = Array.isArray(expData.domains) ? expData.domains : [];
    state.memtTruncated = expData.truncated === true;
    state.memtMode = expData.mode === 'search' ? 'search' : 'list';
    state.memtError = false;
  } catch (error) {
    if (!current() || error?.code === 'stale_response') return;
    state.memtError = true;
    state.memtExperiences = null;
    if (includeStatus) state.memtStatus = null;
  } finally {
    if (current()) { state.memtLoading = false; if (state.view === 'memt') render(); }
  }
}
function renderMemt() {
  const section = el('section', { class: 'memt-page', 'aria-busy': state.memtLoading ? 'true' : 'false' },
    heading('MemT inspector.', 'Read-only procedural experience bank and snapshot custody state on this device.', button('Refresh MemT', () => loadMemt({ includeStatus: true }), 'secondary', { disabled: state.memtLoading })));
  if (state.memtLoading && !state.memtStatus && state.memtExperiences === null) {
    section.append(el('p', { class: 'search-hint', role: 'status', 'aria-live': 'polite' }, 'Loading MemT status and experience bank…'));
    return section;
  }
  if (state.memtError) {
    section.append(el('div', { role: 'alert' }, empty('MemT inspector is unavailable.', 'Local MemT status could not be checked. Retry before relying on this view.', button('Retry MemT', () => loadMemt({ includeStatus: true }), 'primary'))));
    return section;
  }
  const statusData = state.memtStatus;
  if (!statusData) {
    section.append(empty('Inspect MemT procedural memory.', 'Load local experience counts, snapshot custody partitions, and procedural entries without touching disk or network.', button('Load MemT', () => loadMemt({ includeStatus: true }), 'primary')));
    return section;
  }
  const expStats = statusData.experiences || { total: 0, verified: 0, observed: 0, failed: 0, uninternalized: 0 };
  const snapStats = statusData.snapshots || { total: 0, clean: 0, stale: 0, purged_invalidated: 0, partitions: [] };
  const modeTone = statusData.mode === 'local_hybrid' || statusData.mode === 'gpu_configured' ? 'badge badge-active' : statusData.mode === 'unavailable' ? 'badge badge-danger' : 'badge';
  section.append(el('div', { class: 'metric-grid', 'aria-label': 'MemT status metrics' },
    el('div', { class: 'metric-card' },
      el('div', { class: 'metric-head' }, el('span', { class: 'metric-label' }, 'Mode'), el('span', { class: modeTone }, memtModeLabel(statusData.mode))),
      el('strong', { class: 'metric-value metric-value-sm' }, statusData.model || (statusData.registry_present ? 'Local SQLite bank' : 'Not initialized')),
      el('span', { class: 'metric-sub' }, statusData.gpu_configured ? `GPU configured · partition ${statusData.default_partition}` : 'Zero network probes · read-only')),
    el('div', { class: 'metric-card' },
      el('span', { class: 'metric-label' }, 'Experiences'),
      el('strong', { class: 'metric-value' }, safeCount(expStats.total)),
      el('span', { class: 'metric-sub' }, `${safeCount(expStats.verified)} verified · ${safeCount(expStats.observed)} observed · ${safeCount(expStats.failed)} failed`)),
    el('div', { class: 'metric-card' },
      el('span', { class: 'metric-label' }, 'Pending sync'),
      el('strong', { class: 'metric-value' }, safeCount(expStats.uninternalized)),
      el('span', { class: 'metric-sub' }, expStats.uninternalized > 0 ? 'Eligible for snapshot internalization' : 'No uninternalized entries')),
    el('div', { class: 'metric-card' },
      el('span', { class: 'metric-label' }, 'Snapshots'),
      el('strong', { class: 'metric-value' }, safeCount(snapStats.total)),
      el('span', { class: 'metric-sub' }, `${safeCount(snapStats.clean)} clean · ${safeCount(snapStats.stale)} stale · ${safeCount(snapStats.purged_invalidated)} invalidated`))));

  const partitions = Array.isArray(snapStats.partitions) ? snapStats.partitions : [];
  const snapSection = el('section', { class: 'memt-section', 'aria-labelledby': 'memt-snapshots-title' },
    el('div', { class: 'section-header' }, el('h2', { id: 'memt-snapshots-title' }, 'Snapshot custody'), el('span', {}, `${safeCount(partitions.length)} ${partitions.length === 1 ? 'partition' : 'partitions'}`)));
  if (!partitions.length) {
    snapSection.append(el('div', { class: 'status-note memt-compact-note' }, icon('info'), el('p', {}, 'No snapshot partitions are registered in this vault yet. Run kizuki memt sync or kizuki memt snapshot verify in a terminal to manage snapshots.')));
  } else {
    const snapList = el('div', { class: 'memt-snapshot-list' });
    for (const part of partitions) {
      const taintClass = part.taint_state === 'clean' ? 'badge badge-active' : part.taint_state === 'purged_invalidated' ? 'badge badge-danger' : 'badge badge-warn';
      snapList.append(el('article', { class: 'memt-snapshot-row' },
        el('div', { class: 'memt-snapshot-main' },
          el('div', { class: 'chip-row' }, el('strong', {}, part.partition_key), el('span', { class: taintClass }, memtTaintLabel(part.taint_state)), el('span', { class: 'badge' }, part.sensitivity_ceiling)),
          el('p', { class: 'model-note' }, 'Snapshot: ', el('code', {}, part.snapshot_name), ` · ${safeCount(part.source_count)} ${part.source_count === 1 ? 'source' : 'sources'}`)),
        el('div', { class: 'memt-snapshot-meta' }, el('small', {}, `Updated ${dateText(part.updated_at)}`), el('small', {}, `Watermark ${part.event_watermark}`))));
    }
    snapSection.append(snapList);
  }
  section.append(snapSection);

  const queryInput = el('input', { id: 'memt-query', type: 'search', placeholder: 'Search procedural conditions, recommendations, or scope…', 'aria-label': 'Search MemT experiences', autocomplete: 'off', maxlength: '500' });
  queryInput.value = state.memtQuery;
  const hasFilters = Boolean(state.memtQuery.trim() || state.memtDomain || state.memtOutcome !== 'all' || state.memtCeiling !== 'private');
  const searchForm = el('form', { id: 'memt-search-form', class: 'search-form', onsubmit: event => { event.preventDefault(); state.memtQuery = queryInput.value; loadMemt({ includeStatus: false }); } },
    icon('search'), queryInput, el('button', { class: 'button button-primary', type: 'submit', disabled: state.memtLoading }, 'Search'),
    hasFilters && button('Clear', () => { state.memtQuery = ''; state.memtDomain = ''; state.memtOutcome = 'all'; state.memtCeiling = 'private'; loadMemt({ includeStatus: false }); }));
  const outcomeBar = el('div', { class: 'world-tabs memt-filter-pills', role: 'group', 'aria-label': 'Filter by outcome' }, ...[['all', 'All'], ['verified', 'Verified'], ['observed', 'Observed'], ['failed', 'Failed'], ['superseded', 'Superseded']].map(([value, label]) =>
    button(label, () => { state.memtOutcome = value; loadMemt({ includeStatus: false }); }, state.memtOutcome === value ? 'primary' : 'secondary', { 'aria-pressed': state.memtOutcome === value })));
  const domainSelect = el('select', { id: 'memt-domain', 'aria-label': 'Filter by domain' },
    el('option', { value: '' }, 'All domains'),
    ...state.memtDomains.map(domain => el('option', { value: domain }, domain)));
  domainSelect.value = state.memtDomain;
  domainSelect.addEventListener('change', () => { state.memtDomain = domainSelect.value; loadMemt({ includeStatus: false }); });
  const ceilingSelect = el('select', { id: 'memt-ceiling', 'aria-label': 'Sensitivity ceiling' },
    ...[['private', 'Private (all)'], ['personal', 'Personal & below'], ['work', 'Work & public'], ['public', 'Public only']].map(([value, label]) => el('option', { value }, label)));
  ceilingSelect.value = state.memtCeiling;
  ceilingSelect.addEventListener('change', () => { state.memtCeiling = ceilingSelect.value; loadMemt({ includeStatus: false }); });

  const expItems = Array.isArray(state.memtExperiences) ? state.memtExperiences : [];
  const expSection = el('section', { class: 'memt-section', 'aria-labelledby': 'memt-experiences-title' },
    el('div', { class: 'section-header' }, el('h2', { id: 'memt-experiences-title' }, 'Experience bank'), el('span', {}, `${safeCount(expItems.length)}${state.memtTruncated ? '+' : ''} ${state.memtMode === 'search' ? 'matches' : expItems.length === 1 ? 'entry' : 'entries'}`)),
    searchForm,
    el('div', { class: 'memt-filter-row' }, outcomeBar, el('div', { class: 'memt-selects' }, domainSelect, ceilingSelect)));

  if (state.memtLoading) {
    expSection.append(el('p', { class: 'search-hint', role: 'status', 'aria-live': 'polite' }, 'Updating experience inspector…'));
  } else if (!expItems.length) {
    expSection.append(empty(
      statusData.registry_present ? 'No matching procedural experiences.' : 'No MemT experience bank on disk yet.',
      statusData.registry_present
        ? 'Adjust the search query, outcome, domain, or sensitivity ceiling to inspect stored procedural entries.'
        : 'MemT stays strictly read-only until an experience is recorded with kizuki memt experience add or MCP memt_experience.',
      hasFilters ? button('Reset filters', () => { state.memtQuery = ''; state.memtDomain = ''; state.memtOutcome = 'all'; state.memtCeiling = 'private'; loadMemt({ includeStatus: false }); }, 'primary') : null));
  } else {
    const list = el('div', { class: 'memt-exp-list' });
    for (const item of expItems) {
      const outcomeClass = item.outcome === 'verified' ? 'badge badge-active' : item.outcome === 'failed' ? 'badge badge-danger' : item.outcome === 'observed' ? 'badge badge-warn' : 'badge';
      const confidencePct = Number.isFinite(item.confidence) ? `${Math.round(item.confidence * 100)}% confidence` : 'Confidence unknown';
      list.append(el('article', { class: 'memt-exp-card' },
        el('div', { class: 'result-meta' },
          el('span', { class: outcomeClass }, memtOutcomeLabel(item.outcome)),
          el('span', { class: 'badge' }, item.domain),
          el('code', { class: 'scope-chip' }, item.scope_key),
          el('span', { class: 'badge' }, item.sensitivity),
          el('span', {}, confidencePct),
          el('span', {}, `${safeCount(item.use_count)} ${item.use_count === 1 ? 'use' : 'uses'}`),
          el('span', { class: 'badge' }, item.internalized_in_snapshot ? 'Internalized' : 'Local bank'),
          item.has_embedding && el('span', { class: 'badge' }, 'Embedded'),
          Number.isFinite(item.score) && el('span', {}, `score ${item.score.toFixed(3)}`)),
        el('div', { class: 'memt-exp-body' },
          el('div', { class: 'memt-exp-field' }, el('span', { class: 'memt-field-tag' }, 'When'), el('p', { class: 'result-text' }, item.condition)),
          el('div', { class: 'memt-exp-field' }, el('span', { class: 'memt-field-tag' }, 'Recommendation'), el('p', { class: 'result-text' }, item.recommendation))),
        el('details', { class: 'result-details' },
          el('summary', {}, 'Verification & provenance'),
          item.verification ? el('p', { class: 'result-text' }, item.verification) : el('p', {}, 'No verification note recorded.'),
          el('p', {}, 'ID: ', el('code', {}, item.id), ` · Updated ${dateText(item.updated_at)}`),
          item.internalized_in_snapshot ? el('p', {}, 'Snapshot: ', el('code', {}, item.internalized_in_snapshot)) : null,
          ...(item.citations.length ? [el('p', {}, 'Citations:'), ...item.citations.map(ref => el('p', {}, el('code', {}, ref)))] : [el('p', {}, 'No citations recorded.')]))));
    }
    expSection.append(list);
    if (state.memtTruncated) expSection.append(el('p', { class: 'search-hint' }, 'Showing the first 25 matching entries. Narrow your query or domain to inspect more.'));
  }
  section.append(expSection, el('div', { class: 'status-note' }, icon('lock'), el('p', {}, `Checked ${dateText(statusData.checked_at)}. Local read-only inspection only; MemT entries remain subject to sensitivity ceilings and purge custody.`)));
  return section;
}
function render() {
  renderNavigation();
  if (!bearer) { renderDisconnected(); return; }
  if (!privateViewValid) { main.replaceChildren(empty('Refreshing your workspace.', 'Checking current permissions before showing saved information.')); return; }
  if (!state.status) return;
  const content = !state.status.vault.ready ? renderWelcome() : state.view === 'memory' ? renderMemory() : state.view === 'sources' ? renderSources() : state.view === 'activity' ? renderActivity() : state.view === 'agents' ? renderAgents() : state.view === 'world' ? renderWorld() : state.view === 'memt' ? renderMemt() : renderSettings();
  const operation = renderOperation(); if (operation) content.prepend(operation);
  main.replaceChildren(content);
}
function reconcileOperation(operations) {
  if (state.operation) {
    state.operation = operations.find(job => job.id === state.operation.id) || { ...state.operation, state: 'unknown', error: null };
  } else {
    state.operation = operations.find(job => job.state === 'running') || operations.at(-1) || null;
  }
}
function updateOperationBanner() {
  if (!bearer || !privateViewValid) return;
  const existing = main.querySelector('.job-status'), next = renderOperation();
  if (existing) { if (next) existing.replaceWith(next); else existing.remove(); }
  else if (next) main.querySelector('section')?.prepend(next);
}
async function refresh() {
  if (state.view === 'world') { worldSequence++; state.world = null; state.worldLoading = true; render(); }
  let sequence = ++refreshSequence;
  try {
    const status = await api('status');
    if (sequence !== refreshSequence || !bearer) return;
    if (state.status && status.visibility_epoch !== state.status.visibility_epoch) { invalidatePrivateView(); sequence = ++refreshSequence; }
    const [catalog, sources] = await Promise.all([api('catalog'), status.vault.ready ? api('sources') : Promise.resolve({ sources: [] })]);
    if (sequence !== refreshSequence || !bearer) return;
    state.status = status; state.catalog = catalog.sources; state.sources = sources.sources; privateViewValid = true;
    searchSequence++; state.busy = false; state.hits = null; state.degraded = [];
    reconcileOperation(status.operations);
    render();
    if (status.vault.ready && ['settings', 'sources'].includes(state.view)) void loadModel();
    if (status.vault.ready && state.view === 'agents') void loadAgents();
    if (status.vault.ready && state.view === 'world') void loadWorld();
    if (status.vault.ready && state.view === 'memt') void loadMemt();
  } catch (error) { if (bearer && sequence === refreshSequence && error.code !== 'stale_response') { invalidatePrivateView(); main.replaceChildren(empty('Let’s reconnect.', error.message, button('Try again', refresh, 'primary'))); } }
}
function initializeFailureMessage(code) {
  if (code === 'invalid_request') return 'A workspace already exists for this app session. Refresh to use it, or choose a new empty folder.';
  return 'Use a new empty folder. Existing folders are never adopted automatically. Check the path in Setup options, then try again.';
}
function operationErrorMessage(route, operation, payload) {
  const code = operation.error?.code;
  if (code === 'recovery_pending' && operation.result?.message) return operation.result.message;
  if (route === 'initialize') return initializeFailureMessage(code);
  if (route === 'enroll' && (!code || code === 'unavailable') && payload?.provider === 'markdown') return 'This folder could not be connected. Use an existing Markdown folder outside your Kizuki workspace, then try again.';
  if (route === 'capture' && (!code || code === 'unavailable')) return 'Import did not finish. Refresh this source, then try Import history again. Your original files are unchanged.';
  if (code) return humanError(code);
  return 'Completion is not confirmed. Check the source state before trying again.';
}
function showSetupFailure(text, payload) {
  const path = payload.path || '';
  const noService = payload.no_service === true;
  state.setupError = text;
  if (dialog.open) closeDialog();
  if (!bearer) return;
  if (state.status?.vault.ready) { message(text); return; }
  render();
  const details = main.querySelector('details');
  if (details) details.open = true;
  const input = main.querySelector('#setup-path');
  if (input) { input.value = path; input.focus({ preventScroll: true }); }
  const optOut = main.querySelector('#setup-no-service');
  if (optOut && !optOut.disabled) optOut.checked = noService;
}
function restoreEnrollment(payload, text) {
  const provider = state.catalog.find(item => item.id === payload.provider);
  if (!provider) return false;
  enrollment(provider);
  const pathInput = dialog.querySelector('#source-path'), calendarInput = dialog.querySelector('#calendar-id');
  if (pathInput && payload.path) pathInput.value = payload.path;
  if (calendarInput && payload.calendar_id) calendarInput.value = payload.calendar_id;
  if (Array.isArray(payload.fields)) {
    for (const name of provider.fields) {
      const checkbox = dialog.querySelector(`#field-${name}`);
      if (checkbox) checkbox.checked = payload.fields.includes(name);
    }
  }
  const errorLine = dialog.querySelector('.form-error');
  if (errorLine) errorLine.textContent = text;
  (pathInput || calendarInput || firstFocusable(dialog))?.focus({ preventScroll: true });
  return true;
}
async function launchOperation(route, payload, title, done) {
  const session = bearer, generation = privacyGeneration;
  const current = () => session === bearer && generation === privacyGeneration;
  const content = openDialog(title, route === 'model_test' ? 'This sends one made-up prompt to your saved model. None of your imported information is included, and source permissions stay unchanged.' : route === 'model_chatgpt_login' ? 'Complete sign-in with ChatGPT (OpenAI). If your browser does not open automatically, use the authorization URL and instructions shown below. To cancel, close the sign-in tab without approving or stop kizuki app.' : route === 'run_pass' ? 'Kizuki will process permitted sources and report the resulting memory writes. A model can use only sources with matching model permission.' : route === 'enroll' && payload.provider !== 'markdown' ? 'Continue in the Google sign-in window. Kizuki will show the result here when sign-in and local enrollment finish.' : 'Kizuki will confirm the result here. Closing this panel does not cancel an operation that has already started.', 'clock');
  const presentationGeneration = dialogGeneration;
  const canPresent = () => session === bearer && dialogGeneration === presentationGeneration;
  const progress = el('div', { class: 'opening', 'aria-busy': 'true' }, el('div', { class: 'skeleton skeleton-line' }), el('p', {}, 'Starting…'));
  const authGuidance = el('div', { class: 'chatgpt-auth-guidance', 'aria-live': 'polite' });
  let lastAuthKey = '';
  dialogCleanup = () => { lastAuthKey = ''; authGuidance.replaceChildren(); };
  content.append(progress, authGuidance, el('div', { class: 'form-actions' }, button('Close panel', () => closeDialog())));
  focusDialog(content);
  try {
    const { operation_id } = await api(route, payload);
    for (let attempt = 0; attempt < 180; attempt++) {
      if (!current()) return;
      const operation = await api('operation', { id: operation_id });
      if (!current()) return;
      state.operation = operation; updateOperationBanner();
      if (operation.state !== 'running') {
        lastAuthKey = ''; authGuidance.replaceChildren();
        progress.setAttribute('aria-busy', 'false');
        if (route === 'initialize' && operation.error?.code === 'service_unavailable') {
          const ownsDialog = dialog.open && dialog.contains(content);
          if (ownsDialog) closeDialog();
          await refresh();
          if (ownsDialog && canPresent() && privateViewValid && state.status?.vault.ready) {
            navigate('settings');
            message(humanError('service_unavailable'));
          } else if (current()) message('Workspace creation completed, but background activity needs attention.');
          return;
        }
        if (operation.state !== 'succeeded') throw Object.assign(new Error(operationErrorMessage(route, operation, payload)), { code: operation.error?.code || 'unknown' });
        const ownsDialog = dialog.open && dialog.contains(content);
        if (ownsDialog) { closeDialog(); await done(operation, canPresent); }
        else { await refresh(); if (current()) message('The operation completed. The panel you opened remains unchanged.'); }
        return;
      }
      const line = progress.querySelector('p');
      if (route === 'model_chatgpt_login' && operation.stage === 'awaiting_chatgpt' && operation.auth) {
        if (line) line.textContent = operation.auth.flow === 'device_code' ? 'Waiting for ChatGPT device-code sign-in…' : !operation.auth.browser_opened ? 'Browser did not open automatically. Open the sign-in URL below to continue.' : 'Waiting for ChatGPT sign-in in your browser…';
        const authKey = JSON.stringify(operation.auth);
        if (authKey !== lastAuthKey) {
          lastAuthKey = authKey;
          const rendered = renderChatGptAuthGuidance(operation.auth);
          authGuidance.replaceChildren(...(rendered ? [rendered] : []));
        }
      } else {
        if (lastAuthKey !== '') { lastAuthKey = ''; authGuidance.replaceChildren(); }
        if (line) line.textContent = route === 'model_test' ? 'Waiting for the model to answer the test prompt…' : route === 'model_chatgpt_login' ? 'Saving ChatGPT subscription model settings…' : route === 'run_pass' ? 'Processing. The completed run will have a receipt.' : 'In progress. Your original source stays in place.';
      }
      const delay = attempt < 5 ? 150 : attempt < 15 ? 400 : 1000;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
    throw new Error('This is taking longer than expected. Close this panel and refresh to check its current state.');
  } catch (error) {
    lastAuthKey = ''; authGuidance.replaceChildren();
    if (!current() || error.code === 'stale_response') return;
    const text = error.message;
    const ownsDialog = dialog.open && dialog.contains(content);
    if (route === 'revoke') await refresh();
    if (route === 'initialize' && ownsDialog) { showSetupFailure(text, payload); return; }
    if (route === 'enroll' && ownsDialog && restoreEnrollment(payload, text)) return;
    progress.setAttribute('aria-busy', 'false'); progress.replaceChildren(el('p', { class: 'form-error', role: 'alert' }, text));
    if (route === 'capture') {
      const actions = content.querySelector('.form-actions');
      if (actions) actions.replaceChildren(button('Close panel', () => closeDialog()), button('Try again', () => launchOperation(route, payload, title, done), 'primary'));
      if (ownsDialog) firstFocusable(content)?.focus({ preventScroll: true });
    }
    if (!dialog.open || !dialog.contains(content)) message(text);
  }
}
document.getElementById('refresh').addEventListener('click', async () => {
  if (!bearer) return;
  const buttonEl = document.getElementById('refresh');
  if (buttonEl) { buttonEl.disabled = true; buttonEl.setAttribute('aria-busy', 'true'); }
  try { await refresh(); }
  finally { if (buttonEl) { buttonEl.setAttribute('aria-busy', 'false'); buttonEl.disabled = !bearer; } }
});
document.querySelector('.wordmark').addEventListener('click', event => { event.preventDefault(); navigate('memory'); });
document.addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (!state.status?.vault.ready || dialog.open) return;
    navigate('memory', false); document.getElementById('memory-query')?.focus();
  }
});
try {
  const token = new URLSearchParams(location.hash.slice(1)).get('token');
  if (token !== null) {
    history.replaceState(null, '', location.pathname + location.search);
    if (/^[A-Za-z0-9_-]{32,128}$/.test(token)) sessionStorage.setItem(SESSION_KEY, token);
  }
  bearer = sessionStorage.getItem(SESSION_KEY);
} catch { bearer = null; }
renderNavigation();
if (bearer) refresh(); else renderDisconnected();
async function checkVisibility() {
  if (!bearer || !state.status || document.hidden || pulseRunning) return;
  pulseRunning = true;
  try {
    const current = await api('status');
    if (current.visibility_epoch !== state.status.visibility_epoch) {
      invalidatePrivateView();
      await refresh();
      if (state.view === 'activity') await loadActivity();
      if (state.view === 'memt') await loadMemt();
      if (bearer && privateViewValid) message('Your memory view was refreshed to match current permissions.');
    } else { reconcileOperation(current.operations); updateOperationBanner(); }
  } catch (error) { if (bearer && error.code !== 'stale_response') { invalidatePrivateView(); main.replaceChildren(empty('Let’s reconnect.', 'Kizuki could not confirm current permissions. Refresh before viewing saved information.', button('Refresh', refresh, 'primary'))); } }
  finally { pulseRunning = false; }
}
setInterval(checkVisibility, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVisibility(); });
window.addEventListener('pagehide', invalidatePrivateView);
window.addEventListener('pageshow', event => { if (event.persisted && bearer) refresh(); });
