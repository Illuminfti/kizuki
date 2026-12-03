/* Wave 10+: Living Engram Memory (MemT-1.0).
   Renders the engram vitality hero, stat strip (active/fading/dormant, links/lessons,
   open questions, dream consolidation trigger), fading question deck, session continuity
   briefing preview, three insight cards (domains, lifecycle/evidence, growth), state and
   evidence filters, sort controls, and dual-timescale trace gauges (strength + accessibility)
   on every engram card.
   Reads: GET /api/memt only (coalesced with app.js). Writes: explicit user actions only via
   window.KizukiMemtBridge.interact (POST /api/interact). Missing values render honestly as
   '--' or an explicit unavailable state. */
(function initW10Memt() {
  'use strict';
  if (window.__w10Memt) return;
  window.__w10Memt = true;

  const ROOT_ID = 'view-memt';
  const LOW_CONF = 80;
  const LOW_STRENGTH = 25;
  const LOW_SHARE = 50;
  const DREAM_CMD = 'kizuki memt dream';
  const SORTS = [
    { id: 'strongest', label: 'Strongest' },
    { id: 'fading', label: 'Fading first' },
    { id: 'used', label: 'Most used' },
    { id: 'newest', label: 'Newest' },
    { id: 'domain', label: 'Domain' },
  ];
  const STATE_FILTERS = [
    { id: 'all', label: 'All states' },
    { id: 'active', label: 'Active' },
    { id: 'fading', label: 'Fading' },
    { id: 'dormant', label: 'Dormant' },
    { id: 'standing', label: 'Standing' },
    { id: 'lesson', label: 'Lessons' },
  ];

  const st = {
    data: null,
    loading: null,
    failed: false,
    sort: 'strongest',
    stateFilter: 'all',
    needProof: false,
    needCites: false,
    dreamBusy: false,
    lastDreamNote: '',
    observer: null,
    expanded: new Set(),
    usesTracked: false,
    hasTraces: true,
  };

  try {
    const saved = JSON.parse(window.localStorage.getItem('kz-w10-memt') || '{}');
    if (saved && saved.sort === 'weakest') saved.sort = 'fading';
    if (saved && saved.sort === 'confidence') saved.sort = 'fading';
    if (saved && SORTS.some((s) => s.id === saved.sort)) st.sort = saved.sort;
    if (saved && STATE_FILTERS.some((f) => f.id === saved.stateFilter)) st.stateFilter = saved.stateFilter;
    if (saved && saved.needProof === true) st.needProof = true;
    if (saved && saved.needCites === true) st.needCites = true;
  } catch (_) { /* storage unavailable: defaults apply */ }

  function persist() {
    try {
      window.localStorage.setItem(
        'kz-w10-memt',
        JSON.stringify({ sort: st.sort, stateFilter: st.stateFilter, needProof: st.needProof, needCites: st.needCites })
      );
    } catch (_) { /* ignore */ }
  }

  const K = () => window.KizukiKit;
  const B = () => window.KizukiMemtBridge;
  const root = () => document.getElementById(ROOT_ID);
  /* Mirrors app.js stripEmDash so card text compares equal to the record text. */
  const strip = (s) => String(s || '').replace(/\u2014/g, ' - ');
  const cap = (s) => { const t = String(s || ''); return t.charAt(0).toUpperCase() + t.slice(1); };
  const num = (v) => (v == null || v === '' || typeof v === 'boolean' || !Number.isFinite(Number(v)) ? null : Number(v));

  function domainOf(exp) { return String((exp && exp.domain) || 'general').toLowerCase(); }
  function traceOf(exp) { return exp && exp.trace && typeof exp.trace === 'object' ? exp.trace : null; }
  function strengthPct(exp) {
    const tr = traceOf(exp);
    const n = tr ? num(tr.strength) : null;
    return n == null ? null : Math.max(0, Math.min(100, n <= 1 ? n * 100 : n));
  }
  function accessPct(exp) {
    const tr = traceOf(exp);
    const n = tr ? num(tr.accessibility) : null;
    return n == null ? null : Math.max(0, Math.min(100, n <= 1 ? n * 100 : n));
  }
  function stabilityVal(exp) {
    const tr = traceOf(exp);
    return tr ? num(tr.stability) : null;
  }
  function linkCountOf(exp) {
    const tr = traceOf(exp);
    return tr ? num(tr.linkCount) : null;
  }
  function stateOf(exp) {
    const tr = traceOf(exp);
    if (!tr || !tr.state) return null;
    const s = String(tr.state).toLowerCase();
    return s === 'active' || s === 'fading' || s === 'dormant' ? s : null;
  }
  function isStanding(exp) { const tr = traceOf(exp); return !!(tr && tr.standing); }
  function isLesson(exp) { const tr = traceOf(exp); return !!(tr && tr.isLesson); }

  function confPct(exp) {
    const n = num(exp && exp.confidence);
    return n == null ? null : Math.max(0, Math.min(100, n <= 1 ? n * 100 : n));
  }
  function confColor(p) { return p != null && p < LOW_CONF ? 'orange' : 'var(--ink-secondary)'; }
  function strengthColor(p, state) {
    if (state === 'fading' || (p != null && p < LOW_STRENGTH)) return 'orange';
    if (state === 'dormant') return 'slate';
    return 'emerald';
  }
  function cites(exp) { return Array.isArray(exp && exp.citations) ? exp.citations.filter((c) => typeof c === 'string' && c.trim()) : []; }
  function hasProof(exp) { return !!String((exp && (exp.verification || exp.proof)) || '').trim(); }
  function uses(exp) {
    const tr = traceOf(exp);
    if (tr && num(tr.useCount) != null) return num(tr.useCount);
    return exp ? num(exp.use_count ?? exp.uses) : null;
  }
  function ts(exp, key) {
    const t = Date.parse(exp && (exp[key] || exp.created_at || exp.updated_at));
    return Number.isFinite(t) ? t : null;
  }
  function isVerified(exp) {
    return !!exp && (exp.outcome === 'verified' || exp.verified === true || exp.status === 'verified');
  }
  function statusLabel(exp) {
    if (isVerified(exp)) return { text: 'Verified', tone: 'emerald', icon: 'check' };
    const raw = exp && (exp.outcome || exp.status || (exp.verified === false ? 'unverified' : ''));
    if (!raw) return { text: 'Unknown status', tone: 'slate' };
    return { text: cap(raw), tone: raw === 'failed' ? 'rose' : 'orange' };
  }
  function traceStateChip(state) {
    if (state === 'active') return { text: 'Active', tone: 'emerald', dot: true };
    if (state === 'fading') return { text: 'Fading', tone: 'orange', dot: true };
    if (state === 'dormant') return { text: 'Dormant', tone: 'slate', dot: true };
    return null;
  }

  function relTime(t) {
    if (t == null) return null;
    const d = Date.now() - t;
    const m = Math.round(d / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + 'm ago';
    const h = Math.round(m / 60);
    if (h < 24) return h + 'h ago';
    const days = Math.round(h / 24);
    if (days < 45) return days + 'd ago';
    return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  }
  function dayKey(d) { return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); }
  function shortDate(d) { return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); }
  function clip(s, n) { const t = String(s || '').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '...' : t; }

  /* ------------------------------------------------------------ data */
  function fetchOnce() {
    return fetch('/api/memt', { headers: { Accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))));
  }

  /* Network and HTTP errors retry twice with a longer wait each time. An engine timeout
     arrives as HTTP 200 with mode "unavailable"; that is a valid answer, not retried here. */
  function fetchData() {
    if (st.loading) return st.loading;
    let attempt = 0;
    const run = () => fetchOnce().catch((err) => {
      if (attempt >= 2) throw err;
      attempt += 1;
      return new Promise((res) => setTimeout(res, 1500 * attempt)).then(run);
    });
    st.loading = run()
      .then((d) => {
        st.data = d && typeof d === 'object' ? d : { experiences: [] };
        st.failed = false;
        return st.data;
      })
      .catch((err) => { st.failed = true; throw err; })
      .finally(() => { st.loading = null; });
    return st.loading;
  }

  function exps() { return st.data && Array.isArray(st.data.experiences) ? st.data.experiences : []; }
  function questions() { return st.data && Array.isArray(st.data.questions) ? st.data.questions : []; }
  function briefingOf(data) {
    const b = data && data.briefing;
    return b && typeof b.text === 'string' && b.text.trim() ? b : null;
  }

  function statusOk(status) {
    return !!status && typeof status === 'object' && status.mode !== 'unavailable';
  }

  function summarize(list, rawStatus, rawQuestions) {
    const status = statusOk(rawStatus) ? rawStatus : null;
    const s = (status && status.experiences) || {};
    const eng = (status && status.engrams && typeof status.engrams === 'object') ? status.engrams : null;
    const loaded = list.length;
    const engineTotal = status ? num(s.total) : null;
    const confs = list.map(confPct).filter((v) => v != null);
    const strengths = list.map(strengthPct).filter((v) => v != null);
    const accesses = list.map(accessPct).filter((v) => v != null);
    const hasTraces = strengths.length > 0 || eng != null;
    const domains = new Map();
    for (const e of list) domains.set(domainOf(e), (domains.get(domainOf(e)) || 0) + 1);
    const created = list.map((e) => ts(e, 'created_at')).filter((v) => v != null);
    const useVals = list.map(uses).filter((v) => v != null);
    const sens = new Map();
    for (const e of list) if (e.sensitivity) sens.set(String(e.sensitivity), (sens.get(String(e.sensitivity)) || 0) + 1);

    let weakest = null;
    for (const e of list) {
      const p = hasTraces ? (strengthPct(e) ?? confPct(e)) : confPct(e);
      if (p != null && (!weakest || p < weakest.pct)) weakest = { pct: p, exp: e };
    }
    const weakestTies = weakest
      ? list.filter((e) => (hasTraces ? (strengthPct(e) ?? confPct(e)) : confPct(e)) === weakest.pct).length
      : 0;

    const activeLoaded = list.filter((e) => stateOf(e) === 'active').length;
    const fadingLoaded = list.filter((e) => stateOf(e) === 'fading').length;
    const dormantLoaded = list.filter((e) => stateOf(e) === 'dormant').length;
    const standingLoaded = list.filter(isStanding).length;
    const lessonsLoaded = list.filter(isLesson).length;
    const linkedLoaded = list.filter((e) => (linkCountOf(e) || 0) > 0).length;
    const linkEndsLoaded = list.reduce((a, e) => a + (linkCountOf(e) || 0), 0);

    const activeCount = eng && num(eng.active) != null ? num(eng.active) : (strengths.length ? activeLoaded : null);
    const fadingCount = eng && num(eng.fading) != null ? num(eng.fading) : (strengths.length ? fadingLoaded : null);
    const dormantCount = eng && num(eng.dormant) != null ? num(eng.dormant) : (strengths.length ? dormantLoaded : null);
    const standingCount = eng && num(eng.standing) != null ? num(eng.standing) : (strengths.length ? standingLoaded : null);
    const lessonsCount = eng && num(eng.lessons) != null ? num(eng.lessons) : (strengths.length ? lessonsLoaded : null);
    const linksCount = eng && num(eng.links) != null ? num(eng.links) : (strengths.length ? Math.floor(linkEndsLoaded / 2) : null);
    const qList = Array.isArray(rawQuestions) ? rawQuestions : [];
    const openQuestionsCount = eng && num(eng.open_questions) != null ? num(eng.open_questions) : qList.length;

    return {
      loaded,
      engineOk: !!status,
      engineTotal,
      truncated: engineTotal != null && engineTotal > loaded,
      hasTraces,
      verified: status ? num(s.verified) : null,
      observed: status ? num(s.observed) : null,
      failed: status ? num(s.failed) : null,
      uninternalized: status ? num(s.uninternalized) : null,
      verifiedLoaded: list.filter(isVerified).length,
      avgConf: confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : null,
      confKnown: confs.length,
      avgStrength: strengths.length ? strengths.reduce((a, b) => a + b, 0) / strengths.length : null,
      avgAccess: accesses.length ? accesses.reduce((a, b) => a + b, 0) / accesses.length : null,
      strengthKnown: strengths.length,
      activeCount,
      fadingCount,
      dormantCount,
      standingCount,
      lessonsCount,
      linksCount,
      linkedLoaded,
      activeLoaded,
      standingLoaded,
      lessonsLoaded,
      openQuestionsCount,
      weakest,
      weakestTies,
      withProof: list.filter(hasProof).length,
      withCites: list.filter((e) => cites(e).length > 0).length,
      citeTotal: list.reduce((a, e) => a + cites(e).length, 0),
      internalized: list.filter((e) => e.internalized_in_snapshot != null && e.internalized_in_snapshot !== '').length,
      embedded: list.filter((e) => e.has_embedding === true).length,
      embedKnown: list.some((e) => typeof e.has_embedding === 'boolean'),
      usesTracked: useVals.some((v) => v > 0),
      usesTotal: useVals.length ? useVals.reduce((a, b) => a + b, 0) : null,
      domains: Array.from(domains.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
      lastAdded: created.length ? Math.max(...created) : null,
      created,
      sens: Array.from(sens.entries()).sort((a, b) => b[1] - a[1]),
      snapshots: status && status.snapshots ? num(status.snapshots.total) : null,
      mode: status && status.mode ? String(status.mode) : null,
      gpu: status && status.gpu_backend ? String(status.gpu_backend) : null,
    };
  }

  const pct = (a, b) => (b > 0 && a != null ? (a / b) * 100 : null);
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's');

  /* ------------------------------------------------------------ hero */
  function heroSkeleton() {
    return '<div class="w10m-skel" aria-busy="true" aria-label="Loading engrams">' +
      '<div class="w10m-skel-body"><div class="w10m-skel-text"><span class="w10m-skel-line is-eyebrow"></span><span class="w10m-skel-line is-title"></span><span class="w10m-skel-line is-sub"></span></div><span class="w10m-skel-ring"></span></div>' +
      '<div class="w10m-skel-stats"><span></span><span></span><span></span><span></span></div></div>';
  }

  function statCell(o) {
    const k = K();
    const blank = o.value == null || o.value === '';
    const tag = o.action ? 'button type="button"' : 'div';
    const close = o.action ? 'button' : 'div';
    const attrs =
      (o.action ? ' data-k10-action="' + k.esc(o.action) + '"' : '') +
      (o.id ? ' data-k10-id="' + k.esc(o.id) + '"' : '') +
      (o.title ? ' title="' + k.esc(o.title) + '"' : '') +
      (o.disabled ? ' disabled' : '');
    return '<' + tag + ' class="w10m-stat' + (blank ? ' is-empty' : '') + (o.warn ? ' is-warn' : '') + (o.accent ? ' is-accent' : '') + '"' + attrs + '>' +
      '<span class="w10m-stat-label">' + k.esc(o.label) + (o.action ? k.icon('arrow', 11) : '') + '</span>' +
      '<span class="w10m-stat-val">' + k.esc(blank ? '--' : String(o.value)) + (o.unit && !blank ? '<span class="w10m-stat-unit">' + k.esc(o.unit) + '</span>' : '') + '</span>' +
      '<span class="w10m-stat-sub k10-truncate">' + k.esc(o.sub || (blank ? 'Unavailable' : '')) + '</span>' +
      '</' + close + '>';
  }

  function questionsDeckHtml(qList) {
    const k = K();
    if (!qList || !qList.length) return '';
    const cards = qList.map((q) => {
      const isFact = q.kind === 'fact';
      const kindChip = isFact
        ? k.chip('Fact check', 'orange', { icon: 'clock', dot: false })
        : k.chip('Lesson', 'violet', { icon: 'spark', dot: false });
      const controls = isFact
        ? '<div class="w10m-q-verdicts" role="group" aria-label="Fact check verdict">' +
            '<button type="button" class="w10m-q-btn is-primary" data-engram-answer="' + k.esc(q.id) + '" data-verdict="still_true">Still true</button>' +
            '<button type="button" class="w10m-q-btn" data-engram-answer="' + k.esc(q.id) + '" data-verdict="no_longer_true">No longer true</button>' +
            '<button type="button" class="w10m-q-btn" data-engram-answer="' + k.esc(q.id) + '" data-verdict="unsure">Unsure</button>' +
            '<button type="button" class="w10m-q-btn is-muted" data-engram-answer="' + k.esc(q.id) + '" data-verdict="skip">Skip</button>' +
          '</div>'
        : '<form class="w10m-q-lesson-form" data-engram-lesson-form="' + k.esc(q.id) + '" novalidate>' +
            '<input type="text" class="w10m-q-input" name="answer" placeholder="What durable lesson did this teach? (at least 10 chars)" autocomplete="off" minlength="10" required>' +
            '<button type="submit" class="w10m-q-btn is-primary">Distill lesson</button>' +
          '</form>';
      return '<article class="w10m-q-card" data-question-id="' + k.esc(q.id) + '">' +
        '<div class="w10m-q-head">' +
          '<div class="w10m-q-meta">' + kindChip + '<span class="w10m-q-surfaced tabular">Surfaced ' + k.esc(String(q.surfacedCount || 0)) + '/3</span></div>' +
          '<button type="button" class="w10m-link" data-k10-action="w10m-weakest" data-k10-id="' + k.esc(q.experienceId) + '">Inspect engram</button>' +
        '</div>' +
        '<p class="w10m-q-prompt">' + k.esc(q.prompt || (isFact ? 'Is this still true?' : 'This engram is fading. What did it teach you?')) + '</p>' +
        '<div class="w10m-q-source"><strong>' + k.esc(clip(strip(q.condition || ''), 120)) + '</strong>' +
          (q.recommendation ? '<span>' + k.esc(clip(strip(q.recommendation), 160)) + '</span>' : '') +
        '</div>' +
        controls +
      '</article>';
    }).join('');
    return '<section class="w10m-questions" id="w10-engram-questions" aria-label="Open engram questions">' +
      '<div class="w10m-q-bar">' +
        '<div><h2 class="w10m-q-title">Fading engrams need input</h2>' +
        '<p class="w10m-q-sub">Confirm still-valid procedures or distill fading engrams into durable lessons before they go dormant.</p></div>' +
        k.chip(plural(qList.length, 'open question'), 'orange', { dot: true }) +
      '</div>' +
      '<div class="w10m-q-grid">' + cards + '</div>' +
    '</section>';
  }

  function briefingHtml(briefing) {
    const k = K();
    if (!briefing || !briefing.text) return '';
    const chars = briefing.text.length;
    return '<details class="w10m-briefing">' +
      '<summary>' +
        '<span class="w10m-briefing-left">' + k.icon('doc', 13) + '<span>Session continuity briefing</span>' +
          '<span class="w10m-briefing-meta tabular">' + k.fmt(chars) + ' chars' + (briefing.truncated ? ' (capped)' : '') + '</span>' +
        '</span>' +
        '<button type="button" class="w10m-briefing-copy" data-copy-text="' + k.esc(briefing.text) + '">Copy briefing</button>' +
      '</summary>' +
      '<pre class="w10m-briefing-pre">' + k.esc(briefing.text) + '</pre>' +
    '</details>';
  }

  function heroHtml(data, active) {
    const k = K();
    if (!data) return heroSkeleton();
    const list = Array.isArray(data.experiences) ? data.experiences : [];
    const status = data.status || null;
    const qList = Array.isArray(data.questions) ? data.questions : [];
    const S = summarize(list, status, qList);
    if (!list.length) {
      const confirmedEmpty = S.engineOk && S.engineTotal === 0;
      return confirmedEmpty
        ? k.emptyState({ title: 'No engrams yet', body: 'MemT reports no stored engrams. Save a verified engram to start living memory.', icon: 'layers', action: { label: 'New engram', action: 'w10m-new', icon: 'plus' } })
        : k.emptyState({ title: 'Engrams did not load', body: S.engineOk ? 'The engine answered but its engram list came back empty, so memory figures are unavailable.' : 'The MemT engine did not answer in time, so the engram list and figures are unavailable.', icon: 'alert', compact: true, action: { label: 'Try again', action: 'w10m-retry' } });
    }

    const scope = S.truncated ? 'the ' + S.loaded + ' most recent' : null;
    const engine = [S.mode ? 'Engine ' + S.mode : '', S.gpu ? 'GPU ' + S.gpu : ''].filter(Boolean).join(', ');
    const domainsPhrase = plural(S.domains.length, 'domain');
    const title = S.engineOk && S.engineTotal != null
      ? plural(S.engineTotal, 'engram') + (scope ? '' : ' across ' + domainsPhrase)
      : plural(S.loaded, 'engram') + ' loaded across ' + domainsPhrase;
    const subtitle = (S.engineOk ? '' : 'Engine status unavailable, so memory totals are not shown. ') +
      (scope ? 'Figures below cover ' + scope + ', spanning ' + domainsPhrase + '. ' : '') +
      (engine ? engine + '.' : '');

    const ringValue = S.hasTraces && S.avgStrength != null ? S.avgStrength : S.avgConf;
    const ringTone = S.hasTraces && S.avgStrength != null
      ? (S.avgStrength < LOW_STRENGTH ? 'orange' : 'emerald')
      : confColor(S.avgConf);
    const ringCaption = S.hasTraces && S.avgStrength != null
      ? 'Mean strength' + (S.avgAccess != null ? '<br>Recall lift ' + Math.round(S.avgAccess) + '%' : '')
      : 'Average confidence' + (S.confKnown && S.confKnown < S.loaded ? '<br>' + S.confKnown + ' of ' + S.loaded + ' scored' : '');
    const ringHtml = '<div class="w10m-hero-ring">' +
      k.ring(ringValue, ringTone, {
        size: 72,
        stroke: 5,
        aria: ringValue == null ? 'Trace strength unavailable' : (S.hasTraces ? 'Mean engram strength ' : 'Average confidence ') + Math.round(ringValue) + ' percent',
      }) +
      '<span class="w10m-hero-ring-cap">' + ringCaption + '</span></div>';

    const banner = k.banner({
      eyebrow: 'Living memory · MemT-1.0', eyebrowIcon: 'brain', title, subtitle,
      seed: 'memt-engrams', tone: 'emerald', art: 'contour', right: ringHtml,
    });

    const w = S.weakest;
    const vitalitySub = S.hasTraces
      ? [
          S.fadingCount != null ? S.fadingCount + ' fading' : '',
          S.dormantCount != null ? S.dormantCount + ' dormant' : '',
          S.standingCount != null ? S.standingCount + ' standing' : '',
        ].filter(Boolean).join(' · ')
      : (S.observed != null || S.failed != null ? k.fmt(S.observed) + ' observed · ' + k.fmt(S.failed) + ' failed' : '');

    const totalForUnit = S.engineOk && S.engineTotal != null ? S.engineTotal : S.loaded;
    const cell1 = S.hasTraces
      ? statCell({
          label: 'Active engrams',
          value: S.activeCount,
          unit: '/' + totalForUnit,
          warn: (S.fadingCount || 0) > 0,
          sub: vitalitySub || 'Two-timescale lived clock',
          action: (S.fadingCount || 0) > 0 ? 'w10m-filter-fading' : '',
          title: (S.fadingCount || 0) > 0 ? 'Filter to fading engrams' : '',
        })
      : statCell({
          label: 'Verified',
          value: S.engineOk ? S.verified : null,
          unit: S.engineOk && S.engineTotal != null ? '/' + S.engineTotal : '',
          sub: vitalitySub || 'Engine status unavailable',
        });

    const cell2 = S.hasTraces
      ? statCell({
          label: 'Links & lessons',
          value: S.linksCount,
          unit: S.linksCount === 1 ? ' link' : ' links',
          sub: [
            S.lessonsCount != null ? plural(S.lessonsCount, 'lesson') : '',
            S.usesTotal != null ? plural(S.usesTotal, 'use') : '',
          ].filter(Boolean).join(' · ') || 'Co-activation graph',
        })
      : statCell({
          label: 'Weakest engram',
          value: w ? Math.round(w.pct) : null,
          unit: '%',
          warn: w && w.pct < LOW_CONF,
          sub: w ? clip(strip(w.exp.condition || w.exp.title || ''), 64) + (S.weakestTies > 1 ? ' (+' + (S.weakestTies - 1) + ' tied)' : '') : 'No confidence scores',
          title: w ? 'Inspect engram: ' + strip(w.exp.condition || '') : '',
          action: w && w.exp.id ? 'w10m-weakest' : '',
          id: w ? w.exp.id : '',
        });

    const cell3 = statCell({
      label: 'Open questions',
      value: S.openQuestionsCount,
      warn: S.openQuestionsCount > 0,
      sub: S.openQuestionsCount > 0 ? 'Fading engrams awaiting input' : 'No fading questions queued',
      action: S.openQuestionsCount > 0 ? 'w10m-jump-questions' : '',
      title: S.openQuestionsCount > 0 ? 'Jump to open questions' : '',
    });

    const canDream = S.engineOk && S.hasTraces && !!B();
    const cell4 = statCell({
      label: st.dreamBusy ? 'Consolidating...' : 'Dream pass',
      value: st.dreamBusy ? '...' : (S.mode === 'native-gpu' ? 'GPU' : 'Run'),
      accent: canDream && !st.dreamBusy,
      disabled: st.dreamBusy,
      sub: st.lastDreamNote || (S.snapshots != null ? plural(S.snapshots, 'snapshot') + ' · link & queue fading' : 'Discover links & queue questions'),
      action: canDream ? 'w10m-dream' : '',
      title: canDream ? 'Run kizuki memt dream (link discovery, purge catch-up, question queueing)' : '',
    });

    const statStrip = '<div class="w10m-stats">' + cell1 + cell2 + cell3 + cell4 + '</div>';
    const bannerHtml = banner.replace(/<\/section>\s*$/, statStrip + '</section>');

    const domainBars = k.bars(S.domains.slice(0, 5).map(([d, n]) => ({
      label: d, value: n, tone: d === active ? 'cobalt' : 'slate', action: 'w10m-domain', id: d,
    })), { empty: 'No domains' });
    const moreDomains = S.domains.length > 5 ? '<p class="w10m-note">' + (S.domains.length - 5) + ' more in the filter row below</p>' : '';
    const domainCard = k.card({
      title: 'Domains', sub: 'Engrams per domain' + (scope ? ', ' + scope : '') + '. Select one to filter.',
      right: '<button type="button" class="w10m-link" data-k10-action="w10m-domain" data-k10-id="all"' + (active === 'all' ? ' hidden' : '') + '>Clear</button>',
      body: '<div class="w10m-domain-bars" data-active="' + k.esc(active) + '">' + domainBars + '</div>' + moreDomains,
    });

    const meter = (value, label, toneOverride) => {
      const p = value;
      const tone = toneOverride || (p != null && p < LOW_SHARE ? 'orange' : 'var(--ink-secondary)');
      return k.meter(p, { label, tone });
    };
    const evidenceMeters = S.hasTraces
      ? meter(pct(S.activeLoaded, S.loaded), 'Active in lived time (' + S.activeLoaded + '/' + S.loaded + ')', 'emerald') +
        meter(pct(S.linkedLoaded, S.loaded), 'Linked in associative graph (' + S.linkedLoaded + '/' + S.loaded + ')') +
        meter(pct(S.withProof, S.loaded), 'Has verification proof (' + S.withProof + '/' + S.loaded + ')')
      : meter(pct(S.withCites, S.loaded), 'Cites a source (' + plural(S.citeTotal, 'citation') + ')') +
        meter(S.embedKnown ? pct(S.embedded, S.loaded) : null, 'Embedded for recall') +
        meter(pct(S.confKnown, S.loaded), 'Has a confidence score');

    const evidenceBody =
      evidenceMeters +
      '<div class="w10m-ev-foot">' +
        (S.sens.length ? '<div class="w10m-sens">' + S.sens.map(([name, n]) => k.chip(cap(name) + ' ' + n, null)).join('') + '</div>' : '') +
        '<p class="w10m-note">' +
          (S.usesTracked ? 'Reported acted-on ' + plural(S.usesTotal, 'time') + ' across sessions.' : 'No session uses reported yet. Recall alone never inflates strength.') +
        '</p>' +
        '<button type="button" class="w10m-action" data-copy-text="' + k.esc(DREAM_CMD) + '" title="Copies ' + k.esc(DREAM_CMD) + '">' + k.icon('doc', 12) + 'Copy dream CLI command</button>' +
      '</div>';
    const evidenceCard = k.card({
      title: S.hasTraces ? 'Lifecycle & evidence' : 'Evidence',
      sub: 'Share of ' + (scope || plural(S.loaded, 'engram')),
      body: '<div class="w10m-meters">' + evidenceBody + '</div>',
    });

    const DAYS = 14;
    const now = new Date();
    const days = [];
    for (let i = 0; i < DAYS; i++) days.push(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (DAYS - 1) + i));
    const start = days[0].getTime();
    const perDay = new Map();
    for (const t of S.created) { const key = dayKey(new Date(t)); perDay.set(key, (perDay.get(key) || 0) + 1); }
    let run = S.created.filter((t) => t < start).length;
    const cumulative = [];
    const daily = [];
    for (const d of days) {
      const n = perDay.get(dayKey(d)) || 0;
      run += n;
      daily.push(n);
      cumulative.push(run);
    }
    const added = daily.reduce((a, b) => a + b, 0);
    const busiest = daily.reduce((best, n, i) => (n > best.n ? { n, i } : best), { n: 0, i: -1 });
    const growthBody = S.created.length
      ? '<div class="w10m-growth"><div class="w10m-growth-num"><span class="w10m-big">' + k.fmt(added) + '</span><span class="w10m-big-cap">added in 14 days</span></div>' +
        '<div class="w10m-growth-spark">' + k.sparkline(cumulative, { width: 260, height: 52, tone: 'var(--ink-secondary)', min: 0, aria: 'Engrams over 14 days, now ' + run }) + '</div>' +
        '<div class="w10m-growth-axis"><span>' + shortDate(days[0]) + '</span><span>Today</span></div>' +
        '<p class="w10m-note">' + (busiest.i >= 0 ? 'Busiest day ' + k.esc(shortDate(days[busiest.i])) + ' with ' + plural(busiest.n, 'engram') + '. ' : 'No engrams added in this window. ') +
          (S.lastAdded != null ? 'Last added ' + k.esc(relTime(S.lastAdded)) + '.' : '') + '</p>' +
        '</div>'
      : k.unavailable('No creation dates');
    const growthCard = k.card({ title: 'Memory growth', sub: 'Running total' + (scope ? ' of ' + scope : '') + ', last 14 days', body: growthBody });

    return bannerHtml +
      '<div class="k10-grid-3 w10m-insights">' + domainCard + evidenceCard + growthCard + '</div>' +
      questionsDeckHtml(qList) +
      briefingHtml(briefingOf(data));
  }

  function heroFailedHtml() {
    return K().emptyState({ title: 'Engram summary unavailable', body: 'The MemT endpoint did not respond after three attempts. Cards below come from the core view and show no traces until the summary loads.', icon: 'alert', compact: true, action: { label: 'Try again', action: 'w10m-retry' } });
  }

  function renderHero() {
    const k = K();
    const r = root();
    if (!k || !r) return;
    let host = r.querySelector('#w10-memt-hero');
    if (!host) {
      host = document.createElement('div');
      host.id = 'w10-memt-hero';
      host.className = 'w10m-hero';
      const anchor = r.querySelector('.memt-controls');
      if (!anchor || !anchor.parentNode) return;
      anchor.parentNode.insertBefore(host, anchor);
    }
    host.innerHTML = st.failed && !st.data ? heroFailedHtml() : heroHtml(st.data, activeDomain());
  }

  /* ------------------------------------------------------------ toolbar */
  function renderToolbar() {
    const k = K();
    const r = root();
    if (!k || !r) return;
    let bar = r.querySelector('#w10-memt-toolbar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'w10-memt-toolbar';
      bar.className = 'w10m-toolbar';
      const list = r.querySelector('#memt-list');
      if (!list || !list.parentNode) return;
      list.parentNode.insertBefore(bar, list);
    }
    bar.innerHTML = toolbarHtml(st);
  }

  function toolbarHtml(o) {
    const k = K();
    const activeState = o.stateFilter || 'all';
    const stateBtns = STATE_FILTERS.map((f) =>
      '<button type="button" class="w10m-seg-btn" data-w10m-state="' + f.id + '" aria-pressed="' + (activeState === f.id) + '">' + k.esc(f.label) + '</button>'
    ).join('');
    const sortBtns = SORTS.map((s) =>
      '<button type="button" class="w10m-seg-btn" data-w10m-sort="' + s.id + '" aria-pressed="' + (o.sort === s.id) + '">' + k.esc(s.label) + '</button>'
    ).join('');
    const showStateFilters = o.hasTraces !== false;
    return '<div class="w10m-count" role="status" aria-live="polite">' + (o.countHtml || '') + '</div>' +
      '<div class="w10m-tools">' +
        (showStateFilters ? '<div class="w10m-seg" role="group" aria-label="Filter by engram state">' + stateBtns + '</div>' : '') +
        '<div class="w10m-toggles" role="group" aria-label="Evidence filters">' +
          '<button type="button" class="w10m-toggle" data-w10m-toggle="proof" aria-pressed="' + !!o.needProof + '">' + k.icon('check', 12) + 'Has proof</button>' +
          '<button type="button" class="w10m-toggle" data-w10m-toggle="cites" aria-pressed="' + !!o.needCites + '">' + k.icon('link', 12) + 'Has citations</button>' +
        '</div>' +
        '<div class="w10m-seg" role="group" aria-label="Sort engrams">' + sortBtns + '</div>' +
      '</div>';
  }

  function countHtml(shown, loaded, total, scopeParts) {
    const k = K();
    return '<span class="w10m-count-n">' + shown + '</span> of ' + loaded + ' engrams' +
      (scopeParts.length ? '<span class="w10m-count-scope"> in ' + k.esc(scopeParts.join(', ')) + '</span>' : '') +
      (total != null && total > loaded ? '<span class="w10m-count-trunc">Showing the ' + loaded + ' most recent of ' + total + '</span>' : '');
  }

  /* ------------------------------------------------------------ cards */
  function proofHtml(text) {
    const k = K();
    return String(text).split(/(`[^`]+`)/g).map((part) => (/^`[^`]+`$/.test(part) ? '<code>' + k.esc(part.slice(1, -1)) + '</code>' : k.esc(part))).join('');
  }

  function traceGaugeHtml(tr) {
    const k = K();
    const sPct = Math.round(Math.max(0, Math.min(100, (Number(tr.strength) || 0) * 100)));
    const aPct = Math.round(Math.max(0, Math.min(100, (Number(tr.accessibility) || 0) * 100)));
    const stab = num(tr.stability);
    const links = num(tr.linkCount) || 0;
    const toneClass = tr.state === 'fading' ? 'is-fading' : tr.state === 'dormant' ? 'is-dormant' : 'is-active';
    return '<div class="w10m-trace ' + toneClass + '" aria-label="Strength ' + sPct + ' percent, recall lift ' + aPct + ' percent">' +
      '<div class="w10m-trace-bars">' +
        '<div class="w10m-trace-row">' +
          '<span class="w10m-trace-k">Strength</span>' +
          '<span class="w10m-trace-track"><span class="w10m-trace-fill is-strength" style="width:' + sPct + '%"></span></span>' +
          '<span class="w10m-trace-v tabular">' + sPct + '%</span>' +
        '</div>' +
        '<div class="w10m-trace-row is-acc">' +
          '<span class="w10m-trace-k">Recall lift</span>' +
          '<span class="w10m-trace-track is-thin"><span class="w10m-trace-fill is-access" style="width:' + aPct + '%"></span><span class="w10m-trace-tick" style="left:' + aPct + '%"></span></span>' +
          '<span class="w10m-trace-v tabular">' + aPct + '%</span>' +
        '</div>' +
      '</div>' +
      '<div class="w10m-trace-meta tabular">' +
        (stab != null ? '<span>Stab ' + stab.toFixed(2) + '</span>' : '') +
        '<span>' + k.esc(plural(links, 'link')) + '</span>' +
      '</div>' +
    '</div>';
  }

  function decorateCard(card, exp, opts) {
    const k = K();
    const o = opts || {};
    const usesTracked = o.usesTracked != null ? o.usesTracked : st.usesTracked;
    const domain = domainOf(exp);
    const tr = traceOf(exp);
    const p = confPct(exp);
    const sPct = strengthPct(exp);
    const state = stateOf(exp);
    const standing = isStanding(exp);
    const lesson = isLesson(exp);
    const c = cites(exp);
    const u = uses(exp);
    const created = ts(exp, 'created_at');
    const updated = ts(exp, 'updated_at');

    card.dataset.w10 = '1';
    card.dataset.w10Id = exp.id || '';
    card.dataset.w10Conf = p == null ? '' : String(p);
    card.dataset.w10Strength = sPct == null ? '' : String(sPct);
    card.dataset.w10State = state || '';
    card.dataset.w10Standing = standing ? '1' : '0';
    card.dataset.w10Lesson = lesson ? '1' : '0';
    card.dataset.w10Uses = u == null ? '0' : String(u);
    card.dataset.w10Cites = String(c.length);
    card.dataset.w10Created = created == null ? '0' : String(created);
    card.dataset.w10Domain = domain;
    card.dataset.w10Proof = hasProof(exp) ? '1' : '0';
    card.classList.add('w10m-card');
    if (state === 'dormant') card.classList.add('is-dormant');
    if (state === 'fading') card.classList.add('is-fading');
    if (standing) card.classList.add('is-standing');
    if (!card.hasAttribute('tabindex')) card.setAttribute('tabindex', '-1');

    const head = card.querySelector('.memt-card-head');
    if (head && !card.querySelector('.w10m-chips')) {
      const sl = statusLabel(exp);
      const stateChip = traceStateChip(state);
      const scope = exp.scope_key && !['general', 'default', domain].includes(String(exp.scope_key).toLowerCase()) ? String(exp.scope_key) : '';
      const ringVal = sPct != null ? sPct : p;
      const ringTone = sPct != null ? strengthColor(sPct, state) : confColor(p);
      const ringTitle = sPct != null
        ? 'Engram strength ' + Math.round(sPct) + '% (confidence ' + (p == null ? '--' : Math.round(p) + '%') + ')'
        : (p == null ? 'No confidence score stored' : 'Confidence ' + Math.round(p) + '%');

      const chips = document.createElement('div');
      chips.className = 'w10m-chips';
      chips.innerHTML =
        '<div class="w10m-chip-row">' +
          '<span class="w10m-domain">' + k.esc(domain) + (scope ? '<span class="w10m-scope">' + k.esc(scope) + '</span>' : '') + '</span>' +
          (stateChip ? k.chip(stateChip.text, stateChip.tone, { dot: stateChip.dot }) : k.chip(sl.text, sl.tone, { icon: sl.icon, dot: !sl.icon })) +
          (standing ? k.chip('Standing', 'cobalt', { icon: 'star', dot: false }) : '') +
          (lesson ? k.chip('Lesson', 'violet', { icon: 'spark', dot: false }) : '') +
          (stateChip && isVerified(exp) ? k.chip('Verified', 'slate', { icon: 'check', dot: false }) : '') +
          (exp.sensitivity ? '<span class="w10m-sens-tag">' + k.esc(cap(exp.sensitivity)) + '</span>' : '') +
          (updated != null ? '<span class="w10m-when" title="Updated ' + k.esc(new Date(updated).toLocaleString('en-GB')) + '">' + k.esc(relTime(updated)) + '</span>' : '') +
        '</div>' +
        '<span class="w10m-conf' + ((sPct != null ? sPct < LOW_STRENGTH : (p != null && p < LOW_CONF)) ? ' is-low' : '') + '" title="' + k.esc(ringTitle) + '">' +
          k.ring(ringVal, ringTone, { size: 16, stroke: 2.5, label: '', aria: ringVal == null ? 'Score unavailable' : (sPct != null ? 'Strength ' : 'Confidence ') + Math.round(ringVal) + ' percent' }) +
          '<span class="w10m-conf-v" aria-hidden="true">' + (ringVal == null ? '--' : Math.round(ringVal) + '%') + '</span></span>';
      head.replaceWith(chips);

      if (tr) {
        const gauge = document.createElement('div');
        gauge.innerHTML = traceGaugeHtml(tr);
        if (gauge.firstElementChild) chips.after(gauge.firstElementChild);
      }
    }

    const rec = card.querySelector('.memt-recommendation');
    if (rec && !card.querySelector('.w10m-more')) {
      const long = (rec.textContent || '').length > 240;
      if (long) {
        const key = exp.id || rec.textContent.slice(0, 60);
        rec.id = rec.id || 'w10m-rec-' + (k.hash(key) >>> 0).toString(36);
        const open = st.expanded.has(key);
        rec.classList.toggle('is-clamped', !open);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'w10m-more';
        btn.dataset.w10mKey = key;
        btn.setAttribute('aria-expanded', String(open));
        btn.setAttribute('aria-controls', rec.id);
        btn.textContent = open ? 'Show less' : 'Show more';
        rec.after(btn);
      }
    }

    const proof = card.querySelector('.memt-verification');
    if (proof && !proof.dataset.w10) {
      proof.dataset.w10 = '1';
      const txt = proof.textContent.replace(/^\s*Proof:\s*/, '');
      proof.innerHTML = '<span class="w10m-proof-label">' + k.icon('check', 12) + 'Verification</span><p class="w10m-proof-text">' + proofHtml(txt) + '</p>';
    }

    const foot = card.querySelector('.highlight-foot');
    if (foot && !card.querySelector('.w10m-facts')) {
      const orig = foot.querySelector(':scope > span');
      if (orig) orig.classList.add('w10m-orig-meta');
      const facts = document.createElement('div');
      facts.className = 'w10m-facts';
      facts.innerHTML =
        ((usesTracked || tr) ? '<span class="w10m-fact"><span class="w10m-fact-v">' + k.esc(k.fmt(u ?? 0)) + '</span>' + ((u ?? 0) === 1 ? 'use' : 'uses') + '</span>' : '') +
        (c.length ? '' : '<span class="w10m-fact">No sources</span>') +
        '<span class="w10m-fact">Added <span class="w10m-fact-v">' + (created == null ? '--' : k.esc(new Date(created).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }))) + '</span></span>';
      foot.insertBefore(facts, foot.firstChild);

      const actions = foot.querySelector('.memt-card-actions');
      if (tr && actions && exp.id && !o.staticPreview) {
        const pinBtn = document.createElement('button');
        pinBtn.type = 'button';
        pinBtn.className = 'btn-ghost btn-sm w10m-pin-btn' + (standing ? ' is-pinned' : '');
        pinBtn.dataset.engramStanding = exp.id;
        pinBtn.dataset.standingNext = standing ? '0' : '1';
        pinBtn.setAttribute('aria-pressed', String(standing));
        pinBtn.textContent = standing ? 'Pinned' : 'Pin';
        actions.insertBefore(pinBtn, actions.firstChild);

        const usedBtn = document.createElement('button');
        usedBtn.type = 'button';
        usedBtn.className = 'btn-ghost btn-sm w10m-used-btn';
        usedBtn.dataset.engramUsed = exp.id;
        usedBtn.textContent = 'Mark used';
        actions.insertBefore(usedBtn, pinBtn.nextSibling);
      }

      if (c.length) {
        const det = document.createElement('details');
        det.className = 'w10m-cites';
        det.innerHTML = '<summary>' + k.icon('link', 12) + 'Sources <span class="w10m-cites-n">' + c.length + '</span></summary><ul>' +
          c.map((path) => {
            const clean = String(path).replace(/^\/home\/[^/]+\//, '~/');
            const parts = clean.split('/');
            const base = parts.pop() || clean;
            return '<li title="' + k.esc(clean) + '"><span class="w10m-cite-base">' + k.esc(base) + '</span><span class="w10m-cite-dir k10-truncate">' + k.esc(parts.join('/') || '') + '</span></li>';
          }).join('') + '</ul>';
        foot.before(det);
      }
    }
  }

  function scoreKey(el) {
    if (el.dataset.w10Strength !== '' && el.dataset.w10Strength != null) return Number(el.dataset.w10Strength);
    if (el.dataset.w10Conf !== '' && el.dataset.w10Conf != null) return Number(el.dataset.w10Conf);
    return null;
  }

  function matchesStateFilter(el, filter) {
    if (!filter || filter === 'all') return true;
    if (filter === 'standing') return el.dataset.w10Standing === '1';
    if (filter === 'lesson') return el.dataset.w10Lesson === '1';
    return el.dataset.w10State === filter;
  }

  function applyListState() {
    const r = root();
    const list = r && r.querySelector('#memt-list');
    if (!list) return;
    const cards = Array.from(list.querySelectorAll(':scope > article.memt-card'));
    const n = (el, key) => Number(el.dataset[key] || 0);
    const sorted = cards.slice().sort((a, b) => {
      if (st.sort === 'strongest') {
        const sa = scoreKey(a);
        const sb = scoreKey(b);
        if (sa == null || sb == null) return (sa == null) - (sb == null) || n(b, 'w10Created') - n(a, 'w10Created');
        return sb - sa || n(b, 'w10Uses') - n(a, 'w10Uses') || n(b, 'w10Created') - n(a, 'w10Created');
      }
      if (st.sort === 'fading') {
        const sa = scoreKey(a);
        const sb = scoreKey(b);
        if (sa == null || sb == null) return (sa == null) - (sb == null) || n(b, 'w10Created') - n(a, 'w10Created');
        return sa - sb || n(b, 'w10Created') - n(a, 'w10Created');
      }
      if (st.sort === 'used') return n(b, 'w10Uses') - n(a, 'w10Uses') || n(b, 'w10Created') - n(a, 'w10Created');
      if (st.sort === 'domain') return String(a.dataset.w10Domain || '~').localeCompare(String(b.dataset.w10Domain || '~')) || n(b, 'w10Created') - n(a, 'w10Created');
      return n(b, 'w10Created') - n(a, 'w10Created');
    });
    if (sorted.some((el, i) => el !== cards[i])) {
      const frag = document.createDocumentFragment();
      sorted.forEach((el) => frag.appendChild(el));
      list.insertBefore(frag, list.firstChild);
    }
    const effectiveStateFilter = st.hasTraces ? st.stateFilter : 'all';
    let shown = 0;
    for (const el of cards) {
      const hide = !!el.dataset.w10 && (
        !matchesStateFilter(el, effectiveStateFilter) ||
        (st.needProof && el.dataset.w10Proof !== '1') ||
        (st.needCites && el.dataset.w10Cites === '0')
      );
      el.hidden = hide;
      if (!hide) shown++;
    }
    let empty = list.querySelector(':scope > .w10m-empty');
    if (cards.length && !shown) {
      if (!empty) {
        empty = document.createElement('div');
        empty.className = 'w10m-empty';
        list.appendChild(empty);
      }
      empty.innerHTML = K().emptyState({ title: 'No engrams match these filters', body: 'The active state or evidence filters hide every engram in this view.', icon: 'search', compact: true, action: { label: 'Clear filters', action: 'w10m-clear-evidence' } });
    } else if (empty) {
      empty.remove();
    }
    if (st.observer) st.observer.takeRecords();

    const count = r.querySelector('#w10-memt-toolbar .w10m-count');
    if (count) {
      if (!st.data) {
        count.innerHTML = '';
      } else {
        const S = st.data.status;
        const total = statusOk(S) && S.experiences ? num(S.experiences.total) : null;
        const dom = activeDomain();
        const q = (r.querySelector('#memt-search') || {}).value || '';
        const parts = [];
        if (effectiveStateFilter !== 'all') parts.push(effectiveStateFilter);
        if (dom !== 'all') parts.push(dom);
        if (q.trim()) parts.push('"' + q.trim() + '"');
        count.innerHTML = countHtml(shown, exps().length, total, parts);
      }
    }
    const bars = r.querySelector('.w10m-domain-bars');
    if (bars) {
      const dom = activeDomain();
      bars.setAttribute('data-active', dom);
      bars.querySelectorAll('[data-k10-id]').forEach((b) => {
        const on = b.getAttribute('data-k10-id') === dom;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', String(on));
        const fill = b.querySelector('.k10-bar-fill');
        if (fill) fill.style.background = on ? 'var(--k10-c-cobalt)' : 'var(--k10-c-slate)';
      });
      const clear = r.querySelector('.w10m-insights .w10m-link');
      if (clear) clear.hidden = dom === 'all';
    }
  }

  function activeDomain() {
    const r = root();
    const pill = r && r.querySelector('#memt-domain-pills [data-memt-domain].is-active');
    return pill ? pill.getAttribute('data-memt-domain') : 'all';
  }

  function coreFiltered() {
    const r = root();
    const dom = activeDomain();
    const q = String(((r && r.querySelector('#memt-search')) || {}).value || '').trim().toLowerCase();
    return exps().filter((exp) => {
      if (dom !== 'all' && domainOf(exp) !== dom) return false;
      if (!q) return true;
      return [exp.domain, exp.condition, exp.recommendation, exp.verification, exp.title, exp.id].filter(Boolean).join(' ').toLowerCase().includes(q);
    });
  }

  function cardText(card) {
    const cond = (card.querySelector('.memt-condition') || {}).textContent || '';
    const rec = (card.querySelector('.memt-recommendation') || {}).textContent || '';
    return cond + '\u0000' + rec;
  }
  function expText(e) {
    return strip(e.condition || e.title || e.trigger || 'Condition') + '\u0000' + strip(e.recommendation || e.action || e.text || '');
  }

  function decorateList() {
    const r = root();
    const list = r && r.querySelector('#memt-list');
    if (!list || !K() || !st.data) return;
    const filtered = coreFiltered();
    let byText = null;
    list.querySelectorAll(':scope > article.memt-card:not([data-w10])').forEach((card) => {
      const text = cardText(card);
      const idx = Number(card.getAttribute('data-memt-idx'));
      let exp = Number.isInteger(idx) && filtered[idx] && expText(filtered[idx]) === text ? filtered[idx] : null;
      if (!exp) {
        if (!byText) {
          byText = new Map();
          for (const e of exps()) { const t = expText(e); byText.set(t, byText.has(t) ? false : e); }
        }
        exp = byText.get(text) || null;
      }
      if (exp) decorateCard(card, exp);
    });
    applyListState();
  }

  /* ------------------------------------------------------------ actions */
  async function runEngramAction(payload, onDone) {
    const bridge = B();
    if (!bridge) return;
    try {
      const res = await bridge.interact(Object.assign({ mode: 'memt', input: '' }, payload));
      if (!res || !res.ok) {
        bridge.toast((res && res.error) || 'Engram action failed', 'error');
        return;
      }
      if (onDone) onDone(res);
      st.data = null;
      await bridge.reload();
      if (!st.loading && !st.data) await load();
    } catch (err) {
      bridge.toast((err && err.message) || 'Engram action failed', 'error');
    }
  }

  /* ------------------------------------------------------------ events */
  function focusEngram(id) {
    const r = root();
    if (!r || !id) return;
    const sel = '#memt-list article[data-w10-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]';
    let card = r.querySelector(sel);
    if (!card || card.hidden) {
      if (st.needProof || st.needCites || st.stateFilter !== 'all') {
        st.needProof = false;
        st.needCites = false;
        st.stateFilter = 'all';
        persist();
        renderToolbar();
      }
      const search = r.querySelector('#memt-search');
      if (search && search.value) { search.value = ''; search.dispatchEvent(new Event('input', { bubbles: true })); }
      if (activeDomain() !== 'all') { const all = r.querySelector('#memt-domain-pills [data-memt-domain="all"]'); if (all) all.click(); }
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      decorateList();
      card = r.querySelector(sel);
      if (!card) return;
      const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      card.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
      card.focus({ preventScroll: true });
      card.classList.remove('is-flash');
      void card.offsetWidth;
      card.classList.add('is-flash');
      setTimeout(() => card.classList.remove('is-flash'), 1800);
    }));
  }

  function onClick(e) {
    const r = root();
    if (!r || !r.contains(e.target)) return;

    const stateBtn = e.target.closest('[data-w10m-state]');
    if (stateBtn) {
      st.stateFilter = stateBtn.getAttribute('data-w10m-state') || 'all';
      persist();
      r.querySelectorAll('[data-w10m-state]').forEach((b) => b.setAttribute('aria-pressed', String(b === stateBtn)));
      applyListState();
      return;
    }
    const sortBtn = e.target.closest('[data-w10m-sort]');
    if (sortBtn) {
      st.sort = sortBtn.getAttribute('data-w10m-sort');
      persist();
      r.querySelectorAll('[data-w10m-sort]').forEach((b) => b.setAttribute('aria-pressed', String(b === sortBtn)));
      applyListState();
      return;
    }
    const tog = e.target.closest('[data-w10m-toggle]');
    if (tog) {
      const which = tog.getAttribute('data-w10m-toggle');
      if (which === 'proof') st.needProof = !st.needProof;
      if (which === 'cites') st.needCites = !st.needCites;
      tog.setAttribute('aria-pressed', String(which === 'proof' ? st.needProof : st.needCites));
      persist();
      applyListState();
      return;
    }
    const pinBtn = e.target.closest('[data-engram-standing]');
    if (pinBtn) {
      const id = pinBtn.getAttribute('data-engram-standing');
      const next = pinBtn.getAttribute('data-standing-next') === '1';
      pinBtn.disabled = true;
      runEngramAction({ engramAction: 'standing', id, standing: next }, () => {
        if (B()) B().toast(next ? 'Pinned standing engram' : 'Unpinned standing engram', 'success');
      }).finally(() => { pinBtn.disabled = false; });
      return;
    }
    const usedBtn = e.target.closest('[data-engram-used]');
    if (usedBtn) {
      const id = usedBtn.getAttribute('data-engram-used');
      usedBtn.disabled = true;
      runEngramAction({ engramAction: 'used', id }, (res) => {
        const reinforced = (res && res.receipt && res.receipt.data && res.receipt.data.reinforced) || [];
        if (B()) {
          B().toast(
            reinforced.length > 0 ? 'Recorded engram use for this session' : 'Already marked used for this session',
            reinforced.length > 0 ? 'success' : 'info'
          );
        }
      }).finally(() => { usedBtn.disabled = false; });
      return;
    }
    const ansBtn = e.target.closest('[data-engram-answer]');
    if (ansBtn) {
      const id = ansBtn.getAttribute('data-engram-answer');
      const verdict = ansBtn.getAttribute('data-verdict');
      ansBtn.disabled = true;
      runEngramAction({ engramAction: 'answer', id, verdict }, () => {
        if (B()) B().toast('Recorded verdict: ' + verdict.replace(/_/g, ' '), 'success');
      }).finally(() => { ansBtn.disabled = false; });
      return;
    }
    const more = e.target.closest('.w10m-more');
    if (more) {
      const rec = document.getElementById(more.getAttribute('aria-controls'));
      const key = more.dataset.w10mKey;
      const open = more.getAttribute('aria-expanded') !== 'true';
      if (open) st.expanded.add(key); else st.expanded.delete(key);
      if (rec) rec.classList.toggle('is-clamped', !open);
      more.setAttribute('aria-expanded', String(open));
      more.textContent = open ? 'Show less' : 'Show more';
      return;
    }
    const act = e.target.closest('[data-k10-action]');
    if (!act) return;
    const a = act.getAttribute('data-k10-action');
    if (a === 'w10m-domain') {
      const id = act.getAttribute('data-k10-id') || 'all';
      const target = activeDomain() === id ? 'all' : id;
      const pill = r.querySelector('#memt-domain-pills [data-memt-domain="' + (window.CSS && CSS.escape ? CSS.escape(target) : target) + '"]');
      if (pill) pill.click();
    } else if (a === 'w10m-weakest') {
      focusEngram(act.getAttribute('data-k10-id'));
    } else if (a === 'w10m-filter-fading') {
      st.stateFilter = st.stateFilter === 'fading' ? 'all' : 'fading';
      persist();
      renderToolbar();
      applyListState();
    } else if (a === 'w10m-jump-questions') {
      const deck = r.querySelector('#w10-engram-questions');
      if (deck) {
        const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        deck.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
      }
    } else if (a === 'w10m-dream') {
      if (st.dreamBusy) return;
      st.dreamBusy = true;
      renderHero();
      runEngramAction({ engramAction: 'dream' }, (res) => {
        const d = (res.receipt && res.receipt.data) || {};
        st.lastDreamNote = 'Last pass: ' + (d.examined ?? 0) + ' examined · +' + (d.links_formed ?? 0) + ' links · +' + (d.questions_queued ?? 0) + ' questions';
        if (B()) B().toast('Dream pass complete: ' + (d.examined ?? 0) + ' examined, +' + (d.links_formed ?? 0) + ' links', 'success');
      }).finally(() => {
        st.dreamBusy = false;
        renderHero();
      });
    } else if (a === 'w10m-new') {
      const btn = document.getElementById('btn-toggle-recipe-form');
      if (btn) btn.click();
    } else if (a === 'w10m-retry') {
      const list = r.querySelector('#memt-list');
      if (!list || !list.querySelector(':scope > article.memt-card')) {
        window.location.reload();
        return;
      }
      st.data = null;
      st.failed = false;
      renderHero();
      load();
    } else if (a === 'w10m-clear-evidence') {
      st.needProof = false;
      st.needCites = false;
      st.stateFilter = 'all';
      persist();
      renderToolbar();
      applyListState();
    }
  }

  function onSubmit(e) {
    const form = e.target.closest('[data-engram-lesson-form]');
    if (!form) return;
    e.preventDefault();
    const id = form.getAttribute('data-engram-lesson-form');
    const input = form.querySelector('input[name="answer"]');
    const btn = form.querySelector('button[type="submit"]');
    const text = input ? input.value.trim() : '';
    if (text.length < 10) {
      if (B()) B().toast('Lesson answer must be at least 10 characters.', 'error');
      return;
    }
    if (btn) btn.disabled = true;
    runEngramAction({ engramAction: 'answer', id, answer: text }, () => {
      if (B()) B().toast('Distilled durable lesson engram', 'success');
    }).finally(() => { if (btn) btn.disabled = false; });
  }

  let raf = 0;
  function onListMutation(records) {
    const list = root() && root().querySelector('#memt-list');
    if (list && records.some((m) => Array.from(m.addedNodes).some((n) => n.classList && n.classList.contains('skeleton-block')))) {
      st.data = null;
      renderHero();
      load();
      return;
    }
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; decorateList(); });
  }

  function decorateHeader() {
    const r = root();
    if (!r || r.dataset.w10Head) return;
    r.dataset.w10Head = '1';
    const title = r.querySelector('.view-title');
    if (title) title.textContent = 'Engrams';
    const search = r.querySelector('#memt-search');
    if (search) search.placeholder = 'Search engrams, conditions, and proofs';
    const btn = r.querySelector('#btn-toggle-recipe-form');
    if (btn && K()) {
      btn.innerHTML = K().icon('plus', 13) + '<span>New engram</span>';
      btn.classList.add('w10m-new-btn');
    }
  }

  function activate() {
    const r = root();
    if (!r || !K()) return;
    decorateHeader();
    renderHero();
    renderToolbar();
    if (!st.observer) {
      const list = r.querySelector('#memt-list');
      if (list) {
        st.observer = new MutationObserver(onListMutation);
        st.observer.observe(list, { childList: true });
      }
      r.addEventListener('click', onClick);
      r.addEventListener('submit', onSubmit);
      const pills = r.querySelector('#memt-domain-pills');
      if (pills) pills.addEventListener('click', () => requestAnimationFrame(applyListState));
    }
    if (!st.data && !st.loading) load();
    else { decorateList(); }
  }

  function load() {
    return fetchData()
      .then(() => {
        const sum = summarize(exps(), st.data.status, questions());
        st.usesTracked = sum.usesTracked;
        st.hasTraces = sum.hasTraces;
        renderHero();
        renderToolbar();
        decorateList();
      })
      .catch(() => { renderHero(); applyListState(); });
  }

  let wasActive = false;
  function check() {
    const r = root();
    const on = !!r && !r.hidden;
    if (on && !wasActive) activate();
    wasActive = on;
  }

  window.KizukiW10Memt = Object.freeze({
    heroHtml,
    heroFailedHtml,
    toolbarHtml,
    countHtml,
    decorateCard,
    summarize,
    isVerified,
    traceGaugeHtml,
    questionsDeckHtml,
    briefingHtml,
  });

  function boot() {
    const r = root();
    if (!r || !document.getElementById('memt-list')) return;
    check();
    new MutationObserver(check).observe(r, { attributes: true, attributeFilter: ['hidden'] });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
