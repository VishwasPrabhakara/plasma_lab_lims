// Plasma Lab LIMS — v2 client (entry module)
//
// IISc CST · Bengaluru. This file holds every view and dialog. Pure helpers,
// shared data (project panels, nav), the API client, state, and permissions
// have been pulled out to `src/*` modules and are imported below.
//
// On load we restore the session token (if any), wire DOM event handlers,
// and boot into either the auth view or the app view.

import { API_BASE, STATUS_OPTIONS, LIFECYCLE_STRIP, STORAGE_KEYS } from "./src/config.js";
import { state, clearSessionState } from "./src/state.js";
import { $, $$, esc, h, statusClass, roleLabel, initials, fmtDate } from "./src/utils/dom.js";
import { computeRepStats } from "./src/utils/stats.js";
import { compressImage } from "./src/utils/image.js";
import { getBestPosition } from "./src/utils/geo.js";
import { readExifGps } from "./src/utils/exifGps.js";
import { backupToXlsx, backupToPdf } from "./src/utils/backupFormats.js";
import { api, apiUrl, mediaUrl, fetchSignedMediaUrl, signedHref, registerSessionExpiredHandler } from "./src/api/client.js";
import { notify, confirmDialog, installConfirmClickHandler } from "./src/components/notify.js";
import {
  PARAM, PROJECT_PANELS,
  loadCustomPanels, getCustomPanels, saveCustomPanel, deleteCustomPanel,
  guessPanelName
} from "./src/data/panels.js";
import { NAV_ITEMS, ICONS, TITLES } from "./src/data/nav.js";
import {
  can, canModifySamples, canEnterResults, canUploadFiles, canApprove, canCollect,
  assignedList, canWorkOn, allAnalystNames, collectorList
} from "./src/perms.js";

// Hydrate admin-defined panel overrides from localStorage.
loadCustomPanels();

// Install the global click handler that resolves confirm dialogs.
installConfirmClickHandler();

// If the server ever rejects our token, re-render the auth view.
registerSessionExpiredHandler(() => showAuth());

const clearSession = clearSessionState;

// Open a sample file in a new tab. Data URLs are blocked from top-level
// navigation by most browsers (Chrome since 2017), so we convert them to
// a Blob URL first and open that. R2-backed URLs go through mediaUrl which
// adds the ?token= the Worker's auth middleware accepts for <img>/<a>.
function openFile(url, originalName, mimeType) {
  if (!url) return;
  const dataMatch = /^data:([^;]+);base64,(.+)$/.exec(url);
  if (dataMatch) {
    try {
      const mime = dataMatch[1] || mimeType || 'application/octet-stream';
      const binary = atob(dataMatch[2]);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: mime });
      const blobUrl = URL.createObjectURL(blob);
      const win = window.open(blobUrl, '_blank', 'noopener');
      // Release the URL after a minute — long enough for the tab to load it,
      // short enough to not pin memory.
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      if (!win) {
        notify({ type: 'warn', title: 'Popup blocked', description: 'Allow popups for this site to open the file.' });
      }
    } catch (e) {
      notify({ type: 'error', title: 'Could not open file', description: e.message });
    }
    return;
  }
  // R2 (or any http) URL — straight open with the token appended.
  const resolved = mediaUrl(url);
  window.open(resolved, '_blank', 'noopener');
}

/* =============================================================================
 * Plasma Lab LIMS — v2 client
 * IISc CST · Bengaluru
 *
 * Backend API preserved verbatim. Every existing function still works.
 * Every new feature (reason-for-change, signature, analyst≠approver) is
 * frontend-shaped so it can plug in when backend supports it.
 * ============================================================================= */

/* ---------------------------------------------------------------------- */
/* Project parameter panels — mirrors the lab's Excel workbook            */
/* Each parameter row: [name, unit, standard, defaultReplicates]          */
/* Standards left blank must be set per project per sample.               */
/* ---------------------------------------------------------------------- */

/* ---------------------------------------------------------------------- */

// All people who can be assigned as analysts on a sample. Merges the
// People roster (admin-curated) with active approved users who have an
// analyst or admin role. This means a newly-approved analyst account shows
// up in the assign dropdown immediately, without also being added to the
// People roster by hand.

// Compress an image file client-side before upload so it fits under the
// backend's per-file size cap and doesn't bloat the DB blob. Aims for
// <500KB by scaling the longest side to 1280px and re-encoding as JPEG
// quality 0.75. Falls back to the original file if the browser can't
// do canvas work or the file isn't an image.

/* ---------------------------------------------------------------------- */
/* Safe submit wrapper                                                    */
/* ---------------------------------------------------------------------- */
function safe(handler) {
  return async event => {
    const control = event?.submitter || event?.currentTarget;
    const canLock = control && 'disabled' in control;
    if (canLock && control.disabled) return;
    let originalLabel = null;
    if (canLock) {
      const labelEl = control.querySelector('.btn-label') || control;
      originalLabel = labelEl.textContent;
      if (control.dataset.busyLabel) labelEl.textContent = control.dataset.busyLabel;
      control.disabled = true;
      control.setAttribute('aria-busy', 'true');
    }
    try {
      await handler(event);
    } catch (err) {
      // Prefer inline form error banner
      const form = event?.target?.closest('form') || control?.closest('form');
      if (form) {
        const banner = form.querySelector('[data-form-error]');
        if (banner) {
          banner.textContent = err.message || 'Action failed';
          banner.classList.remove('hidden');
          setTimeout(() => banner.classList.add('hidden'), 8000);
        }
      }
      notify({ type: 'error', title: 'Something went wrong', description: err.message || 'Action failed' });
    } finally {
      if (canLock) {
        const labelEl = control.querySelector('.btn-label') || control;
        if (originalLabel != null) labelEl.textContent = originalLabel;
        control.disabled = false;
        control.removeAttribute('aria-busy');
      }
    }
  };
}

/* ---------------------------------------------------------------------- */
/* Auth view control                                                      */
/* ---------------------------------------------------------------------- */
function showApp() { $('#authView').classList.add('hidden'); $('#appView').classList.remove('hidden'); }
// Sign-in / boot: keep the app hidden behind a loading screen until this
// user's data and role have loaded and rendered, so the previous account's
// screens (e.g. admin views after switching to an analyst) never flash.
async function enterApp() {
  $('#authView').classList.add('hidden');
  $('#appView').classList.add('hidden');
  $('#appLoading').classList.remove('hidden');
  try {
    await load();
    showApp();
  } catch (e) {
    showAuth();   // never leave a blank screen if loading fails
    throw e;
  } finally {
    $('#appLoading').classList.add('hidden');
  }
}
function showAuth() { $('#authView').classList.remove('hidden'); $('#appView').classList.add('hidden'); showSlide('login'); }
function showSlide(name) {
  $$('.auth-slide').forEach(el => el.classList.remove('is-active'));
  const map = { login: '#loginForm', signup: '#signupForm', reset: '#resetStartForm', resetConfirm: '#resetConfirmForm' };
  const el = document.querySelector(map[name] || '#loginForm');
  if (el) el.classList.add('is-active');
  if (name === 'signup' && !state.pendingSignupId) setSignupStep('email');
  // Clear any lingering error banner
  $$('.form-error-banner').forEach(b => b.classList.add('hidden'));
}
function setSignupStep(step) {
  const order = ['email','phone','password'];
  const idx = order.indexOf(step);
  $$('#signupForm .signup-step').forEach(el => {
    const i = order.indexOf(el.dataset.step);
    el.dataset.state = i === idx ? 'active' : (i < idx ? 'done' : 'hidden');
  });
  $$('#signupForm .step').forEach(el => {
    const i = order.indexOf(el.dataset.progress);
    if (i < idx) { el.setAttribute('data-done','true'); el.removeAttribute('aria-current'); }
    else if (i === idx) { el.setAttribute('aria-current','step'); el.removeAttribute('data-done'); }
    else { el.removeAttribute('data-done'); el.removeAttribute('aria-current'); }
  });
}

/* ---------------------------------------------------------------------- */
/* Live field checks                                                      */
/* ---------------------------------------------------------------------- */
function setCheck(id, result) {
  const el = $('#' + id);
  if (!el) return;
  if (!result?.message) { el.textContent = ''; el.className = 'field-check'; el.title = ''; return; }
  const isOk = result.valid && result.available;
  el.textContent = result.message;
  el.className = 'field-check ' + (isOk ? 'is-ok' : 'is-bad');
  el.title = result.message;
}
let validateTimer = null;
function scheduleSignupValidation() {
  clearTimeout(validateTimer);
  validateTimer = setTimeout(validateSignupFields, 300);
}
async function validateSignupFields() {
  const form = $('#signupForm');
  if (!form) return {};
  const params = new URLSearchParams({
    email: form.elements.email.value.trim(),
    countryCode: form.elements.countryCode.value,
    phone: form.elements.phone.value.trim()
  });
  try {
    const data = await api('/api/validate/signup?' + params);
    setCheck('emailCheck', data.email);
    setCheck('phoneCheck', data.phone);
    return data;
  } catch { return {}; }
}
function validatePasswordFields() {
  const f = $('#signupForm'); if (!f) return false;
  const pw = f.elements.password.value;
  const cf = f.elements.confirmPassword.value;
  let msg = '', ok = false;
  if (pw.length === 0 && cf.length === 0) msg = '';
  else if (pw.length < 8) msg = 'Use at least 8 characters';
  else if (cf && pw !== cf) msg = 'Passwords do not match';
  else if (pw.length >= 6 && cf === pw) { msg = 'Password ready'; ok = true; }
  setCheck('passwordCheck', { valid: ok, available: ok, message: msg });
  return ok;
}

/* ---------------------------------------------------------------------- */
/* Bootstrap load                                                         */
/* ---------------------------------------------------------------------- */
async function load() {
  const data = await api('/api/bootstrap');
  Object.assign(state, data);
  state.alerts = data.alerts || null;
  if (can('admin')) { state.exports = data.files || []; state.health = data.health || null; }
  else { state.exports = []; state.health = null; }
  // The old full-data cache was never read, overflowed storage and left lab data on devices: drop it.
  try { localStorage.removeItem('plasma-lab-cache'); } catch { /* storage blocked */ }
  if (!state.selectedId && state.samples[0]) state.selectedId = state.samples[0].id;
  updateUserBlock();
  render();
  await openUrlSampleOnce().catch(err => notify({ type: 'error', title: 'QR link failed', description: err.message }));
}
// on the sample if their name is in that list — supports the lab's
// two-person replicate workflow (2 reps by analyst A + 1 rep by B).
function updateUserBlock() {
  if (!state.user) return;
  $('#userName').textContent = state.user.name;
  $('#userRole').textContent = roleLabel(state.user.role);
  $('#userAvatar').textContent = initials(state.user.name);
  // Show admin-only header actions
  $('#newSampleBtn').classList.toggle('hidden', !can('admin'));
  $('#bulkSampleBtn').classList.toggle('hidden', !can('admin'));
  $('#backupBtn').classList.toggle('hidden', !can('admin'));
}

/* ---------------------------------------------------------------------- */
/* Nav (role-adaptive)                                                    */
/* ---------------------------------------------------------------------- */
function renderNav() {
  const list = $('#navList');
  const items = NAV_ITEMS.filter(x => x.roles.includes(state.user?.role));
  if (!items.some(x => x.id === state.view)) state.view = 'dashboard';
  const sections = {};
  items.forEach(x => { (sections[x.section] ||= []).push(x); });
  list.innerHTML = '';
  for (const [section, secItems] of Object.entries(sections)) {
    list.appendChild(h('li', { class: 'nav-section-title' }, section));
    for (const item of secItems) {
      const badge = item.badgeKey ? (state.alerts?.[item.badgeKey]?.length || 0) : 0;
      const btn = h('button', { class: 'nav-item', type: 'button', 'data-view': item.id, 'aria-current': state.view === item.id ? 'page' : null, html:
        ICONS[item.icon] + `<span>${esc(item.label)}</span>` + (badge > 0 ? `<span class="nav-count">${badge}</span>` : '')
      });
      list.appendChild(h('li', null, btn));
    }
  }
  // Mobile tab bar — Scan, Samples, Home, Me
  $$('#tabBar .tab').forEach(t => {
    t.setAttribute('aria-current', t.dataset.view === state.view ? 'page' : 'false');
    if (t.dataset.view === 'me' && state.view === 'me') t.setAttribute('aria-current', 'page');
  });
}
$('#navList').addEventListener('click', e => {
  const btn = e.target.closest('[data-view]'); if (!btn) return;
  switchView(btn.dataset.view);
});
$('#tabBar').addEventListener('click', e => {
  const btn = e.target.closest('[data-view]'); if (!btn) return;
  if (btn.dataset.view === 'scan') openFullScreenScanner();
  else if (btn.dataset.view === 'me') openMeSheet();
  else switchView(btn.dataset.view);
});

/* ---------------------------------------------------------------------- */
/* Header title map                                                       */
/* ---------------------------------------------------------------------- */

function switchView(view) {
  state.view = view;
  state.sampleDetailOpen = false;
  if (view !== 'scan') stopScanner();
  // Clear stale toasts on navigation — nothing carried from a previous view should alarm the new one.
  const stack = $('#notificationStack');
  if (stack) while (stack.firstChild) stack.removeChild(stack.firstChild);
  render();
}

/* ---------------------------------------------------------------------- */
/* Master render                                                          */
/* ---------------------------------------------------------------------- */
function render() {
  renderNav();
  $$('.view').forEach(v => v.classList.add('hidden'));
  const active = $('#' + state.view + 'View');
  if (active) active.classList.remove('hidden');
  const t = TITLES[state.view] || ['', ''];
  $('#viewTitle').textContent = t[0];
  $('#viewHint').textContent = t[1];

  renderSampleDialogOptions();
  if (state.view === 'dashboard') renderDashboard();
  if (state.view === 'samples')   renderSamples();
  if (state.view === 'approvals') renderApprovals();
  if (state.view === 'scan')      renderScan();
  if (state.view === 'masters')   renderMasters();
  if (state.view === 'users')     renderUsers();
  if (state.view === 'backup')    renderBackup();
  if (state.view === 'audit')     renderAudit();
}

/* ---------------------------------------------------------------------- */
/* Dashboard                                                              */
/* ---------------------------------------------------------------------- */
// A single group inside the "My queue" card: a labelled list of sample
// rows, each a clickable chip with code, project/site, status, and target
// date. Overdue items are badged red so priority is visible instantly.
function myQueueGroup(title, samples, tone, emptyMessage) {
  const now = Date.now();
  const group = h('div', { class: 'my-queue-group', 'data-tone': tone },
    h('div', { class: 'my-queue-group-head' },
      h('span', { class: 'my-queue-group-title' }, title),
      h('span', { class: 'my-queue-group-count' }, String(samples.length))
    )
  );
  if (samples.length === 0) {
    if (emptyMessage) {
      group.appendChild(h('div', { class: 'my-queue-empty muted text-xs' }, emptyMessage));
    }
    return group;
  }
  // Sort by soonest due date first; items without a due date go to the end
  const sorted = [...samples].sort((a, b) => {
    const da = a.dueAt ? new Date(a.dueAt).getTime() : Infinity;
    const db = b.dueAt ? new Date(b.dueAt).getTime() : Infinity;
    return da - db;
  });
  const list = h('div', { class: 'my-queue-list' });
  sorted.forEach(x => {
    const due = x.dueAt ? new Date(x.dueAt) : null;
    const dueMs = due ? due.getTime() : null;
    const isOverdue = dueMs != null && dueMs < now && !['Approved','Disposed'].includes(x.status);
    const isSoon = dueMs != null && dueMs >= now && dueMs - now < 24 * 60 * 60 * 1000 && !['Approved','Disposed'].includes(x.status);
    const dueText = due
      ? due.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
      : 'No target';
    const row = h('button', {
      class: 'my-queue-row', type: 'button',
      onclick: () => openSampleDetail(x.id)
    },
      h('div', { class: 'my-queue-row-main' },
        h('div', { class: 'my-queue-row-code mono' }, x.sampleCode),
        h('div', { class: 'my-queue-row-sub muted text-xs' },
          `${x.clientName || 'No project'} · ${x.collectionSite || 'No site'}`
        )
      ),
      h('div', { class: 'my-queue-row-meta' },
        h('span', { class: 'badge', 'data-status': x.status }, x.status),
        h('span', {
          class: 'my-queue-row-due' + (isOverdue ? ' is-overdue' : (isSoon ? ' is-soon' : ''))
        }, isOverdue ? 'Overdue · ' + dueText : (isSoon ? 'Due soon · ' + dueText : 'Target · ' + dueText))
      )
    );
    list.appendChild(row);
  });
  group.appendChild(list);
  return group;
}

function renderDashboard() {
  const s = state.samples;
  const alerts = state.alerts || {};
  const counts = [
    { label: 'Total samples', value: s.length, tone: 'accent' },
    { label: 'Bottles ready', value: s.filter(x => x.status === 'Bottle Ready').length, tone: 'info' },
    { label: 'In storage',    value: s.filter(x => x.status === 'Stored').length, tone: 'success' },
    { label: 'In analysis',   value: s.filter(x => x.status === 'In Analysis').length, tone: 'warn' },
    { label: 'Needs review',  value: s.filter(x => x.status === 'Needs Review' || x.status === 'Results Entered').length, tone: 'warn' },
    { label: 'Flagged',       value: s.filter(x => x.status === 'Flagged').length, tone: 'danger' }
  ];
  const recentSamples = s.slice(0, 8);
  const root = $('#dashboardView');
  root.innerHTML = '';

  root.appendChild(h('section', { class: 'dashboard-hero' },
    h('h3', null, `Good ${greeting()}, ${state.user?.name || 'there'}`),
    h('p', null, s.length === 0 ? 'No samples yet — press "+ New sample" to register the first bottle.' : `You have ${s.length} sample${s.length === 1 ? '' : 's'} across the lab.`)
  ));

  // ---- My queue (analyst view) ------------------------------------------
  // Analyst's own workload at the top of the dashboard, grouped by what they
  // actually need to do: in-progress (my turn), awaiting approval (admin's
  // turn), and completed (done). Each sample row shows the target date and
  // flags overdue in red so the analyst sees priority at a glance.
  let myCard = null, fieldCard = null;
  if (can('analyst') && !can('admin') && state.user?.name) {
    const myName = state.user.name;
    const mine = s.filter(x => assignedList(x).includes(myName));
    const inProgress = mine.filter(x => ['Sample Collected','Stored','Assigned','In Analysis'].includes(x.status));
    const flagged    = mine.filter(x => x.status === 'Flagged');
    const awaiting   = mine.filter(x => ['Needs Review','Results Entered'].includes(x.status));
    const completed  = mine.filter(x => ['Approved','Disposed'].includes(x.status));

    myCard = h('section', { class: 'card my-queue' },
      h('div', { class: 'card-header' },
        h('div', null,
          h('h3', { class: 'card-title' }, 'My queue'),
          h('div', { class: 'card-subtitle muted text-sm' },
            mine.length === 0
              ? 'Nothing assigned to you yet — an admin will assign samples when ready.'
              : `${mine.length} sample${mine.length === 1 ? '' : 's'} assigned to you`
          )
        )
      ),
      h('div', { class: 'card-body my-queue-body' },
        myQueueGroup('For analysis', inProgress, 'needs-you', 'All caught up — nothing waiting for you.'),
        flagged.length ? myQueueGroup('Flagged — needs attention', flagged, 'flagged', '') : null,
        myQueueGroup('Awaiting admin approval', awaiting, 'waiting', 'None waiting for review.'),
        myQueueGroup('Completed', completed, 'done', 'None completed yet.')
      )
    );
  }

  // Field queue ("Waiting for sampling"): bottles this person was chosen to
  // collect, then collected bottles still to log into storage.
  const me = state.user?.name;
  const fieldToCollect = s.filter(x => x.status === 'Bottle Ready' && canCollect(x));
  const assignedToMe = fieldToCollect.filter(x => collectorList(x).includes(me));
  const fieldToStore = s.filter(x => x.status === 'Sample Collected' && !x.storageLocationId && canCollect(x));
  // Always shown for analysts so the two-column layout stays put; empty groups say so.
  if (me && !can('admin')) {
    const done = s.filter(x => !fieldToCollect.includes(x) && !fieldToStore.includes(x)
      && (x.chainOfCustody || []).some(c => c.by === me && /^Sample collected/.test(c.action || '')));
    fieldCard = h('section', { class: 'card my-queue' },
      h('div', { class: 'card-header' },
        h('div', null,
          h('h3', { class: 'card-title' }, 'Waiting for sampling'),
          h('div', { class: 'card-subtitle muted text-sm' },
            assignedToMe.length
              ? `${assignedToMe.length} bottle${assignedToMe.length === 1 ? '' : 's'} assigned to you to collect`
              : 'No bottles assigned to you to collect right now.')
        )
      ),
      h('div', { class: 'card-body my-queue-body' },
        myQueueGroup('Assigned to you — take the photo at the site', assignedToMe, 'needs-you', 'No bottles assigned to you.'),
        myQueueGroup('Collected — log into storage', fieldToStore, 'waiting', 'Nothing waiting for storage.'),
        myQueueGroup('Collected by me', done, 'done', 'None yet.')
      )
    );
  }
  // Collection (left) and analysis (right) side by side; one card takes the full width.
  if (fieldCard || myCard) {
    root.appendChild(h('div', { class: 'dash-two-col' + (fieldCard && myCard ? '' : ' single') }, fieldCard, myCard));
  }

  root.appendChild(h('section', { class: 'metric-grid' },
    ...counts.map(c => h('div', { class: 'metric', 'data-tone': c.tone },
      h('div', { class: 'metric-label' }, c.label),
      h('div', { class: 'metric-value' }, String(c.value))
    ))
  ));

  if (alerts.overdue?.length || alerts.dueSoon?.length) {
    root.appendChild(h('section', { class: 'card' },
      h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, 'Attention'), null),
      h('div', { class: 'card-body' },
        ...(alerts.overdue?.length ? [h('div', { class: 'form-error-banner' }, `${alerts.overdue.length} sample${alerts.overdue.length === 1 ? '' : 's'} past target completion.`)] : []),
        ...(alerts.dueSoon?.length ? [h('div', { class: 'muted' }, `${alerts.dueSoon.length} sample${alerts.dueSoon.length === 1 ? '' : 's'} due in the next 24 hours.`)] : [])
      )
    ));
  }

  // Storage-wise sample distribution — one row per freezer/location showing
  // how many active samples sit in it, with a quick "Open" filter button.
  const storageCounts = (state.storageLocations || []).map(loc => ({
    loc,
    count: s.filter(x => x.storageLocationId === loc.id && x.status !== 'Disposed').length
  }))
    // Hide full locations: this widget is a "where can I put the next bottle"
    // view, so a shelf with no capacity left is noise. Full locations are still
    // visible in the registry's storage filter.
    .filter(({ loc }) => !loc.isFull)
    .filter(x => x.count > 0 || state.storageLocations.length <= 6);
  const unstoredCount = s.filter(x => !x.storageLocationId && x.status !== 'Disposed').length;
  if (storageCounts.length || unstoredCount) {
    const storageCard = h('div', { class: 'card' },
      h('div', { class: 'card-header' },
        h('h3', { class: 'card-title' }, 'Samples by storage location'),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => switchView('samples') }, h('span',{class:'btn-label'},'Open registry'))
      )
    );
    const body = h('div', { class: 'card-body' });
    const grid = h('div', { class: 'storage-widget' });
    const buildRow = ({ title, meta, count, samples, locId, extraClass }) => {
      const card = h('div', { class: 'storage-row' + (extraClass ? ' ' + extraClass : '') });
      card.appendChild(h('div', { class: 'storage-row-head' },
        h('div', { class: 'storage-row-main' },
          h('div', { class: 'storage-row-name' }, title),
          h('div', { class: 'storage-row-meta muted text-xs' }, meta)
        ),
        h('div', { class: 'storage-row-count' }, String(count))
      ));
      if (samples.length) {
        const list = h('div', { class: 'storage-row-samples' });
        samples.forEach(x => {
          const chip = h('button', { class: 'storage-sample-chip', type: 'button',
            onclick: (e) => { e.stopPropagation(); openSampleDetail(x.id); } },
            h('span', { class: 'storage-sample-code mono' }, x.sampleCode),
            h('span', { class: 'storage-sample-sub muted text-xs' }, `${x.clientName || '—'} · ${x.status}`)
          );
          list.appendChild(chip);
        });
        card.appendChild(list);
      }
      if (locId) {
        const openBtn = h('button', { class: 'btn btn-ghost btn-sm storage-row-open', type: 'button',
          onclick: () => { state.sampleFilters.storage = locId; switchView('samples'); } },
          h('span', { class: 'btn-label' }, 'Filter registry'));
        card.appendChild(openBtn);
      }
      return card;
    };
    storageCounts.forEach(({ loc, count }) => {
      const samples = s.filter(x => x.storageLocationId === loc.id && x.status !== 'Disposed');
      grid.appendChild(buildRow({
        title: loc.name,
        meta: `${loc.type || 'Storage'}${loc.isFull ? ' · FULL' : ''}${loc.capacityNote ? ' · ' + loc.capacityNote : ''}`,
        count, samples, locId: loc.id,
        extraClass: loc.isFull ? 'is-full' : ''
      }));
    });
    if (unstoredCount) {
      const samples = s.filter(x => !x.storageLocationId && x.status !== 'Disposed');
      grid.appendChild(buildRow({
        title: 'Not yet stored',
        meta: 'Bottles in prep or being collected',
        count: unstoredCount, samples, locId: null,
        extraClass: 'is-unstored'
      }));
    }
    body.appendChild(grid);
    storageCard.appendChild(body);
    root.appendChild(storageCard);
  }

  // "Recent samples" is a desktop-only panel — on mobile the Samples tab in the
  // bottom nav is a tap away and the dashboard is for at-a-glance signals
  // (metrics + storage) only.
  const list = h('div', { class: 'card dashboard-recent-samples' });
  list.appendChild(h('div', { class: 'card-header' },
    h('h3', { class: 'card-title' }, 'Recent samples'),
    h('button', { class: 'btn btn-sm', type: 'button', onclick: () => switchView('samples') }, h('span',{class:'btn-label'},'Open registry'))
  ));
  const listBody = h('div', { class: 'card-body' });
  if (recentSamples.length === 0) {
    listBody.appendChild(emptyState({
      title: 'No samples yet',
      message: 'Register your first bottle to get started.',
      actionLabel: can('admin') ? '+ New sample' : null,
      onAction: () => openSampleDialog()
    }));
  } else {
    listBody.appendChild(h('div', { class: 'card-grid' }, ...recentSamples.map(sampleCard)));
  }
  list.appendChild(listBody);
  root.appendChild(list);
}
function greeting() {
  const h = new Date().getHours();
  if (h < 5)  return 'late evening';
  if (h < 12) return 'morning';
  if (h < 17) return 'afternoon';
  if (h < 22) return 'evening';
  return 'late evening';
}

function sampleCard(sample, opts = {}) {
  const storage = state.storageLocations.find(x => x.id === sample.storageLocationId)?.name || 'No storage';
  const selected = state.selectedSamples.has(sample.id);
  const showSelect = opts.allowSelect !== false && can('admin');
  return h('button', {
    class: 'sample-card' + (selected ? ' is-selected' : ''), type: 'button',
    'data-sample': sample.id,
    'aria-current': sample.id === state.selectedId ? 'true' : 'false',
    onclick: e => {
      // Long-press or Shift+click enters bulk mode
      if (e.shiftKey || state.selectedSamples.size > 0) {
        e.preventDefault();
        toggleSampleSelect(sample.id);
      } else {
        openSampleDetail(sample.id);
      }
    }
  },
    showSelect ? h('span', {
      class: 'select-box',
      role: 'checkbox',
      'aria-checked': selected,
      'aria-label': 'Select ' + sample.sampleCode,
      onclick: e => { e.stopPropagation(); toggleSampleSelect(sample.id); }
    }) : null,
    h('div', { class: 'top' },
      h('span', { class: 'code' }, sample.sampleCode),
      h('span', { class: 'chip ' + statusClass(sample.status) }, sample.status)
    ),
    h('div', { class: 'primary-line' }, `${sample.collectionSite || 'No site'} — ${sample.clientName || 'No client'}`),
    h('div', { class: 'meta' },
      h('span', null, sample.sourceType || '—'),
      h('span', null, storage),
      h('span', null, sample.assignedTo || 'Unassigned')
    )
  );
}

function toggleSampleSelect(id) {
  if (state.selectedSamples.has(id)) state.selectedSamples.delete(id);
  else state.selectedSamples.add(id);
  render();
}
function clearSampleSelection() {
  state.selectedSamples.clear();
  render();
}
function renderBulkActionBar() {
  if (state.selectedSamples.size === 0) return null;
  const count = state.selectedSamples.size;
  return h('div', { class: 'bulk-action-bar', role: 'toolbar', 'aria-label': 'Bulk actions' },
    h('span', { class: 'bulk-count' }, `${count} selected`),
    h('div', { class: 'bulk-actions' },
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => bulkAssign() }, h('span',{class:'btn-label'},'Assign…')),
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => bulkMarkStatus('Stored') }, h('span',{class:'btn-label'},'Mark Stored')),
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => bulkPrintQr() }, h('span',{class:'btn-label'},'Print QR')),
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => bulkExportCsv() }, h('span',{class:'btn-label'},'Export CSV')),
      h('button', { class: 'btn btn-sm btn-clear', type: 'button', onclick: clearSampleSelection }, h('span',{class:'btn-label'},'Clear'))
    )
  );
}
function bulkAssign() {
  if (allAnalystNames().length === 0) return notify({ type: 'warn', title: 'No analysts', description: 'Add people in Masters first.' });
  const count = state.selectedSamples.size;
  if (!count) return;
  $('#bulkAssignTitle').textContent = `Assign analysts to ${count} sample${count === 1 ? '' : 's'}`;
  $('#bulkAssignContext').textContent = `Pick 2 analysts. They will be assigned to every selected sample. Existing assignments will be overwritten.`;
  $('#bulkAssignValue').value = '';
  const wrap = $('#bulkAssignWrap');
  wrap.innerHTML = '';
  wrap.appendChild(analystMultiPicker('', 'bulkAssignValue'));
  $('#bulkAssignForm [data-form-error]').classList.add('hidden');
  $('#bulkAssignDialog').showModal();
}
$('#bulkAssignForm').addEventListener('submit', safe(async e => {
  e.preventDefault();
  const names = ($('#bulkAssignValue').value || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!names.length) {
    const banner = $('#bulkAssignForm [data-form-error]');
    banner.textContent = 'Pick at least one analyst.';
    banner.classList.remove('hidden');
    return;
  }
  const assignedTo = [...new Set([...assignedList(sample), ...names])].join(', ');
  const isPriority = $('#bulkAssignPriority').checked;
  const ids = [...state.selectedSamples];
  let ok = 0, fail = 0;
  for (const id of ids) {
    const sample = state.samples.find(s => s.id === id);
    if (!sample) continue;
    const sampleAssignedTo = [...new Set([...assignedList(sample), ...names])].join(', ');
    try {
      await api(`/api/samples/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          assignedTo: sampleAssignedTo,
          isPriority: isPriority
        })
      });
      ok++;
    } catch { fail++; }
  }
  $('#bulkAssignDialog').close();
  clearSampleSelection();
  await load();
  notify({ type: fail ? 'warn' : 'success', title: `${ok} assigned`, description: fail ? `${fail} failed` : `All to ${assignedTo}` });
}));
async function bulkMarkStatus(status) {
  const confirmed = await confirmDialog({ title: 'Bulk update', message: `Mark ${state.selectedSamples.size} samples as "${status}"?`, okLabel: 'Update' });
  if (!confirmed) return;
  const ids = [...state.selectedSamples];
  let ok = 0, fail = 0;
  for (const id of ids) {
    try { await api(`/api/samples/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }); ok++; }
    catch { fail++; }
  }
  clearSampleSelection();
  await load();
  notify({ type: fail ? 'warn' : 'success', title: `${ok} updated`, description: fail ? `${fail} failed` : null });
}
function bulkPrintQr() {
  const ids = [...state.selectedSamples].join(',');
  if (!ids) return;
  window.open(apiUrl(`/api/samples/bulk-tube-qr-labels?ids=${encodeURIComponent(ids)}&token=${encodeURIComponent(state.token)}`), '_blank');
}
function bulkExportCsv() {
  const ids = [...state.selectedSamples];
  const rows = state.samples.filter(s => ids.includes(s.id));
  const csv = ['Sample Code,Status,Client,Site,Source,Storage,Analyst,Created,Due'].concat(rows.map(s => [
    s.sampleCode, s.status, s.clientName, s.collectionSite, s.sourceType,
    state.storageLocations.find(l => l.id === s.storageLocationId)?.name || '',
    s.assignedTo || '',
    fmtDate(s.createdAt),
    s.dueAt ? fmtDate(s.dueAt) : ''
  ].map(v => `"${String(v).replaceAll('"','""')}"`).join(','))).join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `samples-${new Date().toISOString().slice(0,10)}.csv`; a.click();
  URL.revokeObjectURL(url);
  notify({ type: 'success', title: `${rows.length} samples exported` });
}

/* ---------------------------------------------------------------------- */
/* Samples registry + detail                                              */
/* ---------------------------------------------------------------------- */
function renderSamples() {
  const root = $('#samplesView');
  root.innerHTML = '';
  if (state.sampleDetailOpen && selectedSample()) {
    renderSampleDetail(root, selectedSample());
    return;
  }
  const rows = filteredSamples();
  root.appendChild(sampleFiltersEl(rows.length));
  if (rows.length === 0) {
    root.appendChild(emptyState({
      title: state.samples.length === 0 ? 'No samples yet' : 'No matches',
      message: state.samples.length === 0 ? 'Register your first bottle.' : 'Try clearing filters to see all records.',
      actionLabel: state.samples.length === 0 && can('admin') ? '+ New sample' : (state.samples.length ? 'Reset filters' : null),
      onAction: state.samples.length === 0 ? openSampleDialog : resetFilters
    }));
  } else {
    // Pagination: render at most PAGE_SIZE cards at a time, with a "Show more"
    // button below. Keeps the DOM small even with thousands of samples on the
    // client, and avoids the browser stalling on large arrays.
    const PAGE_SIZE = 60;
    state.samplesShown = Math.min(state.samplesShown || PAGE_SIZE, rows.length);
    const slice = rows.slice(0, state.samplesShown);
    const grid = h('div', { class: 'card-grid' + (state.selectedSamples.size > 0 ? ' bulk-mode' : '') }, ...slice.map(s => sampleCard(s)));
    root.appendChild(grid);
    if (rows.length > state.samplesShown) {
      const remaining = rows.length - state.samplesShown;
      const showN = Math.min(PAGE_SIZE, remaining);
      root.appendChild(h('div', { class: 'row', style: { justifyContent: 'center', margin: '16px 0' } },
        h('button', { class: 'btn', type: 'button', onclick: () => { state.samplesShown += showN; render(); } },
          h('span', { class: 'btn-label' }, `Show ${showN} more (${remaining} remaining)`))
      ));
    }
  }
  const bar = renderBulkActionBar();
  if (bar) root.appendChild(bar);
}
function sampleFiltersEl(count) {
  const f = state.sampleFilters;
  const projects = uniqueValues(state.samples.map(x => x.clientName));
  const collectors = uniqueValues(state.samples.map(x => x.collector));
  const analysts = uniqueValues(state.samples.map(x => x.assignedTo));
  // Mobile default: collapsed to recover vertical space. Desktop: open.
  // After the first interaction, we respect state.sampleFiltersOpen so the
  // user's choice sticks across renders. activeCount lets the summary flash
  // the fact that filters are applied even when collapsed.
  const activeCount = [f.q, f.status, f.from, f.to, f.project, f.collector, f.analyst].filter(Boolean).length;
  const isDesktop = (typeof window !== 'undefined') && window.matchMedia && window.matchMedia('(min-width: 821px)').matches;
  if (state.sampleFiltersOpen == null) state.sampleFiltersOpen = isDesktop;
  // Build filter body separately so we can wrap it in <details> cleanly.
  const filtersBody = h('div', { class: 'card-body' },
    h('div', { class: 'filters-bar' },
      fieldEl({ id: 'fSearch', label: 'Search', input: h('input', { class: 'input', id: 'fSearch', value: f.q, placeholder: 'Code, site, project, collector', oninput: e => {
        f.q = e.target.value;
        state.samplesShown = 0; // reset paging on new search
        clearTimeout(state._searchTimer);
        state._searchTimer = setTimeout(() => render(), 200);
      } }) }),
      fieldEl({ id: 'fStatus', label: 'Status', input: selectEl('fStatus', ['', ...STATUS_OPTIONS], f.status, v => { f.status = v; render(); }, 'All statuses') }),
      h('div', { class: 'field' },
        h('label', { class: 'field-label', for: 'fFrom' }, 'From date'),
        h('input', { class: 'input', type: 'date', id: 'fFrom', value: f.from, onchange: e => { f.from = e.target.value; render(); } })
      ),
      h('div', { class: 'field' },
        h('label', { class: 'field-label', for: 'fTo' }, 'To date'),
        h('input', { class: 'input', type: 'date', id: 'fTo', value: f.to, onchange: e => { f.to = e.target.value; render(); } })
      ),
      h('div', null,
        h('button', { class: 'btn', type: 'button', onclick: () => showMoreFilters(projects, collectors, analysts, f) }, h('span',{class:'btn-label'},'More filters'))
      )
    )
  );
  const detailsAttrs = { class: 'filters-collapse', open: state.sampleFiltersOpen ? true : null,
    ontoggle: e => { state.sampleFiltersOpen = e.target.open; } };
  const summary = h('summary', { class: 'filters-summary' },
    h('span', { class: 'filters-summary-label' }, 'Filters'),
    activeCount ? h('span', { class: 'filters-summary-count' }, String(activeCount)) : null,
    h('span', { class: 'filters-summary-chevron', 'aria-hidden': 'true' }, '')
  );
  return h('div', { class: 'card' },
    h('div', { class: 'card-header' },
      h('h3', { class: 'card-title' }, `${count} matching · ${state.samples.length} total`),
      h('div', { class: 'row', style: { gap: '12px', alignItems: 'center' } },
        h('label', { class: 'check-label text-sm', style: { marginRight: '8px' } },
          h('input', { class: 'checkbox', type: 'checkbox', checked: f.showArchived ? true : null,
            onchange: e => { f.showArchived = e.target.checked; render(); } }),
          h('span', null, 'Show archived')
        ),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: resetFilters }, h('span',{class:'btn-label'},'Reset filters'))
      )
    ),
    h('details', detailsAttrs, summary, filtersBody)
  );
}
function showMoreFilters(projects, collectors, analysts, f) {
  const fillSelect = (id, options, current) => {
    const sel = $(id); sel.innerHTML = '';
    sel.appendChild(h('option', { value: '' }, 'Any'));
    options.forEach(o => sel.appendChild(h('option', { value: o, selected: o === current ? true : null }, o)));
  };
  fillSelect('#mfProject', projects, f.project || '');
  fillSelect('#mfCollector', collectors, f.collector || '');
  fillSelect('#mfAnalyst', analysts, f.analyst || '');
  const form = $('#moreFiltersForm');
  form.onsubmit = (e) => {
    e.preventDefault();
    f.project = $('#mfProject').value;
    f.collector = $('#mfCollector').value;
    f.analyst = $('#mfAnalyst').value;
    $('#moreFiltersDialog').close();
    render();
  };
  $('#mfClear').onclick = () => {
    $('#mfProject').value = '';
    $('#mfCollector').value = '';
    $('#mfAnalyst').value = '';
  };
  $('#moreFiltersDialog').showModal();
}

// Lightweight reason-reason dialog built on the reject dialog shell
function rejectReasonDialog({ title, subject, context, required = true }) {
  return new Promise(resolve => {
    $('#rejectTitle').textContent = title || ('Reject ' + (subject || ''));
    $('#rejectContext').textContent = context || 'This decision is recorded in the activity log.';
    const reasonLabel = $('#rejectForm label[for="rejectReason"]');
    if (reasonLabel) reasonLabel.innerHTML = required ? 'Reason <span class="required">*</span>' : 'Reason (optional)';
    $('#rejectReason').value = '';
    $('#rejectReason').required = required;
    const banner = $('#rejectForm [data-form-error]'); banner.classList.add('hidden');
    const form = $('#rejectForm');
    const dlg = $('#rejectDialog');
    // Temporarily hijack the submit handler
    const previousOnSubmit = form.onsubmit;
    const prevListeners = state._rejectFormHijack;
    state._rejectFormHijack = true;
    const onSubmit = (e) => {
      e.preventDefault(); e.stopImmediatePropagation();
      const v = $('#rejectReason').value.trim();
      if (required && !v) { banner.textContent = 'Reason is required.'; banner.classList.remove('hidden'); return; }
      form.removeEventListener('submit', onSubmit, true);
      state._rejectFormHijack = prevListeners;
      dlg.close();
      resolve(v);
    };
    const onClose = () => {
      form.removeEventListener('submit', onSubmit, true);
      dlg.removeEventListener('close', onClose);
      state._rejectFormHijack = prevListeners;
      resolve(null);
    };
    form.addEventListener('submit', onSubmit, true);
    dlg.addEventListener('close', onClose);
    dlg.showModal();
  });
}
function fieldEl({ id, label, input }) {
  return h('div', { class: 'field' },
    h('label', { class: 'field-label sr-only', for: id }, label),
    input
  );
}
function selectEl(id, options, value, onChange, placeholder) {
  const sel = h('select', { class: 'select', id, onchange: e => onChange(e.target.value) });
  options.forEach(o => {
    if (o === '' && placeholder) sel.appendChild(h('option', { value: '' }, placeholder));
    else sel.appendChild(h('option', { value: o, selected: o === value ? true : null }, o));
  });
  return sel;
}
function uniqueValues(arr) { return [...new Set(arr.filter(Boolean))].sort((a,b) => a.localeCompare(b)); }
function resetFilters() {
  state.sampleFilters = { q:'', status:'', from:'', to:'', project:'', collector:'', analyst:'', storage:'', showArchived: false };
  state.samplesShown = 0;
  render();
}
function filteredSamples() {
  const f = state.sampleFilters;
  const q = f.q.toLowerCase();
  const from = f.from ? new Date(f.from + 'T00:00:00').getTime() : 0;
  const to = f.to ? new Date(f.to + 'T23:59:59').getTime() : Infinity;
  return state.samples.filter(s => {
    // Expanded search: matches sample code, project, site, collector,
    // assigned analyst, source, source-water type, storage location name,
    // status, sampling / analysis / disposal dates, and any parameter name.
    const storageName = state.storageLocations.find(l => l.id === s.storageLocationId)?.name || '';
    const paramNames = (s.results || []).map(r => r.parameter).join(' ');
    const text = [
      s.sampleCode, s.clientName, s.collectionSite, s.assignedTo, s.collector,
      s.sourceType, s.status, storageName, paramNames,
      s.collectedAt || '', s.receivedAt || '', s.reviewedAt || '', s.disposal?.disposedAt || '',
      (s.collectedAt || s.receivedAt || '').slice(0, 10) // YYYY-MM-DD form for "2026-09-30"
    ].join(' ').toLowerCase();
    const created = new Date(s.createdAt || s.receivedAt || 0).getTime();
    return (!q || text.includes(q))
      && (!f.status || s.status === f.status)
      && (!f.project || s.clientName === f.project)
      && (!f.collector || s.collector === f.collector)
      && (!f.analyst || (s.assignedTo || '').split(',').map(x=>x.trim()).includes(f.analyst))
      && (!f.storage || s.storageLocationId === f.storage)
      && (f.showArchived || !s.archivedAt)
      && created >= from && created <= to;
  });
}
function selectedSample() { return state.samples.find(x => x.id === state.selectedId) || state.samples[0]; }
function openSampleDetail(id) {
  state.selectedId = id;
  state.view = 'samples';
  state.sampleDetailOpen = true;
  state.tab = 'overview';
  render();
}

/* ---------------------------------------------------------------------- */
/* Sample detail                                                          */
/* ---------------------------------------------------------------------- */
function renderSampleDetail(root, sample) {
  const storage = state.storageLocations.find(x => x.id === sample.storageLocationId)?.name || '';
  const hasBook = (sample.files || []).some(f => (f.category || '').includes('Book') || (f.category || '').includes('Written'));
  const hasResults = (sample.results || []).length > 0;
  const hasStorage = !!sample.storageLocationId;

  // Header
  root.appendChild(h('div', { class: 'sample-header' },
    h('div', null,
      h('div', { class: 'row', style: { gap: '12px' } },
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => { state.sampleDetailOpen = false; render(); } }, h('span',{class:'btn-label'},'← Back')),
        h('h2', null, sample.sampleCode)
      ),
      h('div', { class: 'subline' }, `${sample.clientName || 'No client'} · ${sample.collectionSite || 'No site'} · ${sample.sourceType || ''}`)
    ),
    h('span', { class: 'chip ' + statusClass(sample.status) }, sample.status)
  ));

  // Lifecycle strip
  root.appendChild(lifecycleStripEl(sample));

  // 3-pane on wide screens
  const layout = h('div', { class: 'ledger-layout', 'data-panes': '2' });
  const mainCol = h('div');
  const rail = h('aside', { class: 'audit-rail card' },
    h('div', { class: 'audit-rail-title' }, 'Activity & custody'),
    auditTimelineEl(sample)
  );

  // Tabs
  const tabsEl = h('div', { class: 'tabs', role: 'tablist' });
  // Enter Results tab only appears when the current user is actually allowed
  // to write to THIS sample — admins always, analysts only when assigned.
  const tabs = [
    { id: 'overview', label: 'Workflow' },
    canWorkOn(sample) && { id: 'sheet', label: 'Enter results' },
    { id: 'results', label: 'Saved results' },
    canUploadFiles() && canWorkOn(sample) && { id: 'files', label: 'Files' },
    can('admin') && { id: 'retention', label: 'Retention' },
    { id: 'history', label: 'History' }
  ].filter(Boolean);
  tabs.forEach(t => {
    tabsEl.appendChild(h('button', { class: 'tab', type: 'button', role: 'tab', 'aria-selected': state.tab === t.id, onclick: () => { state.tab = t.id; render(); } }, t.label));
  });
  mainCol.appendChild(tabsEl);

  // Tab body
  const tabBody = h('div', { style: { marginTop: '16px' } });
  if (!tabs.some(t => t.id === state.tab)) state.tab = 'overview';
  if (state.tab === 'overview')   tabBody.appendChild(overviewTab(sample));
  if (state.tab === 'sheet')      tabBody.appendChild(sheetTab(sample));
  if (state.tab === 'results')    tabBody.appendChild(resultsTab(sample));
  if (state.tab === 'files')      tabBody.appendChild(filesTab(sample));
  if (state.tab === 'retention')  tabBody.appendChild(retentionTab(sample));
  if (state.tab === 'history')    tabBody.appendChild(h('div', { class: 'card' }, h('div', { class: 'card-body' }, auditTimelineEl(sample))));
  mainCol.appendChild(tabBody);

  // QR + facts card — left column is the sample photo (full height),
  // right column carries facts, readiness strip, then the QR + actions panel.
  const details = h('div', { class: 'card', style: { marginBottom: '16px' } });
  details.appendChild(h('div', { class: 'card-body' },
    h('div', { class: 'detail-body' },
      // Left: photo with the QR panel under it, so the column isn't empty space.
      h('div', { class: 'detail-left' }, samplePhotoCard(sample), sampleQrPanel(sample)),
      h('div', { class: 'stack detail-right' },
        // Stat strip: the 4 things every reviewer asks for first.
        h('div', { class: 'detail-stat-strip' },
          statTile('Target completion', sample.dueAt ? fmtDate(sample.dueAt) : '—', sample.dueAt && new Date(sample.dueAt) < new Date() && sample.status !== 'Approved' && sample.status !== 'Disposed' ? 'overdue' : null),
          statTile('Tests', (sample.requestedTests || []).join(', ') || '—'),
          statTile('Analyst' + (assignedList(sample).length > 1 ? 's' : ''), sample.assignedTo || 'Unassigned'),
          statTile('Storage', storage)
        ),
        // One compact grid instead of three stacked boxes: same facts, a third of the height.
        h('div', { class: 'facts-compact' },
              factEl('Project / client', sample.clientName),
              factEl('Site', sample.collectionSite),
              factEl('Source', sample.sourceType),
              // Sampling GPS + sampled time land on the sample row during
              // /collect — surfacing them here keeps the chain-of-custody
              // visible on the main view instead of only in the audit log.
              factEl('Sampling GPS', (sample.collectionLat && sample.collectionLng)
                ? h('a', {
                    href: `https://www.google.com/maps?q=${encodeURIComponent(sample.collectionLat + ',' + sample.collectionLng)}`,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    class: 'gps-link',
                    title: 'Open on Google Maps'
                  }, `${sample.collectionLat}, ${sample.collectionLng}`)
                : (sample.status === 'Bottle Ready' ? 'Not collected yet' : '—')),
              factEl('Sampled at', sample.collectedAt
                ? fmtDate(sample.collectedAt)
                : (sample.status === 'Bottle Ready' ? 'Not collected yet' : '—')),
              factEl('Collectors', collectorList(sample).join(', ') || 'Any analyst'),
              factEl('Collected by', sample.collector || (sample.status === 'Bottle Ready' ? 'Not collected yet' : '—')),
              factEl('Retention', sample.retentionStatus || 'Active'),
              factEl('Bottle labelled', fmtDate(sample.createdAt || sample.receivedAt)),
              factEl('Last updated', fmtDate(sample.updatedAt || sample.receivedAt))
        ),
        h('div', { class: 'readiness' },
          h('span', { class: 'ready-item', 'data-done': String(hasStorage) }, `Storage ${hasStorage ? 'set' : 'needed'}`),
          h('span', { class: 'ready-item', 'data-done': String(hasBook) }, `Written record ${hasBook ? 'uploaded' : 'needed'}`),
          h('span', { class: 'ready-item', 'data-done': String(hasResults) }, `Results ${hasResults ? 'entered' : 'needed'}`),
          h('span', { class: 'ready-item', 'data-done': String(sample.status === 'Approved') }, `Approval ${sample.status === 'Approved' ? 'done' : 'pending'}`)
        )
      )
    )
  ));

  mainCol.insertBefore(details, tabsEl);
  layout.appendChild(mainCol);
  layout.appendChild(rail);
  root.appendChild(layout);
}
function factEl(label, value) {
  return h('div', { class: 'fact' },
    h('div', { class: 'fact-label' }, label),
    h('div', { class: 'fact-value' }, value || '—')
  );
}
function statTile(label, value, flag) {
  return h('div', { class: 'stat-tile' + (flag ? ' is-' + flag : '') },
    h('div', { class: 'stat-tile-label' }, label),
    h('div', { class: 'stat-tile-value' }, value || '—')
  );
}
// Sample photo card — supports both the first upload AND replacing an existing
// photo. All versions stay in the Files tab for audit (append-only); the card
// shows the newest one (the API returns files ORDER BY uploaded_at DESC and
// we pick the first match). GPS is captured only when the uploader is the
// named collector AND the sample is still in the field phase — in the lab,
// GPS would be lab coordinates, which would be a misleading signal.
function samplePhotoCard(sample) {
  const photos = (sample.files || []).filter(f => f.category === 'Sample Photo');
  const photo = photos[0];
  const previousCount = Math.max(0, photos.length - 1);

  // Two pickers: the camera (GPS from this device, now) and the gallery, for a
  // photo already taken at the site when there was no time to upload there
  // (GPS and time are then read from the photo's own metadata).
  const input = h('input', {
    type: 'file', accept: 'image/*', capture: 'environment',
    style: { display: 'none' }, id: 'samplePhotoPicker-' + sample.id,
    'aria-label': 'Take a sample photo with the camera'
  });
  const galleryInput = h('input', {
    type: 'file', accept: 'image/*',
    style: { display: 'none' }, id: 'samplePhotoGallery-' + sample.id,
    'aria-label': 'Upload a sample photo from the gallery'
  });
  const status = h('div', { class: 'muted text-xs', style: { marginTop: '8px' } }, '');

  // Any admin or analyst in the lab may attach or replace a sample photo.
  // Trust model: the lab is a small team; the audit log records uploadedBy on
  // every file, so misuse is attributable rather than prevented at the API.
  // In the field the photo is the collection act: only the sample's chosen
  // collectors (or any collector/analyst when none chosen). Later, any analyst.
  const canUploadHere = ['Bottle Ready', 'Sample Collected'].includes(sample.status) ? canCollect(sample) : canUploadFiles();

  const handlePhoto = async (file, fromGallery) => {
    if (!file) return;
    // Read the photo's own GPS/time before compression (re-encoding drops it).
    const exif = fromGallery ? await readExifGps(file) : null;
    status.textContent = 'Compressing photo…';
    const compressed = await compressImage(file);
    const takenAt = (exif && exif.takenAt) || new Date().toISOString();

    // GPS capture rule: when the sample is still in the field phase
    // (Bottle Ready or Sample Collected), the person uploading is treated as
    // being at the sampling site, so we ask the browser for coordinates. Past
    // field phase, GPS would just be lab coordinates — skip it.
    const inFieldPhase = sample.status === 'Bottle Ready' || sample.status === 'Sample Collected';
    let lat = '', lng = '', accuracy = '';
    if (inFieldPhase && fromGallery) {
      if (exif) ({ lat, lng } = exif);
    } else if (inFieldPhase) {
      status.textContent = 'Getting an accurate GPS fix…';
      const pos = await getBestPosition({ onUpdate: m => { status.textContent = `Getting an accurate GPS fix… ±${m} m`; } });
      if (pos) ({ lat, lng, accuracy } = pos);
    }

    status.textContent = 'Uploading photo…';
    const fd = new FormData();
    fd.append('category', 'Sample Photo');
    fd.append('files', compressed);
    fd.append('takenAt', takenAt);
    if (lat) fd.append('lat', lat);
    if (lng) fd.append('lng', lng);

    try {
      await api(`/api/samples/${sample.id}/files`, { method: 'POST', body: fd });

      // In the field phase the photo IS the collection act: fire /collect so
      // the sample's own GPS, sampled-at and status (→ Sample Collected) are
      // updated. A re-taken photo on a Sample Collected bottle refreshes the
      // GPS too. Without a GPS fix the bottle still moves on (server keeps any
      // earlier coordinates) and the user is told to allow location access.
      let advancedToCollected = false;
      if (inFieldPhase && canCollect(sample) && (lat || sample.status === 'Bottle Ready')) {
        try {
          const collectBody = {
            collectionSite: sample.collectionSite || '',
            collectedAt: takenAt,
            collectionLat: lat || null,
            collectionLng: lng || null
          };
          await api(`/api/samples/${sample.id}/collect`, {
            method: 'POST', body: JSON.stringify(collectBody)
          });
          advancedToCollected = true;
        } catch (e) {
          // /collect refuses non-admin, non-collector callers — in that case
          // the photo is still saved; just the sample row doesn't advance.
          console.warn('photo saved but /collect refused:', e.message);
        }
      }

      await load();
      if (lat && accuracy > 100) {
        notify({ type: 'warn', title: `GPS is approximate (±${accuracy} m)`,
          description: 'This device has no precise GPS fix (laptops use Wi-Fi location). For the real site position, take the photo on a phone outdoors with location on.' });
      }
      if (inFieldPhase && !lat) {
        notify(fromGallery
          ? { type: 'warn', title: 'No location in this photo',
              description: 'The photo has no GPS saved in it (the camera\'s location tag was off, or the phone removed it when sharing). Enter the coordinates in the Workflow tab, or take the photo with the camera at the site.' }
          : { type: 'warn', title: 'GPS not captured',
              description: 'Allow location access for this site in your browser (and turn on phone location), then retake the photo to record the sampling GPS.' });
      }
      const gpsBit = lat ? ` · GPS ${lat}, ${lng}${fromGallery ? ' (from photo)' : ` (±${accuracy}m)`}` : '';
      notify({
        type: 'success',
        title: advancedToCollected ? (sample.status === 'Bottle Ready' ? 'Sample collected' : 'Photo replaced · sampling GPS updated') : (photo ? 'Photo replaced' : 'Photo attached'),
        description: advancedToCollected
          ? `${sample.sampleCode} marked collected at ${new Date(takenAt).toLocaleString()}${gpsBit}`
          : `Captured ${new Date(takenAt).toLocaleString()}${gpsBit}`
      });
    } catch (e) {
      notify({ type: 'error', title: 'Photo upload failed', description: e.message });
      status.textContent = '';
    }
  };
  input.onchange = safe(() => handlePhoto(input.files?.[0], false));
  galleryInput.onchange = safe(() => handlePhoto(galleryInput.files?.[0], true));
  const galleryBtn = (label) => h('button', { class: 'btn btn-sm', type: 'button', onclick: () => galleryInput.click() }, h('span', { class: 'btn-label' }, label));

  if (photo) {
    // Clean image + Replace button on hover (and the previous-versions hint
    // when there's more than one). The sampling GPS and sampled time live in
    // the Identity panel below — they belong to the sample, not the photo.
    return h('div', { class: 'sample-photo-card has-photo' },
      h('img', { class: 'sample-photo', src: mediaUrl(photo.url), alt: 'Sample photo for ' + sample.sampleCode }),
      canUploadHere ? h('div', { class: 'sample-photo-actions' },
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => input.click() }, h('span', { class: 'btn-label' }, 'Replace photo')),
        galleryBtn('From gallery'),
        previousCount > 0
          ? h('div', { class: 'sample-photo-prev muted text-xs' }, `${previousCount} earlier version${previousCount > 1 ? 's' : ''} in Files tab`)
          : null,
        input, galleryInput,
        status
      ) : null
    );
  }

  // No photo yet — the Add CTA.
  return h('div', { class: 'sample-photo-card empty-photo-card' },
    h('div', { class: 'empty-photo-inner' },
      h('div', { class: 'empty-photo-icon', 'aria-hidden': 'true' }, ''),
      h('div', { class: 'empty-photo-title' }, 'No sample photo yet'),
      canUploadHere
        ? h('div', { class: 'row', style: { gap: '8px', justifyContent: 'center', flexWrap: 'wrap' } },
            h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => input.click() }, h('span', { class: 'btn-label' }, 'Take photo')),
            galleryBtn('Upload from gallery'))
        : h('div', { class: 'muted text-xs' }, 'You cannot upload to this sample.'),
      input, galleryInput,
      status
    )
  );
}
// Right column, below the readiness strip: QR + code caption + print buttons.
// H1: QR + print URLs are fetched via POST /api/download-url (short-lived
// signed URL) rather than appending ?token=. The bearer token never lands
// in a URL that could leak into logs, history or referrer.
async function openSignedPath(path) {
  try {
    const url = await fetchSignedMediaUrl(path);
    if (url) window.open(url, '_blank');
  } catch (e) {
    notify({ type: 'error', title: 'Could not open', description: e.message });
  }
}
function sampleQrPanel(sample) {
  const qrImg = h('img', { class: 'qr-image', alt: 'QR code for ' + sample.sampleCode });
  signedHref(`/api/samples/${sample.id}/qr.svg`, qrImg, 'src');
  const pdfLink = h('a', { class: 'btn btn-primary btn-sm', href: '#', target: '_blank', rel: 'noopener' }, h('span',{class:'btn-label'},'Download PDF'));
  signedHref(`/api/samples/${sample.id}/report.pdf`, pdfLink, 'href');
  return h('div', { class: 'qr-panel' },
    h('div', { class: 'qr-panel-main' },
      qrImg,
      h('div', { class: 'qr-caption' },
        h('div', { class: 'qr-caption-label' }, 'Sample code'),
        h('div', { class: 'qr-caption-code mono' }, sample.sampleCode),
        h('div', { class: 'qr-caption-hint' }, 'Scan to open on any device')
      )
    ),
    h('div', { class: 'qr-panel-actions' },
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => openSignedPath(`/api/samples/${sample.id}/tube-label`) }, h('span',{class:'btn-label'},'Print QR label')),
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => openSignedPath(`/api/samples/${sample.id}/report`) }, h('span',{class:'btn-label'},'Print report')),
      pdfLink
    )
  );
}

function lifecycleStripEl(sample) {
  // Map off-strip statuses onto a strip step so the pipeline stays legible.
  // 'Results Entered' is semantically between In Analysis and Needs Review — park on 'In Analysis'.
  // 'Flagged' is a return-to-analyst — park on 'In Analysis' with a flag badge.
  // 'Disposed' is a terminal state past Approved — show the whole strip done + a disposed badge.
  const stripMap = {
    'Results Entered': 'In Analysis',
    'Flagged': 'In Analysis',
    'Disposed': 'Approved',
  };
  const effectiveStatus = stripMap[sample.status] || sample.status;
  const idx = LIFECYCLE_STRIP.indexOf(effectiveStatus);
  const sideState = sample.status === 'Flagged' ? 'flagged'
                  : sample.status === 'Disposed' ? 'disposed'
                  : sample.status === 'Results Entered' ? 'results-entered'
                  : null;
  const container = h('div', { class: 'lifecycle-strip' + (sideState ? ' is-' + sideState : '') });
  LIFECYCLE_STRIP.forEach((step, i) => {
    if (i > 0) container.appendChild(h('span', { class: 'connector' }));
    const isDone = sample.status === 'Disposed' ? true : i < idx;
    const isCurrent = i === idx;
    container.appendChild(h('span', { class: 'step', 'data-done': isDone ? 'true' : null, 'data-current': isCurrent ? 'true' : null },
      h('span', { class: 'dot' }),
      step
    ));
  });
  if (sideState) {
    container.appendChild(h('span', { class: 'lifecycle-badge chip ' + statusClass(sample.status) }, sample.status));
  }
  return container;
}

function overviewTab(sample) {
  if (!canModifySamples() && !canCollect(sample)) return emptyState({ title: 'Read-only', message: 'This role cannot modify samples.' });
  // Analyst who isn't the assignee gets a read-only view — except for
  // storage, which is a physical logistics concern (anyone might need to
  // move a sample to make room for a new batch). That control stays live.
  if (!canWorkOn(sample)) {
    const who = sample.assignedTo ? `assigned to ${sample.assignedTo}` : 'not yet assigned';
    const isCollector = canCollect(sample) && !can('admin');
    // Whoever was chosen to collect it, or did collect it, can fix the site name until approval.
    const canEditSite = isCollector || ((collectorList(sample).includes(state.user?.name) || sample.collector === state.user?.name)
      && !['Approved', 'Disposed'].includes(sample.status));
    const wrap = h('div', { class: 'card' }, h('div', { class: 'card-body' },
      h('strong', null, isCollector ? 'Collector steps' : 'Read-only view'),
      h('div', { class: 'muted text-sm', style: { marginTop: '6px', marginBottom: '16px' } },
        isCollector
          ? 'Take the bottle photo at the site (GPS and time are captured automatically), then log the bottle into storage when you are back in the lab.'
          : `This sample is ${who}. Ask an admin to reassign it to you to change status, dates, or enter results.`),
      canEditSite ? h('div', { class: 'storage-move-row', style: { marginBottom: '16px' } },
        h('div', { class: 'field', style: { gridColumn: 'span 2' } },
          h('label', { class: 'field-label', for: 'collectorSite' }, 'Sampling site (correct it if the GPS name is wrong)'),
          h('input', { class: 'input', id: 'collectorSite', list: 'siteList', autocomplete: 'off', value: sample.collectionSite || '' })
        ),
        h('button', { class: 'btn', type: 'button', onclick: safe(async () => {
          const updated = await api(`/api/samples/${sample.id}`, { method: 'PATCH', body: JSON.stringify({ collectionSite: $('#collectorSite').value }) });
          Object.assign(sample, updated); await load();
          notify({ type: 'success', title: 'Site updated', description: `${sample.sampleCode}: ${sample.collectionSite || '—'}` });
        }) }, h('span', { class: 'btn-label' }, 'Save site'))
      ) : null,
      h('div', { class: 'storage-move-row' },
        h('div', { class: 'field' },
          h('label', { class: 'field-label', for: 'moveStorage' }, isCollector ? 'Log into storage' : 'Move to different storage'),
          storageSelect(sample.storageLocationId, 'moveStorage')
        ),
        h('div', { class: 'field' },
          h('label', { class: 'field-label', for: 'moveStorageReason' }, 'Reason (optional)'),
          h('input', { class: 'input', id: 'moveStorageReason', placeholder: 'e.g. freed the shelf for today\'s new batch' })
        ),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => moveStorage(sample) }, h('span',{class:'btn-label'},'Move storage'))
      )
    ));
    return wrap;
  }
  const wrap = h('div', { class: 'card' },
    h('div', { class: 'card-body' },
      h('div', { class: 'form-error-banner hidden', 'data-form-error': true }),
      h('div', { class: 'form-grid' },
        fieldWith('Lab step', (() => {
          // "Approved" uses the signed /approve ceremony; "Disposed" uses the
          // /lifecycle flow. Neither can be set here via PATCH, so hide them
          // from the picker instead of inviting a failed save. Keep the
          // current status visible even if it's one of those (so an already-
          // Approved sample shows "Approved" selected, read-only).
          const picker = STATUS_OPTIONS.filter(s =>
            !['Approved','Disposed'].includes(s) || s === sample.status
          );
          return selectFor(picker, sample.status, 'editStatus');
        })()),
        fieldWith('Analysts (pick 2)', analystMultiPicker(sample.assignedTo || '', 'editAnalyst')),
        can('admin') ? fieldWith('Collectors (up to 3)', analystMultiPicker(sample.assignedCollectors || '', 'editCollectors', collectorPick())) : null,
        fieldWith('Current storage', storageSelect(sample.storageLocationId, 'editStorage')),
        fieldWith('Sampling site', h('input', { class: 'input', id: 'editSite', list: 'siteList', autocomplete: 'off', value: sample.collectionSite || '', placeholder: 'Filled from GPS; correct it if wrong' })),
        fieldWith('Target completion', h('input', { class: 'input', id: 'editDueAt', type: 'datetime-local', value: toDateTimeLocal(sample.dueAt) })),
        h('div', { class: 'field' },
          h('label', { class: 'field-label', for: 'editCollectionLat' }, 'Collection Latitude'),
          h('input', { class: 'input', id: 'editCollectionLat', type: 'text', placeholder: 'Latitude' })
        ),
        h('div', { class: 'field' },
          h('label', { class: 'field-label', for: 'editCollectionLng' }, 'Collection Longitude'),
          h('input', { class: 'input', id: 'editCollectionLng', type: 'text', placeholder: 'Longitude' })
        ),
        h('div', { class: 'field field-wide' },
          h('label', { class: 'field-label', for: 'editNotes' }, 'Movement / work note'),
          h('textarea', { class: 'textarea', id: 'editNotes' }, sample.notes || '')
        ),
        h('div', { class: 'field field-wide' },
          h('label', { class: 'field-label', for: 'editReason' }, 'Reason for change (optional)'),
          h('input', { class: 'input', id: 'editReason', placeholder: 'e.g. corrected storage location after inspection' })
        )
        )
      ),
      h('div', { class: 'row', style: { justifyContent: 'flex-end', gap: '8px' } },
        canApprove() && sample.status !== 'Approved' && (sample.results || []).length > 0 ? h('button', { class: 'btn', type: 'button', onclick: () => beginApproval(sample) }, h('span',{class:'btn-label'},'Approve results…')) : null,
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => saveWorkflowUpdate(sample) }, h('span',{class:'btn-label'},'Save update'))
      )
    )
  ;
  return wrap;
}
function fieldWith(label, input) {
  // Accessibility: for a native form control (input/select/textarea/button/
  // output/meter/progress) wire a real <label for=…>. For a composite element
  // (a wrapper <div> that holds its own picker + hidden field) do NOT create
  // a <label for=…> — Chrome's auditor flags it as "Incorrect use of
  // <label for=FORM_ELEMENT>" because the target isn't a form control.
  // Instead expose the composite as role=group with aria-labelledby so screen
  // readers still announce its name.
  const nativeFormTags = ['INPUT','SELECT','TEXTAREA','BUTTON','OUTPUT','METER','PROGRESS'];
  const isNative = input && input.tagName && nativeFormTags.includes(input.tagName);
  if (isNative) {
    const existingId = input.id;
    const genId = existingId || ('f-' + Math.random().toString(36).slice(2, 10));
    if (!existingId) input.setAttribute('id', genId);
    if (!input.hasAttribute('aria-label')) {
      input.setAttribute('aria-label', typeof label === 'string' ? label : '');
    }
    return h('div', { class: 'field' },
      h('label', { class: 'field-label', for: genId }, label),
      input
    );
  }
  // Composite element: wrap with role=group + aria-labelledby.
  const groupId = 'g-' + Math.random().toString(36).slice(2, 10);
  if (input && input.setAttribute) {
    if (!input.hasAttribute('role')) input.setAttribute('role', 'group');
    if (!input.hasAttribute('aria-labelledby') && !input.hasAttribute('aria-label')) {
      input.setAttribute('aria-labelledby', groupId);
    }
  }
  return h('div', { class: 'field' },
    h('div', { class: 'field-label', id: groupId }, label),
    input
  );
}
function selectFor(options, value, id) {
  const sel = h('select', { class: 'select', id });
  options.forEach(o => sel.appendChild(h('option', { value: o === 'Unassigned' ? '' : o, selected: o === value ? true : null }, o)));
  return sel;
}
// Multi-select picker for analyst assignment. Shows selected names as
// chips and a dropdown to add more. The underlying element is a hidden
// input (id=`id`) whose value is a comma-separated name list, so the
// existing form-serialization keeps working.
function analystMultiPicker(initial, id, { max = 2, options = allAnalystNames, noun = 'analyst', nouns = 'analysts' } = {}) {
  const wrap = h('div', { class: 'analyst-picker' });
  const hidden = h('input', { type: 'hidden', id, value: initial || '' });
  const chipsRow = h('div', { class: 'analyst-chips' });
  const names = () => String(hidden.value || '').split(',').map(s => s.trim()).filter(Boolean);
  const render = () => {
    chipsRow.innerHTML = '';
    const picked = names();
    picked.forEach(n => {
      const chip = h('span', { class: 'chip chip-role' }, n);
      const x = h('button', { class: 'chip-x', type: 'button', 'aria-label': 'Remove ' + n }, '✕');
      x.onclick = () => { hidden.value = picked.filter(x => x !== n).join(', '); render(); };
      chip.appendChild(x);
      chipsRow.appendChild(chip);
    });
    if (!picked.length) chipsRow.appendChild(h('span', { class: 'muted text-sm' }, max === 2 ? `Pick 2 ${nouns}` : `Pick up to ${max} ${nouns}`));
    // Rebuild dropdown with people not yet picked
    sel.innerHTML = '';
    const atMax = picked.length >= max;
    sel.appendChild(h('option', { value: '' }, atMax ? `${max} ${nouns} chosen` : `+ Add ${noun}`));
    sel.disabled = atMax;
    if (!atMax) options().filter(n => !picked.includes(n)).forEach(n => sel.appendChild(h('option', { value: n }, n)));
  };
  const sel = h('select', { class: 'select analyst-picker-add', name: 'add-' + id, 'aria-label': `Add ${noun} to this sample` });
  sel.onchange = () => {
    if (!sel.value) return;
    const picked = names();
    if (picked.length >= max) { sel.value = ''; return; }
    if (!picked.includes(sel.value)) {
      picked.push(sel.value);
      hidden.value = picked.join(', ');
    }
    render();
  };
  wrap.appendChild(hidden);
  wrap.appendChild(chipsRow);
  wrap.appendChild(sel);
  setTimeout(render, 0);
  return wrap;
}
// Collectors are chosen from the analysts: the same people collect in the field and run the tests.
function collectorPick() { return { max: 3, options: allAnalystNames, noun: 'collector', nouns: 'collectors' }; }
function storageSelect(value, id) {
  const sel = h('select', { class: 'select', id });
  sel.appendChild(h('option', { value: '' }, 'Not stored yet'));
  state.storageLocations.forEach(loc => {
    const full = loc.isFull && loc.id !== value;
    const label = loc.name + (loc.isFull ? ' — FULL' : '') + (loc.active === false ? ' — INACTIVE' : '');
    sel.appendChild(h('option', { value: loc.id, selected: loc.id === value ? true : null, disabled: (full || loc.active === false) ? true : null }, label));
  });
  return sel;
}
function toDateTimeLocal(v) {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  return new Date(d.getTime() - d.getTimezoneOffset()*60000).toISOString().slice(0,16);
}
async function moveStorage(sample) {
  const nextId = $('#moveStorage').value;
  const reason = $('#moveStorageReason')?.value || '';
  if (nextId === (sample.storageLocationId || '')) {
    return notify({ type: 'warn', title: 'No change', description: 'Sample is already in that storage.' });
  }
  try {
    const updated = await api(`/api/samples/${sample.id}/storage`, {
      method: 'POST',
      body: JSON.stringify({ storageLocationId: nextId, reason })
    });
    Object.assign(sample, updated);
    await load();
    notify({ type: 'success', title: 'Storage updated', description: `${sample.sampleCode} moved. Recorded in the activity log.` });
  } catch (e) {
    notify({ type: 'error', title: 'Move failed', description: e.message });
  }
}
async function saveWorkflowUpdate(sample) {
  try {
    // Only send `status` if the user actually changed it. Posting the current
    // value back is a no-op server-side AND, if the current value is Approved
    // or Disposed (which the PATCH endpoint refuses on purpose), the request
    // fails with 400. The dedicated /approve and /lifecycle flows own those
    // transitions.
    const chosenStatus = $('#editStatus').value;
    const body = {
      assignedTo: $('#editAnalyst').value,
      ...($('#editCollectors') ? { assignedCollectors: $('#editCollectors').value } : {}),
      storageLocationId: $('#editStorage').value,
      collectionSite: $('#editSite')?.value ?? sample.collectionSite,
      dueAt: $('#editDueAt').value ? new Date($('#editDueAt').value).toISOString() : '',
      notes: $('#editNotes').value,
      reasonForChange: $('#editReason').value,
      collectionLat: $('#editCollectionLat')?.value || null,
      collectionLng: $('#editCollectionLng')?.value || null
    };
    if (chosenStatus && chosenStatus !== sample.status) body.status = chosenStatus;
    const updated = await api(`/api/samples/${sample.id}`, { method: 'PATCH', body: JSON.stringify(body) });
    Object.assign(sample, updated);
    await load();
    notify({ type: 'success', title: 'Update saved', description: `${sample.sampleCode} — changes recorded in the activity log.` });
  } catch (e) {
    notify({ type: 'error', title: 'Save failed', description: e.message });
  }
}

function sheetTab(sample) {
  const wrap = h('div', { class: 'stack-lg' });
  // Belt-and-suspenders: if an analyst somehow lands here (e.g. tab was open
  // in another window when assignment changed), show a hard banner instead
  // of the entry UI. Backend will refuse anyway; this saves them the typing.
  if (!canWorkOn(sample)) {
    const who = sample.assignedTo ? `assigned to ${sample.assignedTo}` : 'not yet assigned';
    wrap.appendChild(h('div', { class: 'card', style: { borderColor: 'var(--danger, #c0392b)' } },
      h('div', { class: 'card-body' },
        h('strong', null, 'You can\'t enter results for this sample.'),
        h('div', { class: 'muted text-sm', style: { marginTop: '6px' } }, `This sample is ${who}. Ask an admin to reassign it to you if you need to work on it.`)
      )
    ));
    return wrap;
  }
  wrap.appendChild(h('div', { class: 'card' },
    h('div', { class: 'card-body' },
      h('div', { class: 'row-between' },
        h('div', null,
          h('strong', null, 'Analysis data entry'),
          h('div', { class: 'muted text-sm' }, 'Open the spreadsheet-style sheet, enter measured values, then save.')
        ),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openResultSheet(sample) }, h('span',{class:'btn-label'},'Open sheet'))
      )
    )
  ));
  wrap.appendChild(h('div', { class: 'card' },
    h('div', { class: 'card-body' },
      h('div', null, h('strong', null, 'Or import an Excel sheet')),
      h('form', { class: 'row', style: { gap: '12px', flexWrap: 'wrap', alignItems: 'flex-end' }, id: 'excelImportForm', onsubmit: safe(async e => {
        e.preventDefault();
        const updated = await api(`/api/samples/${sample.id}/results/excel`, { method: 'POST', body: new FormData(e.target) });
        Object.assign(sample, updated); state.tab = 'results'; await load();
        notify({ type: 'success', title: 'Excel imported' });
      }) },
        h('div', { class: 'field grow' },
          h('label', { class: 'field-label', for: 'excelFile' }, 'Excel file'),
          h('input', { class: 'input', id: 'excelFile', name: 'file', type: 'file', accept: '.xlsx,.xls', required: true })
        ),
        h('button', { class: 'btn btn-primary', type: 'submit', 'data-busy-label': 'Importing…' }, h('span',{class:'btn-label'},'Import Excel'))
      )
    )
  ));
  return wrap;
}
function openResultSheet(sample) {
  try {
    _openResultSheet(sample);
  } catch (err) {
    console.error('openResultSheet failed:', err);
    notify({ type: 'error', title: 'Could not open result sheet', description: err.message });
  }
}
function _openResultSheet(sample) {
  const titleEl = $('#sheetTitle');
  const subtitleEl = $('#sheetSubtitle');
  const body = $('#sheetBody');
  const dialog = $('#resultSheetDialog');
  if (!body || !dialog) {
    throw new Error('Result sheet dialog is missing from the page.');
  }
  if (titleEl) titleEl.textContent = 'Analysis data entry — ' + sample.sampleCode;
  if (subtitleEl) subtitleEl.textContent = `${sample.clientName || 'No client'} · ${sample.collectionSite || 'No site'}`;
  body.innerHTML = '';

  // Panel picker — project → parameter mapping.
  const guessed = guessPanelName(sample);
  const panelNames = Object.keys(PROJECT_PANELS);
  // Analyst dropdown: only the two analysts assigned to this sample. The pair
  // doing the work are the only valid attributions for R1 / R2 / R3 readings,
  // so limit the list to them. No fallback — if the sample has no analysts
  // assigned, the dropdown stays empty and the save gate blocks until an
  // admin assigns the pair. A sample must be formally assigned before results
  // can be attributed.
  const analystOptions = assignedList(sample);

  // Header controls: panel + sampling date + analysis date + log book page
  const headerControls = h('div', { class: 'sheet-header-controls' },
    h('div', { class: 'field' },
      h('label', { class: 'field-label', for: 'sheetPanel' }, 'Parameter panel'),
      (() => {
        const sel = h('select', { class: 'select', id: 'sheetPanel' });
        sel.appendChild(h('option', { value: '' }, '— Custom / manual —'));
        panelNames.forEach(n => sel.appendChild(h('option', { value: n, selected: n === guessed ? true : null }, n)));
        sel.onchange = () => reloadPanel(sel.value);
        return sel;
      })()
    ),
    h('div', { class: 'field' },
      h('label', { class: 'field-label', for: 'sheetSampDate' }, 'Sampling date'),
      h('input', { class: 'input', id: 'sheetSampDate', type: 'date', value: ((sample.collectedAt || sample.receivedAt || sample.createdAt || '') + '').slice(0,10), readonly: true, 'aria-describedby': 'sheetSampDateHelp' }),
      h('div', { id: 'sheetSampDateHelp', class: 'muted text-xs', style: { marginTop: '4px' } }, 'From sample registration — not editable here')
    ),
    h('div', { class: 'field' },
      h('label', { class: 'field-label', for: 'sheetAnaDate' }, 'Analysis date'),
      h('input', { class: 'input', id: 'sheetAnaDate', type: 'date', value: new Date().toISOString().slice(0,10) })
    ),
    h('div', { class: 'field' },
      h('label', { class: 'field-label', for: 'sheetLogPage' }, 'Log book page (optional)'),
      h('input', { class: 'input', id: 'sheetLogPage', 'aria-describedby': 'sheetLogPageHelp' }),
      h('div', { id: 'sheetLogPageHelp', class: 'muted text-xs', style: { marginTop: '4px' } }, 'Page number in the paper bench log book where raw readings were recorded. Leave blank if you don\'t keep one.')
    )
  );
  body.appendChild(headerControls);

  // Legend explaining the replicate layout
  body.appendChild(h('div', { class: 'sheet-legend' },
    h('span', null, 'Enter 1–3 replicate readings per parameter. '),
    h('strong', null, 'Avg, StdDev, and OK/ALERT'),
    h('span', null, ' compute automatically. Set one analyst per replicate column (R1 / R2 / R3).')
  ));

  // Column-level analyst pickers — one per replicate column, applies to every parameter
  const columnAnalystRow = h('div', { class: 'rep-analyst-row' });
  ['R1','R2','R3'].forEach((label, i) => {
    const selId = 'sheet' + label + 'BY';
    const sel = h('select', { class: 'select', id: selId, 'aria-label': label + ' analyst' });
    sel.appendChild(h('option', { value: '' }, '— none —'));
    analystOptions.forEach(a => sel.appendChild(h('option', {
      value: a,
      selected: (i === 0 && a === state.user?.name) ? true : null
    }, a)));
    const badge = h('span', { class: 'analyst-initials', 'aria-live': 'polite' }, sel.value ? initials(sel.value) : '');
    sel.addEventListener('change', () => { badge.textContent = sel.value ? initials(sel.value) : ''; });
    columnAnalystRow.appendChild(h('div', { class: 'rep-analyst' },
      h('label', { class: 'field-label', for: selId }, label + ' done by'),
      h('div', { class: 'row', style: { gap: '8px', alignItems: 'center' } }, sel, badge)
    ));
  });
  body.appendChild(columnAnalystRow);

  const gridWrap = h('div', { class: 'result-grid replicate-grid' });
  const table = h('table', { role: 'grid', 'aria-label': 'Analysis results for ' + sample.sampleCode });
  table.appendChild(h('thead', null,
    h('tr', null,
      h('th', { scope: 'col' }, '#'),
      h('th', { scope: 'col' }, 'Parameter'),
      h('th', { scope: 'col' }, 'Unit'),
      h('th', { scope: 'col', title: 'Permissible limit (standard) that the average is checked against' }, 'Limit'),
      h('th', { scope: 'col', class: 'rep-group' }, 'R1'),
      h('th', { scope: 'col', class: 'rep-group' }, 'R2'),
      h('th', { scope: 'col', class: 'rep-group' }, 'R3'),
      h('th', { scope: 'col', class: 'derived' }, 'Avg'),
      h('th', { scope: 'col', class: 'derived' }, 'StdDev'),
      h('th', { scope: 'col', class: 'derived' }, 'Msg'),
      h('th', { scope: 'col', 'aria-label': 'Row actions' }, '')
    )
  ));
  const tbody = h('tbody');
  table.appendChild(tbody);
  gridWrap.appendChild(table);

  function renumber() {
    [...tbody.children].forEach((tr, i) => { const n = tr.querySelector('th[scope="row"]'); if (n) n.textContent = String(i + 1); });
  }
  function recomputeRow(tr) {
    const vals = ['r1','r2','r3'].map(k => tr.querySelector(`[data-field="${k}"]`).value.trim());
    const std = tr.querySelector('[data-field="std"]').value.trim();
    const { avg, stddev, msg } = computeRepStats(vals, std);
    tr.querySelector('[data-derived="avg"]').textContent = avg === '' ? '—' : avg;
    tr.querySelector('[data-derived="stddev"]').textContent = stddev === '' ? '—' : stddev;
    const msgEl = tr.querySelector('[data-derived="msg"]');
    // Cases: no readings → "—" · readings but no std → "set std" · readings + std → OK/ALERT
    let text = '—', cls = 'msg-none';
    if (msg === 'ALERT') { text = 'ALERT'; cls = 'msg-alert'; }
    else if (msg === 'OK') { text = 'OK'; cls = 'msg-ok'; }
    else if (avg !== '' && std === '') { text = 'set std'; cls = 'msg-hint'; }
    msgEl.textContent = text;
    msgEl.className = 'derived msg-cell ' + cls;
  }
  function addRow(row = {}, num) {
    const numInp = (field) => h('input', {
      class: 'input mono', type: 'text', inputmode: 'decimal',
      'data-field': field, 'aria-label': field,
      value: row[field] || ''
    });
    const tr = h('tr', { role: 'row' },
      h('th', { scope: 'row' }, String(num)),
      h('td', { class: 'param-cell' }, h('input', { class: 'input param-input', 'data-field': 'parameter', 'aria-label': 'Parameter', value: row.parameter || '' })),
      h('td', null, h('input', { class: 'input', 'data-field': 'unit', 'aria-label': 'Unit', value: row.unit || '' })),
      h('td', null, h('input', { class: 'input mono', 'data-field': 'std', 'aria-label': 'Standard limit', title: 'Regulatory limit for OK/ALERT check. Leave blank if not applicable.', value: row.std || '' })),
      h('td', null, numInp('r1')),
      h('td', null, numInp('r2')),
      h('td', null, numInp('r3')),
      h('td', { class: 'derived mono', 'data-derived': 'avg' }, '—'),
      h('td', { class: 'derived mono', 'data-derived': 'stddev' }, '—'),
      h('td', { class: 'derived msg-cell msg-none', 'data-derived': 'msg' }, '—'),
      h('td', { class: 'row-actions' },
        h('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': 'Remove row', title: 'Remove row', onclick: () => { tr.remove(); renumber(); } }, '✕')
      )
    );
    // Recompute on any input change
    tr.querySelectorAll('[data-field="r1"], [data-field="r2"], [data-field="r3"], [data-field="std"]')
      .forEach(inp => inp.addEventListener('input', () => recomputeRow(tr)));
    // Add keyboard navigation
    tr.querySelectorAll('input').forEach(inp => {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Enter') {
          e.preventDefault();
          navigateGrid(e.key, inp, tr);
        }
      });
    });
    tbody.appendChild(tr);
    recomputeRow(tr);
    return tr;
  }

  function navigateGrid(direction, currentInput, currentRow) {
    const inputs = [...currentRow.querySelectorAll('input')];
    const currentIndex = inputs.indexOf(currentInput);
    let nextInput;

    switch (direction) {
      case 'ArrowUp':
        if (currentRow.previousElementSibling) {
          nextInput = currentRow.previousElementSibling.querySelectorAll('input')[currentIndex];
        }
        break;
      case 'ArrowDown':
        if (currentRow.nextElementSibling) {
          nextInput = currentRow.nextElementSibling.querySelectorAll('input')[currentIndex];
        }
        break;
      case 'ArrowLeft':
        nextInput = inputs[currentIndex - 1] || inputs[inputs.length - 1];
        break;
      case 'ArrowRight':
        nextInput = inputs[currentIndex + 1] || inputs[0];
        break;
      case 'Enter':
        // Move to the next cell in the same row
        nextInput = inputs[currentIndex + 1] || inputs[0];
        break;
    }

    if (nextInput) {
      nextInput.focus();
      if (nextInput.type !== 'checkbox') {
        nextInput.select();
      }
    }
  }
  function reloadPanel(panelName) {
    tbody.innerHTML = '';
    // Clear any stale no-panel warning
    const existingWarn = body.querySelector('.sheet-no-panel-warn');
    if (existingWarn) existingWarn.remove();

    if (panelName && PROJECT_PANELS[panelName]) {
      PROJECT_PANELS[panelName].forEach((p, i) => addRow({ parameter: p.name, unit: p.unit, std: p.std }, i + 1));
      return;
    }

    // No standard panel matched — warn the analyst explicitly. Still pre-fill
    // with the guessed panel's parameters when there was a guess, so a wrong
    // guess is visible and recoverable instead of landing on a blank sheet.
    body.insertBefore(h('div', { class: 'sheet-no-panel-warn' },
      h('div', { class: 'form-error-banner' },
        'No standard panel found — you are entering free-form values that will not be checked against a standard.'
      )
    ), body.firstChild);

    const prefill = (guessed && PROJECT_PANELS[guessed]) ? PROJECT_PANELS[guessed] : null;
    if (prefill) {
      prefill.forEach((p, i) => addRow({ parameter: p.name, unit: p.unit, std: p.std }, i + 1));
    } else {
      // Fallback: use sample.requestedTests
      const tests = sample.requestedTests?.length ? sample.requestedTests : state.tests.slice(0, 5).map(t => t.name);
      tests.forEach((name, i) => {
        const t = state.tests.find(x => x.name === name) || {};
        addRow({ parameter: name, unit: t.unit || '', std: t.limit || '' }, i + 1);
      });
    }
  }
  // Initial population from guessed panel
  reloadPanel(guessed);

  // Reason field only when there are already saved results being amended
  const hasExistingResults = (sample.results?.length || 0) > 0;
  const reasonField = hasExistingResults ? h('div', { class: 'field' },
    h('label', { class: 'field-label', for: 'sheetReason' }, 'Reason for amendment (required — previous values exist)'),
    h('input', { class: 'input', id: 'sheetReason', placeholder: 'e.g. re-run after instrument recalibration', required: true })
  ) : null;

  body.appendChild(h('div', { class: 'row', style: { justifyContent: 'space-between', alignItems: 'center', marginTop: '8px' } },
    h('div', { class: 'muted text-sm' }, 'Live avg / stddev / OK-vs-standard follow the workbook formulas.'),
    h('button', { class: 'btn btn-sm', type: 'button', onclick: () => addRow({}, tbody.children.length + 1) }, h('span',{class:'btn-label'},'+ Add parameter'))
  ));
  body.appendChild(gridWrap);
  if (reasonField) body.appendChild(reasonField);
  body.appendChild(h('div', { class: 'row', style: { justifyContent: 'flex-end' } },
    h('button', { class: 'btn btn-primary', type: 'button', id: 'sheetSaveBtn', 'data-busy-label': 'Saving…', onclick: e => saveSheet(sample, e.currentTarget) }, h('span',{class:'btn-label'},'Save values'))
  ));

  dialog.showModal();

  // Arrow-key nav between cells: Up/Down/Left/Right + Enter
  const gridEl = gridWrap.querySelector('table');
  gridEl.addEventListener('keydown', e => {
    const cell = e.target.closest('input, select'); if (!cell) return;
    const row = cell.closest('tr'); if (!row) return;
    const cellsInRow = [...row.querySelectorAll('input, select')];
    const colIdx = cellsInRow.indexOf(cell);
    const allRows = [...gridEl.querySelectorAll('tbody tr')];
    const rowIdx = allRows.indexOf(row);
    let target = null;
    if (e.key === 'ArrowRight' || (e.key === 'Enter' && !e.shiftKey && colIdx < cellsInRow.length - 1)) {
      target = cellsInRow[colIdx + 1];
    } else if (e.key === 'ArrowLeft') {
      target = cellsInRow[colIdx - 1];
    } else if (e.key === 'ArrowDown' || (e.key === 'Enter' && colIdx === cellsInRow.length - 1)) {
      const nextRow = allRows[rowIdx + 1];
      if (nextRow) target = nextRow.querySelectorAll('input, select')[Math.min(colIdx, nextRow.querySelectorAll('input, select').length - 1)];
    } else if (e.key === 'ArrowUp') {
      const prevRow = allRows[rowIdx - 1];
      if (prevRow) target = prevRow.querySelectorAll('input, select')[Math.min(colIdx, prevRow.querySelectorAll('input, select').length - 1)];
    }
    if (target) { e.preventDefault(); target.focus(); if (target.select) target.select(); }
  });

  // Focus first replicate cell
  setTimeout(() => body.querySelector('[data-field="r1"]')?.focus(), 150);
}
async function saveSheet(sample, btn) {
  // Guard against double-click / double-tap firing two POSTs.
  if (btn && btn.dataset.busy === '1') return;
  if (btn) {
    btn.dataset.busy = '1';
    btn.disabled = true;
    const label = btn.querySelector('.btn-label');
    if (label) { btn._origLabel = label.textContent; label.textContent = 'Saving…'; }
  }
  // Column-level analysts (one per replicate column, applied to every parameter)
  const r1By = $('#sheetR1BY')?.value || '';
  const r2By = $('#sheetR2BY')?.value || '';
  const r3By = $('#sheetR3BY')?.value || '';
  const trs = $$('#sheetBody tbody tr');
  const rows = trs.map(tr => {
    const r = {};
    tr.querySelectorAll('[data-field]').forEach(inp => { r[inp.dataset.field] = inp.value.trim(); });
    const { avg, stddev, msg } = computeRepStats([r.r1, r.r2, r.r3], r.std);
    const analystInitials = [
      r.r1 && r1By ? `R1-${initials(r1By)}` : null,
      r.r2 && r2By ? `R2-${initials(r2By)}` : null,
      r.r3 && r3By ? `R3-${initials(r3By)}` : null,
    ].filter(Boolean).join(', ');
    return {
      parameter: r.parameter,
      value: avg === '' ? '' : String(avg),
      unit: r.unit,
      limit: r.std,
      method: analystInitials ? `Replicates: ${analystInitials}` : '',
      flag: msg === 'ALERT' ? 'Alert' : msg === 'OK' ? 'OK' : 'Review',
      replicates: [
        { value: r.r1, analyst: r1By },
        { value: r.r2, analyst: r2By },
        { value: r.r3, analyst: r3By }
      ].filter(x => x.value !== ''),
      avg: avg === '' ? null : Number(avg),
      stddev: stddev === '' ? null : Number(stddev),
      msg
    };
  }).filter(r => r.parameter && r.value !== '');
  // Guardrails: no rows to save, or nobody attributed for the R1 column
  // (which is the workbook's minimum — every parameter has at least R1).
  const releaseBtn = () => { if (btn) { btn.disabled = false; btn.dataset.busy = ''; const l = btn.querySelector('.btn-label'); if (l && btn._origLabel) l.textContent = btn._origLabel; } };
  if (rows.length === 0) {
    releaseBtn();
    return notify({ type: 'warn', title: 'Nothing to save', description: 'Enter at least one replicate value on any parameter.' });
  }
  // If any row has an R1 value but no R1 analyst picked, refuse — ISO 17025
  // needs every measurement attributed to a named analyst.
  const anyR1Value = rows.some(r => r.replicates.some(x => x.value !== ''));
  if (anyR1Value && !r1By) {
    releaseBtn();
    return notify({ type: 'warn', title: 'Analyst missing', description: 'Pick who did the R1 readings at the top of the sheet before saving.' });
  }
  const reason = $('#sheetReason')?.value || '';
  const meta = {
    panel: $('#sheetPanel')?.value || '',
    samplingDate: $('#sheetSampDate')?.value || '',
    analysisDate: $('#sheetAnaDate')?.value || '',
    logBookPage: $('#sheetLogPage')?.value || ''
  };
  try {
    const updated = await api(`/api/samples/${sample.id}/results/sheet`, {
      method: 'POST',
      body: JSON.stringify({ rows, reasonForChange: reason, meta })
    });
    Object.assign(sample, updated); state.tab = 'results';
    $('#resultSheetDialog').close();
    await load();
    const alerts = rows.filter(r => r.flag === 'Alert').length;
    notify({
      type: alerts ? 'warn' : 'success',
      title: alerts ? `${rows.length} saved · ${alerts} ALERT` : 'Values saved',
      description: `${rows.length} parameter${rows.length===1?'':'s'} recorded on ${sample.sampleCode}${alerts ? ` — ${alerts} exceeded standard(s).` : '.'}`
    });
  } catch (e) {
    notify({ type: 'error', title: 'Save failed', description: e.message });
  } finally {
    if (btn) { btn.disabled = false; btn.dataset.busy = ''; const l = btn.querySelector('.btn-label'); if (l && btn._origLabel) l.textContent = btn._origLabel; }
  }
}

function resultsTab(sample) {
  const results = sample.results || [];
  // Group by parameter to surface most recent as current + older as superseded
  const byParam = {};
  results.forEach(r => { (byParam[r.parameter] ||= []).push(r); });
  const wrap = h('div', { class: 'stack-lg' });
  if (results.length === 0) {
    wrap.appendChild(emptyState({ title: 'No results yet', message: canEnterResults() ? 'Open the "Enter results" tab to add measurements.' : 'The analyst has not entered results yet.' }));
    return wrap;
  }
  const tblWrap = h('div', { class: 'table-wrap' });
  const tbl = h('table', { class: 'data-table' },
    h('thead', null, h('tr', null,
      h('th', { scope: 'col' }, 'Parameter'),
      h('th', { scope: 'col' }, 'Value'),
      h('th', { scope: 'col' }, 'Limit'),
      h('th', { scope: 'col' }, 'Flag'),
      h('th', { scope: 'col' }, 'Analyst'),
      h('th', { scope: 'col' }, 'Entered at')
    ))
  );
  const tbody = h('tbody');
  Object.values(byParam).forEach(list => {
    // most recent first (matches server unshift)
    list.forEach((r, i) => {
      const superseded = i > 0;
      tbody.appendChild(h('tr', { 'data-superseded': superseded ? 'true' : null, style: superseded ? { opacity: '0.6' } : null },
        h('td', { 'data-label': 'Parameter' }, r.parameter + (superseded ? ' (superseded)' : '')),
        h('td', { 'data-label': 'Value', class: 'mono' }, `${r.value} ${r.unit || ''}`),
        h('td', { 'data-label': 'Limit' }, r.limit || '—'),
        h('td', { 'data-label': 'Flag' }, h('span', { class: 'chip ' + (r.flag === 'Alert' ? 'status-Flagged' : r.flag === 'Review' ? 'status-Needs-Review' : 'status-Approved') }, r.flag || 'OK')),
        h('td', { 'data-label': 'Analyst' }, r.analyst || '—'),
        h('td', { 'data-label': 'Entered at', class: 'mono text-sm' }, fmtDate(r.enteredAt))
      ));
    });
  });
  tbl.appendChild(tbody);
  tblWrap.appendChild(tbl);
  wrap.appendChild(tblWrap);

  if (canEnterResults()) {
    const form = h('div', { class: 'card' },
      h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, 'Enter another value')),
      h('div', { class: 'card-body' },
        h('div', { class: 'form-grid' },
          fieldWith('Parameter', (() => {
            const sel = h('select', { class: 'select', id: 'rParam', onchange: fillTestDefaults });
            state.tests.forEach(t => sel.appendChild(h('option', { value: t.id }, t.name)));
            return sel;
          })()),
          fieldWith('Value', h('input', { class: 'input', id: 'rValue', placeholder: '7.4' })),
          fieldWith('Unit', h('input', { class: 'input', id: 'rUnit' })),
          fieldWith('Limit', h('input', { class: 'input', id: 'rLimit' })),
          fieldWith('Method', h('input', { class: 'input', id: 'rMethod' })),
          fieldWith('Flag', (() => {
            const sel = h('select', { class: 'select', id: 'rFlag' });
            ['OK','Review','Alert'].forEach(o => sel.appendChild(h('option', { value: o }, o)));
            return sel;
          })()),
          h('div', { class: 'field field-wide' },
            h('label', { class: 'field-label', for: 'rReason' }, 'Reason (required when correcting a previous value)'),
            h('input', { class: 'input', id: 'rReason', placeholder: 'e.g. re-run with fresh calibration' })
          )
        ),
        h('div', { class: 'row', style: { justifyContent: 'flex-end' } },
          h('button', { class: 'btn btn-primary', type: 'button', onclick: () => addSingleResult(sample) }, h('span',{class:'btn-label'},'Add value'))
        )
      )
    );
    wrap.appendChild(form);
    // Populate defaults for first test
    setTimeout(fillTestDefaults, 0);
  }
  return wrap;
}
function fillTestDefaults() {
  const sel = $('#rParam'); if (!sel) return;
  const test = state.tests.find(t => t.id === sel.value); if (!test) return;
  if ($('#rUnit'))   $('#rUnit').value = test.unit || '';
  if ($('#rLimit'))  $('#rLimit').value = test.limit || '';
  if ($('#rMethod')) $('#rMethod').value = test.method || '';
}
async function addSingleResult(sample) {
  const paramSel = $('#rParam');
  try {
    const updated = await api(`/api/samples/${sample.id}/results`, { method: 'POST', body: JSON.stringify({
      parameter: paramSel.selectedOptions[0].textContent,
      value: $('#rValue').value,
      unit: $('#rUnit').value,
      limit: $('#rLimit').value,
      method: $('#rMethod').value,
      flag: $('#rFlag').value,
      reasonForChange: $('#rReason').value
    }) });
    Object.assign(sample, updated); await load();
    notify({ type: 'success', title: 'Value recorded' });
  } catch (e) { notify({ type: 'error', title: 'Save failed', description: e.message }); }
}

async function deleteSampleFile(sample, file) {
  const ok = await confirmDialog({ title: 'Delete file', message: `Delete "${file.originalName || file.category}" from ${sample.sampleCode}? This cannot be undone.`, okLabel: 'Delete' });
  if (!ok) return;
  try {
    await api(`/api/samples/${sample.id}/files/${file.id}`, { method: 'DELETE' });
    await load();
    notify({ type: 'success', title: 'File removed', description: file.originalName || file.category });
  } catch (e) { notify({ type: 'error', title: 'Delete failed', description: e.message }); }
}
  function filesTab(sample) {
  const files = sample.files || [];
  const wrap = h('div', { class: 'stack-lg' });
  const tblWrap = h('div', { class: 'table-wrap' });
  const tbl = h('table', { class: 'data-table' },
    h('thead', null, h('tr', null,
      h('th', { scope: 'col' }, 'File'),
      h('th', { scope: 'col' }, 'Category'),
      h('th', { scope: 'col' }, 'Uploaded by'),
      h('th', { scope: 'col' }, 'Open'),
      can('admin') ? h('th', { scope: 'col' }, 'Remove') : null
    ))
  );
  const tbody = h('tbody');
  if (files.length === 0) {
    tbody.appendChild(h('tr', null, h('td', { colspan: can('admin') ? '5' : '4', 'data-label': '' }, emptyState({ title: 'No files yet', message: 'Upload written records, instrument data, or worksheets.' }))));
  } else {
    files.forEach(f => tbody.appendChild(h('tr', null,
      h('td', { 'data-label': 'File' }, f.originalName || '—'),
      h('td', { 'data-label': 'Category' }, f.category || '—'),
      h('td', { 'data-label': 'Uploaded by' },
        h('div', null, f.uploadedBy || '—'),
        h('small', { class: 'muted' }, fmtDate(f.uploadedAt))
      ),
      h('td', { 'data-label': 'Open' }, f.url ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); openFile(f.url, f.originalName, f.mimeType); } }, 'View') : h('span', { class: 'muted' }, '—')),
      can('admin') ? h('td', { 'data-label': 'Remove' }, h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onclick: () => deleteSampleFile(sample, f) }, h('span',{class:'btn-label'},'Delete'))) : null
    )));
  }
  tbl.appendChild(tbody);
  tblWrap.appendChild(tbl);
  wrap.appendChild(tblWrap);

  // Upload form
  const form = h('form', { class: 'card', onsubmit: safe(async e => {
    e.preventDefault();
    const updated = await api(`/api/samples/${sample.id}/files`, { method: 'POST', body: new FormData(e.target) });
    Object.assign(sample, updated); await load();
    notify({ type: 'success', title: 'File uploaded' });
    e.target.reset();
  }) },
    h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, 'Upload file to this sample')),
    h('div', { class: 'card-body' },
      h('div', { class: 'form-grid' },
        fieldWith('Category', (() => {
          const sel = h('select', { class: 'select', name: 'category' });
          ['Sample Photo','Written Record Upload','Instrument Raw Data','Worksheet','Final Report','Storage Movement Record'].forEach(o => sel.appendChild(h('option', null, o)));
          return sel;
        })()),
        fieldWith('Files', h('input', { class: 'input', name: 'files', type: 'file', multiple: true, required: true }))
      ),
      h('div', { class: 'row', style: { justifyContent: 'flex-end' } },
        h('button', { class: 'btn btn-primary', type: 'submit', 'data-busy-label': 'Uploading…' }, h('span',{class:'btn-label'},'Upload'))
      )
    )
  );
  wrap.appendChild(form);
  return wrap;
}

function retentionTab(sample) {
  const wrap = h('div', { class: 'card' },
    h('div', { class: 'card-body' },
      sample.disposal ? h('div', { class: 'form-error-banner' }, `Disposed ${fmtDate(sample.disposal.disposedAt)} by ${sample.disposal.disposedBy}. ${sample.disposal.reason || ''}`) : null,
      h('div', { class: 'form-grid' },
        fieldWith('Lifecycle action', (() => {
          const sel = h('select', { class: 'select', id: 'lifecycleAction' });
          ['Active','Retained','Disposed'].forEach(o => sel.appendChild(h('option', { value: o, selected: sample.retentionStatus === o ? true : null }, o)));
          return sel;
        })()),
        h('div', { class: 'field field-wide' },
          h('label', { class: 'field-label', for: 'lifecycleReason' }, 'Reason (required for disposal)'),
          h('textarea', { class: 'textarea', id: 'lifecycleReason', placeholder: 'e.g. approved and 30-day retention complete' })
        )
      ),
      h('div', { class: 'row', style: { justifyContent: 'flex-end' } },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => saveLifecycle(sample) }, h('span',{class:'btn-label'},'Save lifecycle'))
      )
    )
  );
  return wrap;
}
async function saveLifecycle(sample) {
  const action = $('#lifecycleAction').value;
  const reason = $('#lifecycleReason').value;
  if (action === 'Disposed') {
    if (!reason.trim()) return notify({ type: 'warn', title: 'Reason required', description: 'Please state why the sample is being disposed.' });
    const ok = await confirmDialog({ title: 'Confirm disposal', message: `Dispose ${sample.sampleCode}? This action is permanent and recorded in the activity log.`, danger: true, okLabel: 'Dispose sample' });
    if (!ok) return;
  }
  try {
    const updated = await api(`/api/samples/${sample.id}/lifecycle`, { method: 'POST', body: JSON.stringify({ action, reason }) });
    Object.assign(sample, updated); await load();
    notify({ type: 'success', title: 'Lifecycle updated' });
  } catch (e) { notify({ type: 'error', title: 'Update failed', description: e.message }); }
}

function auditTimelineEl(sample) {
  const events = sample.chainOfCustody || [];
  if (events.length === 0) return emptyState({ title: 'No activity yet', message: 'Custody events will appear here as the sample moves through the lab.' });
  const timeline = h('div', { class: 'timeline', role: 'feed' });
  events.forEach(evt => {
    const from = evt.fromLocationId ? state.storageLocations.find(s => s.id === evt.fromLocationId)?.name || 'unstored' : '';
    const to   = evt.toLocationId ? state.storageLocations.find(s => s.id === evt.toLocationId)?.name || 'unstored' : (evt.locationId ? state.storageLocations.find(s => s.id === evt.locationId)?.name : '');
    const place = from ? `${from} → ${to || 'unstored'}` : to;
    timeline.appendChild(h('article', { class: 'timeline-event', 'data-type': evt.action?.toLowerCase().includes('approve') ? 'approve' : evt.action?.toLowerCase().includes('dispos') ? 'dispose' : evt.action?.toLowerCase().includes('reject') ? 'reject' : evt.action?.toLowerCase().includes('flag') ? 'flag' : 'default' },
      h('div', { class: 'event-title' }, `${evt.action || 'Update'} — ${evt.by || 'system'}`),
      h('div', { class: 'event-meta' },
        h('time', { datetime: evt.at }, fmtDate(evt.at)),
        place ? h('span', null, place) : null
      ),
      evt.note ? h('div', { class: 'event-reason' }, evt.note) : null
    ));
  });
  return timeline;
}

/* ---------------------------------------------------------------------- */
/* Approvals queue                                                        */
/* ---------------------------------------------------------------------- */
function renderApprovals() {
  const root = $('#approvalsView');
  root.innerHTML = '';
  const waiting = state.samples.filter(s => ['Needs Review', 'Results Entered'].includes(s.status) && !(s.reviewedAt));
  if (waiting.length === 0) {
    root.appendChild(emptyState({ title: 'Queue empty', message: 'Nothing waiting for your review right now.' }));
    return;
  }
  waiting.forEach(sample => {
    // analyst != approver enforcement (frontend gate; backend gate to follow)
    const enteredResults = sample.results || [];
    const iEntered = enteredResults.some(r => r.analyst === state.user?.name);
    const card = h('div', { class: 'approval-card' + (iEntered ? ' locked' : '') });
    card.appendChild(h('div', { class: 'row-between' },
      h('div', null,
        h('div', { class: 'code mono', style: { fontWeight: '700' } }, sample.sampleCode),
        h('div', { class: 'muted text-sm' }, `${sample.clientName || '—'} · ${sample.collectionSite || '—'}`)
      ),
      h('span', { class: 'chip ' + statusClass(sample.status) }, sample.status)
    ));
    card.appendChild(h('div', { class: 'muted text-sm' },
      `${enteredResults.length} result${enteredResults.length === 1 ? '' : 's'} · submitted ${fmtDate(sample.updatedAt)}`
    ));
    if (iEntered) {
      card.appendChild(h('div', { class: 'locked-notice' }, 'You entered result(s) on this sample — another admin must review.'));
    }
    card.appendChild(h('div', { class: 'approval-actions' },
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => openSampleDetail(sample.id) }, h('span',{class:'btn-label'},'Review details')),
      iEntered ? null : h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => beginApproval(sample) }, h('span',{class:'btn-label'},'✓ Approve')),
      iEntered ? null : h('button', { class: 'btn btn-danger btn-sm', type: 'button', onclick: () => rejectSample(sample) }, h('span',{class:'btn-label'},'✕ Reject'))
    ));
    root.appendChild(card);
  });
}
function beginApproval(sample) {
  state.pendingApproval = sample;
  $('#approvalTitle').textContent = 'Approve results — ' + sample.sampleCode;
  $('#approvalPassword').value = '';
  $('#approvalReason').value = '';
  $('#approvalDialog').showModal();
}
$('#approvalForm').addEventListener('submit', safe(async e => {
  e.preventDefault();
  const sample = state.pendingApproval; if (!sample) return;
  const signaturePassword = ($('#approvalPassword').value || '').trim();
  if (!signaturePassword) {
    const banner = $('#approvalForm [data-form-error]');
    banner.textContent = 'Re-enter your password to sign the approval.';
    banner.classList.remove('hidden');
    return;
  }
  try {
    const updated = await api(`/api/samples/${sample.id}/approve`, { method: 'POST', body: JSON.stringify({
      reason: $('#approvalReason').value,
      signaturePassword  // verified server-side against the admin's password hash
    }) });
    Object.assign(sample, updated); $('#approvalDialog').close();
    state.pendingApproval = null;
    await load();
    notify({ type: 'success', title: 'Approved', description: `${sample.sampleCode} approved and recorded.` });
  } catch (err) {
    const banner = $('#approvalForm [data-form-error]');
    banner.textContent = err.message || 'Approval failed';
    banner.classList.remove('hidden');
    throw err;
  }
}));
// From the approval dialog: send the results back to the analysts with a reason (no password needed).
$('#approvalRejectBtn').addEventListener('click', () => {
  const sample = state.pendingApproval; if (!sample) return;
  $('#approvalDialog').close();
  state.pendingApproval = null;
  rejectSample(sample);
});
function rejectSample(sample) {
  state.pendingReject = sample;
  $('#rejectTitle').textContent = 'Send ' + sample.sampleCode + ' back to analyst';
  $('#rejectContext').textContent = 'The analyst assigned to ' + sample.sampleCode + ' will see this reason in the activity log and in the sample notes.';
  $('#rejectReason').value = '';
  $('#rejectForm [data-form-error]').classList.add('hidden');
  $('#rejectDialog').showModal();
}
$('#rejectForm').addEventListener('submit', safe(async e => {
  e.preventDefault();
  const sample = state.pendingReject; if (!sample) return;
  const reason = $('#rejectReason').value.trim();
  if (!reason) {
    const banner = $('#rejectForm [data-form-error]');
    banner.textContent = 'Reason is required.';
    banner.classList.remove('hidden');
    return;
  }
  try {
    await api(`/api/samples/${sample.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'In Analysis', notes: (sample.notes || '') + `\n[Rejected ${new Date().toISOString().slice(0,10)}] ${reason}` }) });
    $('#rejectDialog').close();
    state.pendingReject = null;
    await load();
    notify({ type: 'success', title: 'Sample returned', description: `${sample.sampleCode} sent back to analyst.` });
  } catch (err) {
    const banner = $('#rejectForm [data-form-error]');
    banner.textContent = err.message || 'Could not send back';
    banner.classList.remove('hidden');
    throw err;
  }
}));

/* ---------------------------------------------------------------------- */
/* Scan                                                                   */
/* ---------------------------------------------------------------------- */
function renderScan() {
  const root = $('#scanView');
  root.innerHTML = '';
  root.appendChild(h('div', { class: 'section-grid', 'data-cols': '2' },
    h('div', { class: 'card' },
      h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, 'Camera scanner'), h('span', { class: 'chip' }, 'QR')),
      h('div', { class: 'card-body' },
        h('video', { id: 'scannerVideo', 'aria-label': 'Live camera view for QR scanning', muted: true, playsinline: true, style: { width: '100%', borderRadius: '10px', background: '#000', aspectRatio: '4/3' } }),
        h('div', { class: 'row' },
          h('button', { class: 'btn btn-primary', type: 'button', id: 'startScanner' }, h('span',{class:'btn-label'},'Start scanner')),
          h('button', { class: 'btn', type: 'button', id: 'stopScanner' }, h('span',{class:'btn-label'},'Stop scanner'))
        ),
        h('p', { class: 'muted text-sm' }, 'Use the camera to open a sample. Manual entry is available on the right.')
      )
    ),
    h('div', { class: 'card' },
      h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, 'Open by code or image')),
      h('div', { class: 'card-body' },
        h('div', { class: 'field' },
          h('label', { class: 'field-label', for: 'manualCode' }, 'Sample code or scanned payload'),
          h('input', { class: 'input', id: 'manualCode', placeholder: 'PL-2026-000001' })
        ),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openByCode($('#manualCode').value) }, h('span',{class:'btn-label'},'Open sample')),
        h('div', { class: 'muted text-xs', style: { margin: '12px 0 6px' } }, 'Or upload a photo of a QR label — works when the camera scanner is unavailable (desktop browsers without BarcodeDetector).'),
        h('input', { class: 'input', type: 'file', id: 'qrImageInput', accept: 'image/*' }),
        h('div', { class: 'muted text-sm', id: 'qrImageStatus', style: { marginTop: '6px' } })
      )
    )
  ));
  $('#startScanner').onclick = startScanner;
  $('#stopScanner').onclick = stopScanner;
  $('#qrImageInput').onchange = async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    const status = $('#qrImageStatus');
    status.textContent = 'Decoding…';
    try {
      if (!('BarcodeDetector' in window)) {
        throw new Error('This browser can\'t decode QR images. Open on a mobile Chrome, or type the code manually above.');
      }
      const detector = new BarcodeDetector({ formats: ['qr_code'] });
      const bmp = await createImageBitmap(file);
      const codes = await detector.detect(bmp);
      if (!codes.length) throw new Error('No QR code found in the image. Try a clearer or larger photo of the label.');
      status.textContent = `Found: ${codes[0].rawValue}`;
      $('#manualCode').value = codes[0].rawValue;
      openByCode(codes[0].rawValue);
    } catch (err) {
      status.textContent = err.message;
    }
  };
}
async function startScanner() {
  if (!('BarcodeDetector' in window)) {
    notify({ type: 'warn', title: 'Camera scanning not supported', description: 'Use Chrome on Android, or type the code manually.' });
    return;
  }
  try {
    const video = $('#scannerVideo');
    state.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    video.srcObject = state.stream;
    await video.play();
    const detector = new BarcodeDetector({ formats: ['qr_code'] });
    const tick = async () => {
      if (!state.stream) return;
      try {
        const codes = await detector.detect(video);
        if (codes.length) {
          $('#manualCode').value = codes[0].rawValue;
          stopScanner();
          flash();
          openByCode(codes[0].rawValue);
          return;
        }
      } catch {}
      requestAnimationFrame(tick);
    };
    tick();
  } catch (e) {
    notify({ type: 'error', title: 'Camera error', description: e.message });
  }
}
function stopScanner() {
  if (state.stream) state.stream.getTracks().forEach(t => t.stop());
  state.stream = null;
}
function flash(cls) {
  const el = h('div', { class: cls || 'scan-flash' });
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 400);
}
function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.value = 0.15;
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(); osc.stop(ctx.currentTime + 0.08);
    setTimeout(() => ctx.close(), 200);
  } catch {}
  try { if (navigator.vibrate) navigator.vibrate(50); } catch {}
}

/* Full-screen scanner overlay ---------------------------------------- */
async function openFullScreenScanner() {
  if (state.fullScannerOpen) return;
  state.fullScannerOpen = true;

  const overlay = h('div', { class: 'scanner-full', role: 'dialog', 'aria-label': 'Scan QR code' });
  const closeBtn = h('button', {
    class: 'btn-icon', type: 'button', 'aria-label': 'Close scanner',
    html: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>'
  });
  const torchBtn = h('button', {
    class: 'btn-icon', type: 'button', 'aria-label': 'Toggle torch', 'data-torch-off': true,
    html: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2h6l-1 4h-4L9 2z"/><path d="M8 6h8v14a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2V6z"/></svg>'
  });
  const header = h('div', { class: 'scanner-header' },
    closeBtn,
    h('div', { class: 'title' }, 'Scan a sample'),
    torchBtn
  );
  const video = h('video', { muted: true, playsinline: true, autoplay: true });
  const viewport = h('div', { class: 'viewport-wrap' },
    video,
    h('div', { class: 'reticle-frame' }, h('i'), h('i'), h('div', { class: 'scan-line' }))
  );
  const hint = h('div', { class: 'hint' }, 'Point the camera at the QR label on the bottle');
  const manualInput = h('input', { class: 'input', placeholder: 'Or type PL-2026-000001', 'aria-label': 'Sample code' });
  const manualBtn = h('button', { class: 'btn btn-primary', type: 'button' }, h('span',{class:'btn-label'},'Open'));
  const footer = h('div', { class: 'footer' },
    hint,
    h('div', { class: 'manual-row' }, manualInput, manualBtn)
  );
  overlay.appendChild(header);
  overlay.appendChild(viewport);
  overlay.appendChild(footer);
  document.body.appendChild(overlay);

  function close() {
    if (state.scannerStream) state.scannerStream.getTracks().forEach(t => t.stop());
    state.scannerStream = null;
    state.fullScannerOpen = false;
    overlay.remove();
  }
  closeBtn.onclick = close;
  document.addEventListener('keydown', function esc(e) {
    if (e.key === 'Escape' && state.fullScannerOpen) { close(); document.removeEventListener('keydown', esc); }
  });
  manualBtn.onclick = async () => {
    const c = manualInput.value.trim();
    if (!c) return;
    close();
    await openByCode(c);
  };
  manualInput.addEventListener('keydown', e => { if (e.key === 'Enter') manualBtn.click(); });

  try {
    state.scannerStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    video.srcObject = state.scannerStream;
    await video.play();
    // torch support
    const track = state.scannerStream.getVideoTracks()[0];
    const caps = track.getCapabilities?.() || {};
    if (caps.torch) {
      torchBtn.style.display = 'grid';
      torchBtn.onclick = async () => {
        const on = torchBtn.dataset.torchOff === 'true';
        try { await track.applyConstraints({ advanced: [{ torch: on }] }); torchBtn.dataset.torchOff = String(!on); }
        catch {}
      };
    } else {
      torchBtn.style.display = 'none';
    }
    if ('BarcodeDetector' in window) {
      const detector = new BarcodeDetector({ formats: ['qr_code'] });
      const tick = async () => {
        if (!state.fullScannerOpen) return;
        try {
          const codes = await detector.detect(video);
          if (codes.length) {
            beep();
            flash('scan-success-flash');
            const code = codes[0].rawValue;
            close();
            await openByCode(code);
            return;
          }
        } catch {}
        requestAnimationFrame(tick);
      };
      tick();
    } else {
      hint.textContent = 'Your browser cannot auto-scan. Type the code below.';
    }
  } catch (e) {
    hint.textContent = 'Camera unavailable — type the code below.';
    notify({ type: 'warn', title: 'Camera blocked', description: e.message || 'Grant camera permission and reopen.' });
  }
}

/* Me sheet (bottom sheet) ------------------------------------------- */
function openMeSheet() {
  if (state.meSheetOpen) return;
  state.meSheetOpen = true;
  const backdrop = h('div', { class: 'sheet-backdrop', onclick: closeMeSheet });
  const sheet = h('div', { class: 'me-sheet', role: 'dialog', 'aria-label': 'Account menu' });
  const iconTheme = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>';
  const iconSync = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 4v6h-6M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>';
  const iconOut = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>';
  const iconBackup = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
  const iconUsers = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>';
  const iconAudit = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>';

  const themeLabel = document.documentElement.getAttribute('data-theme');
  const currentThemeText = themeLabel === 'dark' ? 'Theme: Dark' : themeLabel === 'light' ? 'Theme: Light' : 'Theme: System';

  const user = state.user;
  sheet.appendChild(h('div', { class: 'me-user' },
    h('div', { class: 'avatar' }, initials(user?.name)),
    h('div', { class: 'grow' },
      h('div', { class: 'username' }, user?.name || '—'),
      h('div', { class: 'userrole' }, roleLabel(user?.role) + ' · ' + (user?.email || ''))
    )
  ));

  const actions = h('div', { class: 'me-actions' });

  // Theme toggle
  actions.appendChild(h('button', { type: 'button', html: iconTheme + '<span>' + currentThemeText + '</span>', onclick: () => { cycleTheme(); closeMeSheet(); } }));

  // Sync
  actions.appendChild(h('button', { type: 'button', html: iconSync + '<span>Sync now</span>', onclick: async () => { closeMeSheet(); await safeSync(); } }));

  if (can('admin')) {
    actions.appendChild(h('div', { class: 'divider' }));
    actions.appendChild(h('button', { type: 'button', html: iconUsers + '<span>Manage users</span>', onclick: () => { closeMeSheet(); switchView('users'); } }));
    actions.appendChild(h('button', { type: 'button', html: iconAudit + '<span>Activity log</span>', onclick: () => { closeMeSheet(); switchView('audit'); } }));
    actions.appendChild(h('button', { type: 'button', html: iconBackup + '<span>Data backup</span>', onclick: () => { closeMeSheet(); switchView('backup'); } }));
  }

  actions.appendChild(h('div', { class: 'divider' }));
  actions.appendChild(h('button', { type: 'button', class: 'danger', html: iconOut + '<span>Sign out</span>', onclick: () => { closeMeSheet(); $('#logoutBtn').click(); } }));

  sheet.appendChild(actions);
  document.body.appendChild(backdrop);
  document.body.appendChild(sheet);
  document.addEventListener('keydown', function esc(e) {
    if (e.key === 'Escape' && state.meSheetOpen) { closeMeSheet(); document.removeEventListener('keydown', esc); }
  });
}
function closeMeSheet() {
  document.querySelectorAll('.me-sheet, .sheet-backdrop').forEach(el => el.remove());
  state.meSheetOpen = false;
}
function cycleTheme() {
  const root = document.documentElement;
  const current = root.getAttribute('data-theme');
  const next = current === 'light' ? 'dark' : (current === 'dark' ? null : 'light');
  if (next) { root.setAttribute('data-theme', next); localStorage.setItem('plasma-lab-theme', next); }
  else { root.removeAttribute('data-theme'); localStorage.removeItem('plasma-lab-theme'); }
}
const safeSync = safe(async () => { await load(); notify({ type: 'success', title: 'Synced' }); });
async function openByCode(raw) {
  const code = extractSampleCode(raw);
  if (!code) return notify({ type: 'warn', title: 'No sample code found' });
  try {
    const sample = await api(`/api/search-sample/${encodeURIComponent(code)}`);
    // Route through the smart action panel so the scan opens the step
    // the sample is actually on, instead of a wall of tabs.
    showScanQuickAction(sample);
  } catch (e) {
    notify({ type: 'error', title: 'Sample not found', description: e.message });
  }
}
// After a scan, look at the sample's current lifecycle step and offer the
// one obvious next action for it — mirroring the lab's real cycle:
// Bottle Ready → collect · Sample Collected → store/hand off ·
// Stored/Assigned → start analysis · In Analysis → enter replicates ·
// Needs Review → approve · Approved → dispose.
function showScanQuickAction(sample) {
  const dlg = ensureScanQuickDialog();
  const body = dlg.querySelector('[data-body]');
  body.innerHTML = '';
  // Header: sample identity so the person confirms they scanned the right one
  body.appendChild(h('div', { class: 'scan-quick-head' },
    h('div', { class: 'scan-quick-code mono' }, sample.sampleCode),
    h('div', { class: 'scan-quick-sub' }, `${sample.clientName || '—'} · ${sample.collectionSite || '—'}`),
    h('div', null, h('span', { class: 'chip ' + statusClass(sample.status) }, sample.status))
  ));
  // Actions for this step (returns array of {label, primary?, onclick})
  const actions = quickActionsFor(sample);
  const list = h('div', { class: 'scan-quick-actions' });
  actions.forEach(a => {
    list.appendChild(h('button', {
      class: 'btn ' + (a.primary ? 'btn-primary' : ''),
      type: 'button',
      onclick: async () => {
        // Each action is responsible for its own dialog lifecycle:
        // - actions that navigate to a full page call openSampleDetail (which
        //   is fine, then we close);
        // - actions that swap in a sub-form inside the same dialog (Mark
        //   collected, Log storage) return { keepOpen: true } to prevent
        //   the close.
        const result = await a.onclick();
        if (!result || !result.keepOpen) dlg.close();
      }
    }, h('span', { class: 'btn-label' }, a.label)));
  });
  if (actions.length === 0) {
    list.appendChild(h('div', { class: 'muted text-sm' }, `Status "${sample.status}" — no quick action available. Open full detail below.`));
  }
  body.appendChild(list);
  // Always let the person fall through to the full sample view
  body.appendChild(h('div', { class: 'row', style: { justifyContent: 'space-between', marginTop: '16px' } },
    h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => dlg.close() }, h('span',{class:'btn-label'},'Cancel')),
    h('button', { class: 'btn', type: 'button', onclick: () => { dlg.close(); openSampleDetail(sample.id); } }, h('span',{class:'btn-label'},'Open full detail →'))
  ));
  dlg.showModal();
}
function ensureScanQuickDialog() {
  let dlg = document.getElementById('scanQuickDialog');
  if (dlg) return dlg;
  dlg = h('dialog', { id: 'scanQuickDialog', class: 'dialog', 'aria-labelledby': 'scanQuickTitle' },
    h('div', { class: 'dialog-inner' },
      h('div', { class: 'dialog-header' },
        h('h2', { class: 'dialog-title', id: 'scanQuickTitle' }, 'Sample scanned — next step'),
        h('button', { class: 'btn btn-ghost btn-icon', type: 'button', 'aria-label': 'Close', onclick: () => dlg.close() },
          h('span', null, '✕'))
      ),
      h('div', { class: 'dialog-body', 'data-body': true })
    )
  );
  document.body.appendChild(dlg);
  return dlg;
}
function quickActionsFor(sample) {
  const isAdmin = can('admin');
  const mine = state.user?.name;
  const isMine = sample.assignedTo === mine;
  const actions = [];
  switch (sample.status) {
    case 'Bottle Ready':
      // In the field — collector marks the sample collected with photo + GPS.
      actions.push({
        label: '✓ Mark collected + take photo', primary: true,
        onclick: () => { scanQuickMarkCollected(sample); return { keepOpen: true }; }
      });
      break;
    case 'Sample Collected':
      // Arrived at lab. Collector's job ends here — log the bottle into
      // storage. Admin will assign analysts as a separate step.
      actions.push({
        label: '❄ Log into storage', primary: true,
        onclick: () => { scanQuickPickStorage(sample); return { keepOpen: true }; }
      });
      break;
    case 'Stored':
      if (isAdmin && !sample.assignedTo) actions.push({
        label: '→ Assign to analyst', primary: true,
        onclick: () => openSampleDetail(sample.id)
      });
      if (isMine || isAdmin) actions.push({
        label: '▶ Start analysis (open sheet)', primary: !isAdmin,
        onclick: () => { openSampleDetail(sample.id); state.tab = 'sheet'; setTimeout(() => openResultSheet(sample), 150); }
      });
      actions.push({
        label: '↔ Move to different storage',
        onclick: () => { openSampleDetail(sample.id); }
      });
      break;
    case 'Assigned':
    case 'In Analysis':
    case 'Results Entered':
      if (isMine || isAdmin) actions.push({
        label: '📋 Enter my replicates', primary: true,
        onclick: () => { openSampleDetail(sample.id); state.tab = 'sheet'; setTimeout(() => openResultSheet(sample), 150); }
      });
      actions.push({
        label: '↔ Move to different storage',
        onclick: () => { openSampleDetail(sample.id); }
      });
      break;
    case 'Needs Review':
      if (isAdmin) {
        actions.push({ label: '✓ Approve results', primary: true, onclick: () => { openSampleDetail(sample.id); setTimeout(() => beginApproval(sample), 150); } });
        actions.push({ label: '↩ Send back to analyst', onclick: () => rejectSample(sample) });
      }
      break;
    case 'Approved':
      if (isAdmin) actions.push({
        label: '🗑 Mark disposed', primary: true,
        onclick: () => scanQuickDispose(sample)
      });
      break;
    case 'Flagged':
      actions.push({ label: '📋 Re-analyze (open sheet)', primary: true, onclick: () => { openSampleDetail(sample.id); state.tab = 'sheet'; setTimeout(() => openResultSheet(sample), 150); } });
      break;
    case 'Disposed':
      // Terminal — no action, just view
      break;
  }
  return actions;
}
async function scanQuickMarkCollected(sample) {
  // Collector at field: capture GPS first (proves they're on-site), then
  // ask them to confirm/type the site name, then take the bottle photo.
  // GPS is stored on the sample as ground truth against the typed site.
  const dlg = ensureScanQuickDialog();
  const body = dlg.querySelector('[data-body]');
  body.innerHTML = '';
  body.appendChild(h('div', { class: 'scan-quick-head' },
    h('div', { class: 'scan-quick-code mono' }, sample.sampleCode),
    h('div', { class: 'scan-quick-sub' }, 'Confirm site + take bottle photo')
  ));
  // Site name — pre-fill from what admin typed (may be blank / placeholder)
  const siteInput = h('input', { class: 'input', id: 'collectSite', value: sample.collectionSite || '', list: 'siteList', autocomplete: 'off' });
  // Reuse the site datalist populated by renderSampleDialogOptions if it's there
  body.appendChild(h('div', { class: 'field' },
    h('label', { class: 'field-label', for: 'collectSite' }, 'Sampling site (optional)'),
    siteInput,
    h('div', { class: 'muted text-xs', style: { marginTop: '4px' } }, 'GPS from your phone will be recorded — verifies you were physically at this site.')
  ));
  // GPS status live-updating
  const gpsStatus = h('div', { class: 'muted text-sm', style: { padding: '10px', background: 'var(--surface-2)', borderRadius: 'var(--r-sm)', marginBottom: '12px' } }, 'Fetching GPS…');
  body.appendChild(gpsStatus);
  let lat = '', lng = '', accuracy = '';
  getBestPosition({ onUpdate: m => { gpsStatus.textContent = `Getting an accurate GPS fix… ±${m} m`; } }).then(pos => {
    if (!pos) { gpsStatus.textContent = 'GPS unavailable: allow location access. The sample will still record without coordinates.'; return; }
    ({ lat, lng, accuracy } = pos);
    gpsStatus.textContent = `GPS captured: ${lat}, ${lng}  (±${accuracy} m)${accuracy > 100 ? ' · approximate, use a phone outdoors for a precise fix' : ''}`;
  });
  // Photo picker — hidden, triggered by button
  const photoInput = h('input', { type: 'file', accept: 'image/*', capture: 'environment', style: { display: 'none' }, id: 'collectPhoto' });
  body.appendChild(photoInput);
  // Confirm-and-save button
  body.appendChild(h('div', { class: 'row', style: { justifyContent: 'space-between', gap: '8px' } },
    h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => dlg.close() }, h('span',{class:'btn-label'},'Cancel')),
    h('button', {
      class: 'btn btn-primary', type: 'button', id: 'collectConfirmBtn',
      onclick: () => photoInput.click()
    }, h('span',{class:'btn-label'},'Take bottle photo'))
  ));
  // When photo is taken, upload photo + patch sample with site + GPS + status
  photoInput.onchange = async () => {
    const file = photoInput.files?.[0];
    if (!file) return;
    const site = (siteInput.value || '').trim();
    const btn = document.getElementById('collectConfirmBtn');
    if (btn) { btn.disabled = true; btn.querySelector('.btn-label').textContent = 'Saving…'; }
    const takenAt = new Date().toISOString();
    try {
      // 1. Compress + upload photo (with GPS + timestamp as file metadata)
      const compressed = await compressImage(file);
      const fd = new FormData();
      fd.append('category', 'Sample Photo');
      fd.append('files', compressed);
      if (lat) fd.append('lat', lat);
      if (lng) fd.append('lng', lng);
      fd.append('takenAt', takenAt);
      await api(`/api/samples/${sample.id}/files`, { method: 'POST', body: fd });
      // 2. POST /collect — dedicated collector endpoint. Sets site,
      //    GPS ground truth, collectedAt, and advances status. Works for
      //    the named collector even when they're not the assigned analyst.
      const collectBody = { collectionSite: site, collectedAt: takenAt };
      if (lat) collectBody.collectionLat = lat;
      if (lng) collectBody.collectionLng = lng;
      await api(`/api/samples/${sample.id}/collect`, { method: 'POST', body: JSON.stringify(collectBody) });
      await load();
      dlg.close();
      notify({
        type: 'success',
        title: 'Sample collected',
        description: `${sample.sampleCode}${site ? ` at ${site}` : ''}${lat ? ` · GPS ${lat}, ${lng}` : ''}`
      });
    } catch (e) {
      notify({ type: 'error', title: 'Could not save', description: e.message });
      if (btn) { btn.disabled = false; btn.querySelector('.btn-label').textContent = 'Take bottle photo'; }
    }
  };
  dlg.showModal();
}
function scanQuickPickStorage(sample) {
  // Open a compact storage picker
  const dlg = ensureScanQuickDialog();
  const body = dlg.querySelector('[data-body]');
  body.innerHTML = '';
  body.appendChild(h('div', { class: 'scan-quick-head' },
    h('div', { class: 'scan-quick-code mono' }, sample.sampleCode),
    h('div', { class: 'scan-quick-sub' }, 'Pick a storage location')
  ));
  const sel = storageSelect(sample.storageLocationId, 'scanQuickStorage');
  body.appendChild(h('div', { class: 'field' }, sel));
  body.appendChild(h('div', { class: 'row', style: { justifyContent: 'flex-end' } },
    h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
      try {
        const storageLocationId = sel.value;
        if (!storageLocationId) throw new Error('Pick a storage location first.');
        // Backend auto-advances status to "Stored" when logging in from
        // Sample Collected — no separate status PATCH needed.
        await api(`/api/samples/${sample.id}/storage`, { method: 'POST', body: JSON.stringify({ storageLocationId, reason: 'Log into storage after arrival' }) });
        await load();
        dlg.close();
        notify({ type: 'success', title: 'Stored', description: `${sample.sampleCode} logged in.` });
      } catch (e) { notify({ type: 'error', title: 'Save failed', description: e.message }); }
    } }, h('span',{class:'btn-label'},'Save'))
  ));
  dlg.showModal();
}
async function scanQuickDispose(sample) {
  if (!(await confirmDialog({ title: 'Dispose sample', message: `Mark ${sample.sampleCode} as disposed? This records the disposal in the audit log.`, okLabel: 'Dispose' }))) return;
  try {
    await api(`/api/samples/${sample.id}/lifecycle`, { method: 'POST', body: JSON.stringify({ action: 'Dispose', reason: 'Post-approval disposal — QR scan' }) });
    await load();
    notify({ type: 'success', title: 'Disposed', description: sample.sampleCode });
  } catch (e) { notify({ type: 'error', title: 'Dispose failed', description: e.message }); }
}
function extractSampleCode(raw) {
  let c = String(raw || '').trim();
  try { const p = JSON.parse(c); c = p.sampleCode || p.id || c; } catch {}
  try { const u = new URL(c); c = u.searchParams.get('sample') || u.searchParams.get('id') || c; } catch {}
  return c;
}
async function openUrlSampleOnce() {
  if (state.openedUrlSample) return;
  const params = new URLSearchParams(window.location.search);
  const code = params.get('sample') || params.get('id');
  if (!code) return;
  state.openedUrlSample = true;
  const sample = await api(`/api/search-sample/${encodeURIComponent(code)}`);
  openSampleDetail(sample.id);
}

/* ---------------------------------------------------------------------- */
/* Masters                                                                */
/* ---------------------------------------------------------------------- */
function renderMasters() {
  const root = $('#mastersView');
  root.innerHTML = '';
  root.appendChild(h('div', { class: 'section-grid', 'data-cols': '2' },
    masterCard('People / Analysts', 'people', '/api/people', [['name','Name'],['role','Role']], state.people),
    masterCard('Storage Locations', 'storage', '/api/storage-locations', [['name','Location'],['type','Type'],['capacityNote','Capacity note']], state.storageLocations),
    masterCard('Test Methods', 'tests', '/api/tests', [['name','Parameter'],['unit','Unit'],['limit','Limit'],['method','Method']], state.tests),
    projectPanelCard()
  ));
}

// Project → parameter-panel editor. Stored in localStorage (no backend), so an
// admin can add a new project or reshape an existing panel's parameters, units,
// and standards. Values entered here flow into the Result Sheet's panel picker.
function projectPanelCard() {
  const card = h('div', { class: 'card' },
    h('div', { class: 'card-header' },
      h('h3', { class: 'card-title' }, 'Project Parameter Panels'),
      h('div', { class: 'muted text-xs' }, 'Stored in your browser — one admin, one device for now.')
    )
  );
  const body = h('div', { class: 'card-body' });

  // Add / edit form
  const form = h('form', { class: 'form' });
  const nameInp = h('input', { class: 'input', id: 'panelName', name: 'name', required: true, autocomplete: 'off' });
  const paramsTa = h('textarea', {
    class: 'textarea', id: 'panelParams', name: 'params', rows: 8, style: { fontFamily: 'var(--font-mono)', fontSize: '13px' },
    placeholder: 'One parameter per line — name, unit, standard\npH,,8\nBOD,mg/L,30\nCOD,mg/L,250\nTSS,mg/L,100'
  });
  form.appendChild(h('div', { class: 'field' },
    h('label', { class: 'field-label', for: 'panelName' }, 'Project name'),
    nameInp
  ));
  form.appendChild(h('div', { class: 'field' },
    h('label', { class: 'field-label', for: 'panelParams' }, 'Parameters (CSV — one per line)'),
    paramsTa,
    h('div', { class: 'muted text-xs', style: { marginTop: '4px' } }, 'Format: parameter, unit, standard. Leave unit or standard blank if not applicable.')
  ));
  form.appendChild(h('button', { class: 'btn btn-primary', type: 'submit' }, h('span',{class:'btn-label'},'Save panel')));
  form.onsubmit = safe(e => {
    e.preventDefault();
    const name = nameInp.value.trim();
    if (!name) throw new Error('Project name is required.');
    const params = paramsTa.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
      const parts = line.split(',').map(p => p.trim());
      return PARAM(parts[0] || '', parts[1] || '', parts[2] || '');
    }).filter(p => p.name);
    if (params.length === 0) throw new Error('Add at least one parameter.');
    saveCustomPanel(name, params);
    renderMasters();
    notify({ type: 'success', title: 'Panel saved', description: `${name} — ${params.length} parameter${params.length===1?'':'s'}. Available in the Result Sheet panel picker now.` });
  });
  body.appendChild(form);

  // Existing custom panels list (with edit-into-form + delete)
  const custom = getCustomPanels();
  const names = Object.keys(custom);
  if (names.length > 0) {
    body.appendChild(h('h4', { style: { marginTop: '16px', fontSize: '13px', textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' } }, 'Your custom panels'));
    names.forEach(n => {
      const params = custom[n];
      body.appendChild(h('div', { class: 'card', style: { padding: '10px', background: 'var(--surface-2)', marginTop: '8px' } },
        h('div', { class: 'row', style: { justifyContent: 'space-between', alignItems: 'center' } },
          h('div', null,
            h('strong', null, n),
            h('span', { class: 'muted text-xs', style: { marginLeft: '8px' } }, `${params.length} parameter${params.length===1?'':'s'}`)
          ),
          h('div', { class: 'row', style: { gap: '8px' } },
            h('button', { class: 'btn btn-sm', type: 'button', onclick: () => {
              nameInp.value = n;
              paramsTa.value = params.map(p => `${p.name},${p.unit || ''},${p.std || ''}`).join('\n');
              nameInp.scrollIntoView({ behavior: 'smooth', block: 'center' });
            } }, h('span',{class:'btn-label'},'Edit')),
            h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onclick: async () => {
              if (!(await confirmDialog({ title: `Delete ${n} panel`, message: `This only removes your customization; if this was overriding a built-in panel, the built-in will return after page reload.`, okLabel: 'Delete' }))) return;
              deleteCustomPanel(n);
              renderMasters();
              notify({ type: 'success', title: 'Panel deleted', description: n });
            } }, h('span',{class:'btn-label'},'Delete'))
          )
        )
      ));
    });
  }
  // Show all currently effective panels (defaults + custom) for reference
  body.appendChild(h('h4', { style: { marginTop: '20px', fontSize: '13px', textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' } }, 'All available panels'));
  body.appendChild(h('div', { class: 'muted text-xs' },
    Object.keys(PROJECT_PANELS).sort().join(' · ') || 'None'
  ));
  card.appendChild(body);
  return card;
}
function masterCard(title, kind, path, fields, items) {
  const card = h('div', { class: 'card' },
    h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, title))
  );
  const body = h('div', { class: 'card-body' });
  // Add form
  const form = h('form', { class: 'form' });
  fields.forEach(([name, label]) => {
    form.appendChild(h('div', { class: 'field' },
      h('label', { class: 'field-label', for: `master-${kind}-${name}` }, label),
      h('input', { class: 'input', id: `master-${kind}-${name}`, name, required: name === 'name' })
    ));
  });
  form.appendChild(h('button', { class: 'btn btn-primary', type: 'submit', 'data-busy-label': 'Adding…' }, h('span',{class:'btn-label'},'+ Add')));
  form.onsubmit = safe(async e => {
    e.preventDefault();
    await api(path, { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    form.reset();
    await load();
    notify({ type: 'success', title: title.split('/')[0] + ' added' });
  });
  body.appendChild(form);
  // Existing items list
  const list = h('div', { class: 'stack' });
  items.forEach(item => {
    const row = h('div', { class: 'card', style: { padding: '12px', background: 'var(--surface-2)' } });
    const rowFields = h('div', { class: 'stack', style: { gap: '8px' } });
    fields.forEach(([name]) => {
      rowFields.appendChild(h('input', { class: 'input', value: item[name] || '', 'data-master': kind, 'data-id': item.id, 'data-field': name, 'aria-label': name }));
    });
    const btn = h('button', { class: 'btn btn-sm btn-primary', type: 'button', style: { marginTop: '8px' } }, h('span',{class:'btn-label'},'Save'));
    btn.onclick = safe(async () => {
      const body = {};
      row.querySelectorAll(`[data-master="${kind}"][data-id="${item.id}"]`).forEach(i => { body[i.dataset.field] = i.value.trim(); });
      const endpoint = kind === 'people' ? '/api/people' : kind === 'storage' ? '/api/storage-locations' : '/api/tests';
      await api(`${endpoint}/${item.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      await load();
      notify({ type: 'success', title: 'Saved' });
    });
    row.appendChild(rowFields);
    row.appendChild(btn);
    list.appendChild(row);
  });
  body.appendChild(list);
  card.appendChild(body);
  return card;
}

/* ---------------------------------------------------------------------- */
/* Users                                                                  */
/* ---------------------------------------------------------------------- */
function renderUsers() {
  const root = $('#usersView');
  root.innerHTML = '';
  const pending = state.users.filter(u => u.approvalStatus === 'pending');
  const visible = state.showInactiveUsers ? state.users.filter(u => u.approvalStatus !== 'pending') : state.users.filter(u => u.active && u.approvalStatus !== 'pending');
  // Pending-approval banner: signups waiting for admin review, front-and-centre.
  if (pending.length > 0) {
    root.appendChild(h('div', { class: 'card', style: { marginBottom: '16px', borderColor: 'var(--warn, #c58a1a)' } },
      h('div', { class: 'card-header' },
        h('h3', { class: 'card-title' }, `⏳ ${pending.length} pending approval${pending.length === 1 ? '' : 's'}`),
        h('div', { class: 'muted text-sm' }, 'New signups waiting for you to approve access.')
      ),
      h('div', { class: 'card-body' },
        h('div', { class: 'table-wrap' },
          h('table', { class: 'data-table' },
            h('thead', null, h('tr', null,
              h('th', { scope: 'col' }, 'Name'),
              h('th', { scope: 'col' }, 'Email'),
              h('th', { scope: 'col' }, 'Phone'),
              h('th', { scope: 'col' }, 'Signed up'),
              h('th', { scope: 'col' }, 'Approve as'),
              h('th', { scope: 'col' }, 'Action')
            )),
            h('tbody', null, ...pending.map(u => pendingUserRow(u)))
          )
        )
      )
    ));
  }
  root.appendChild(h('div', { class: 'section-grid', 'data-cols': '2' },
    // Create form
    h('form', { class: 'card', id: 'userForm' },
      h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, 'Create user')),
      h('div', { class: 'card-body' },
        h('div', { class: 'form-error-banner hidden', 'data-form-error': true }),
        // Admin creating ANOTHER user — not their own account. autocomplete="off"
        // on identity fields and "new-password" on the password keep the admin's
        // own browser-stored creds from auto-filling.
        h('div', { class: 'field' }, h('label', { class: 'field-label', for: 'uName' }, 'Name'), h('input', { class: 'input', id: 'uName', name: 'name', autocomplete: 'off', required: true })),
        h('div', { class: 'field' }, h('label', { class: 'field-label', for: 'uEmail' }, 'Email'), h('input', { class: 'input', id: 'uEmail', name: 'email', type: 'email', autocomplete: 'off', required: true })),
        h('div', { class: 'field' }, h('label', { class: 'field-label', for: 'uPhone' }, 'Phone'), h('input', { class: 'input', id: 'uPhone', name: 'phone', type: 'tel', autocomplete: 'off', required: true })),
        h('div', { class: 'field' }, h('label', { class: 'field-label', for: 'uPassword' }, 'Initial password'), h('input', { class: 'input', id: 'uPassword', name: 'password', type: 'password', autocomplete: 'new-password', required: true, minlength: '10' })),
        h('div', { class: 'field' }, h('label', { class: 'field-label', for: 'uRole' }, 'Role'), (() => {
          const s = h('select', { class: 'select', id: 'uRole', name: 'role' });
          s.appendChild(h('option', { value: 'admin' }, 'Admin / Manager'));
          s.appendChild(h('option', { value: 'analyst' }, 'Analyst'));
          return s;
        })()),
        h('div', { class: 'row', style: { justifyContent: 'flex-end' } }, h('button', { class: 'btn btn-primary', type: 'submit', 'data-busy-label': 'Creating…' }, h('span',{class:'btn-label'},'Create user')))
      )
    ),
    // User list
    h('div', { class: 'card' },
      h('div', { class: 'card-header' },
        h('h3', { class: 'card-title' }, 'User list'),
        h('label', { class: 'check-label' },
          h('input', { class: 'checkbox', type: 'checkbox', id: 'showInactive', checked: state.showInactiveUsers ? true : null, onchange: e => { state.showInactiveUsers = e.target.checked; render(); } }),
          h('span', null, 'Show inactive')
        )
      ),
      h('div', { class: 'card-body card-body-flush' },
        h('div', { class: 'table-wrap' },
          h('table', { class: 'data-table' },
            h('thead', null, h('tr', null,
              h('th', { scope: 'col' }, 'Name'),
              h('th', { scope: 'col' }, 'Email'),
              h('th', { scope: 'col' }, 'Role'),
              h('th', { scope: 'col' }, 'Status'),
              h('th', { scope: 'col' }, 'Action')
            )),
            h('tbody', null, ...visible.map(u => userRow(u)))
          )
        )
      )
    )
  ));
  $('#userForm').onsubmit = safe(async e => {
    e.preventDefault();
    await api('/api/users', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData($('#userForm')))) });
    $('#userForm').reset();
    await load();
    notify({ type: 'success', title: 'User created' });
  });
}
function pendingUserRow(u) {
  const roleSel = h('select', { class: 'select', 'aria-label': 'Approve as role', name: 'approveRole' });
  roleSel.appendChild(h('option', { value: 'analyst', selected: true }, 'Analyst'));
  roleSel.appendChild(h('option', { value: 'admin' }, 'Admin / Manager'));
  const approveBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, h('span',{class:'btn-label'},'✓ Approve'));
  const rejectBtn = h('button', { class: 'btn btn-sm btn-ghost', type: 'button' }, h('span',{class:'btn-label'},'Reject'));
  approveBtn.onclick = safe(async () => {
    const ok = await confirmDialog({ title: 'Approve signup', message: `Approve ${u.name} (${u.email}) as ${roleSel.value}? They will be able to sign in immediately.`, okLabel: 'Approve' });
    if (!ok) return;
    await api(`/api/users/${u.id}/approve`, { method: 'POST', body: JSON.stringify({ role: roleSel.value }) });
    await load();
    notify({ type: 'success', title: 'Approved', description: `${u.name} can now sign in as ${roleSel.value}.` });
  });
  rejectBtn.onclick = safe(async () => {
    const reason = await rejectReasonDialog({ title: 'Reject signup', subject: u.name, context: 'This decision is recorded. They cannot request again with the same email.', required: false });
    if (reason === null) return;
    await api(`/api/users/${u.id}/reject`, { method: 'POST', body: JSON.stringify({ reason }) });
    await load();
    notify({ type: 'success', title: 'Rejected', description: `${u.name}'s signup declined.` });
  });
  return h('tr', null,
    h('td', { 'data-label': 'Name' }, u.name),
    h('td', { 'data-label': 'Email', class: 'mono text-sm' }, u.email),
    h('td', { 'data-label': 'Phone', class: 'mono text-sm' }, u.phone || '—'),
    h('td', { 'data-label': 'Signed up', class: 'mono text-sm' }, u.signedUpAt ? fmtDate(u.signedUpAt) : '—'),
    h('td', { 'data-label': 'Approve as' }, roleSel),
    h('td', { 'data-label': 'Action' }, h('div', { class: 'row', style: { gap: '6px' } }, approveBtn, rejectBtn))
  );
}
function userRow(u) {
  const roleSel = h('select', { class: 'select', style: { minWidth: '160px' }, 'data-user-role': u.id, 'aria-label': 'Role for ' + (u.name || u.email), name: 'role-' + u.id },
    h('option', { value: 'admin',   selected: u.role === 'admin' ? true : null }, 'Admin / Manager'),
    h('option', { value: 'analyst', selected: u.role === 'analyst' ? true : null }, 'Analyst'),
    // Collectors are analysts; the old role shows only for accounts that still have it, so they can be switched.
    u.role === 'collector' ? h('option', { value: 'collector', selected: true }, 'Sample Collector (old, switch to Analyst)') : null
  );
  const statusSel = h('select', { class: 'select', style: { minWidth: '120px' }, 'data-user-active': u.id, 'aria-label': 'Status for ' + (u.name || u.email), name: 'status-' + u.id },
    h('option', { value: 'true', selected: u.active ? true : null }, 'Active'),
    h('option', { value: 'false', selected: !u.active ? true : null }, 'Inactive')
  );
  return h('tr', null,
    h('td', { 'data-label': 'Name' }, u.name),
    h('td', { 'data-label': 'Email' },
      h('div', null, u.email),
      h('small', { class: 'muted' }, `${u.countryCode || ''} ${u.phone || ''}`)
    ),
    h('td', { 'data-label': 'Role' }, roleSel),
    h('td', { 'data-label': 'Status' }, statusSel),
    h('td', { 'data-label': 'Action', class: 'col-actions' },
      u.id === state.user?.id ? h('span', { class: 'muted' }, 'You') :
      h('div', { class: 'row', style: { gap: '4px' } },
        h('button', { class: 'btn btn-sm', type: 'button', onclick: safe(async () => {
          await api(`/api/users/${u.id}`, { method: 'PATCH', body: JSON.stringify({ role: roleSel.value, active: statusSel.value === 'true' }) });
          await load(); notify({ type: 'success', title: 'User updated' });
        }) }, h('span',{class:'btn-label'},'Save')),
        u.active ? h('button', { class: 'btn btn-danger btn-sm', type: 'button', onclick: async () => {
          const ok = await confirmDialog({ title: 'Deactivate user?', message: `Deactivate ${u.name}? Their historical records will remain visible in the activity log.`, danger: true, okLabel: 'Deactivate' });
          if (!ok) return;
          try { await api(`/api/users/${u.id}`, { method: 'DELETE' }); await load(); notify({ type: 'success', title: 'User deactivated' }); }
          catch (e) { notify({ type: 'error', title: 'Failed', description: e.message }); }
        } }, h('span',{class:'btn-label'},'Deactivate')) : null
      )
    )
  );
}

/* ---------------------------------------------------------------------- */
/* Backup                                                                 */
/* ---------------------------------------------------------------------- */
// Full backup in the chosen format. JSON comes from the server as-is; Excel and
// PDF are built here from the same JSON (libraries load only when needed).
let _jsPDF = null;
async function loadPdfLibs() {
  if (_jsPDF) return _jsPDF;
  const [{ jsPDF }, at] = await Promise.all([
    import('https://cdn.jsdelivr.net/npm/jspdf@2.5.1/+esm'),
    import('https://cdn.jsdelivr.net/npm/jspdf-autotable@3.8.2/+esm')
  ]);
  const fn = [at.default, at.autoTable, at.default?.default].find(f => typeof f === 'function');
  if (!fn) (at.applyPlugin || at.default?.applyPlugin)?.(jsPDF);   // fall back to doc.autoTable()
  _jsPDF = { jsPDF, autoTable: fn };
  return _jsPDF;
}
async function downloadBackup(format) {
  const res = await fetch(apiUrl('/api/backup'), { headers: { Authorization: 'Bearer ' + state.token } });
  if (!res.ok) throw new Error('Backup failed (' + res.status + ')');
  const day = new Date().toISOString().slice(0, 10);
  let blob, name;
  if (format === 'json') {
    blob = await res.blob(); name = `plasma-lab-backup-${day}.json`;
  } else {
    const data = await res.json();
    if (format === 'xlsx') {
      blob = new Blob([backupToXlsx(await loadXLSX(), data)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      name = `plasma-lab-backup-${day}.xlsx`;
    } else {
      const { jsPDF, autoTable } = await loadPdfLibs();
      blob = new Blob([backupToPdf(jsPDF, autoTable, data)], { type: 'application/pdf' });
      name = `plasma-lab-backup-${day}.pdf`;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notify({ type: 'success', title: 'Backup downloaded', description: name });
}
function renderBackup() {
  const root = $('#backupView');
  const health = state.health || {};
  root.innerHTML = '';
  root.appendChild(h('div', { class: 'section-grid', 'data-cols': '2' },
    h('div', { class: 'card' },
      h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, 'Backup exports')),
      h('div', { class: 'card-body' },
        h('div', { class: 'row' },
          h('button', { class: 'btn btn-primary', type: 'button', onclick: safe(async () => { await api('/api/exports/run', { method: 'POST', body: JSON.stringify({ period: 'daily' }) }); await load(); notify({ type: 'success', title: 'Daily export created' }); }) }, h('span',{class:'btn-label'},'Run daily export')),
          h('button', { class: 'btn', type: 'button', onclick: safe(async () => { await api('/api/exports/run', { method: 'POST', body: JSON.stringify({ period: 'weekly' }) }); await load(); notify({ type: 'success', title: 'Weekly export created' }); }) }, h('span',{class:'btn-label'},'Run weekly export')),
        ),
        h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap', alignItems: 'center', marginTop: '12px' } },
          h('span', { class: 'muted text-sm' }, 'Download current backup as:'),
          h('button', { class: 'btn btn-primary btn-sm', type: 'button', 'data-busy-label': 'Preparing…', onclick: safe(() => downloadBackup('xlsx')) }, h('span',{class:'btn-label'},'Excel')),
          h('button', { class: 'btn btn-sm', type: 'button', 'data-busy-label': 'Preparing…', onclick: safe(() => downloadBackup('pdf')) }, h('span',{class:'btn-label'},'PDF')),
          h('button', { class: 'btn btn-sm', type: 'button', onclick: safe(() => downloadBackup('json')) }, h('span',{class:'btn-label'},'JSON'))
        ),
        h('div', { class: 'table-wrap' },
          h('table', { class: 'data-table' },
            h('thead', null, h('tr', null,
              h('th', { scope: 'col' }, 'File'),
              h('th', { scope: 'col' }, 'Type'),
              h('th', { scope: 'col' }, 'Updated'),
              h('th', { scope: 'col' }, 'Size'),
              h('th', { scope: 'col' }, 'Download')
            )),
            h('tbody', null,
              ...(state.exports || []).map(f => h('tr', null,
                h('td', { 'data-label': 'File' }, f.file),
                h('td', { 'data-label': 'Type' }, f.type),
                h('td', { 'data-label': 'Updated' }, fmtDate(f.modifiedAt)),
                h('td', { 'data-label': 'Size' }, formatBytes(f.size)),
                h('td', { 'data-label': 'Download' }, (() => {
                  // H1: swap bearer-in-URL for a 120s signed URL.
                  const a = h('a', { href: '#', rel: 'noopener' }, 'Download');
                  signedHref(`/api/exports/${encodeURIComponent(f.file)}`, a, 'href');
                  return a;
                })())
              ))
            )
          )
        )
      )
    ),
    h('div', { class: 'card' },
      h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, 'Database health'), h('span', { class: 'chip status-Approved' }, health.database || 'Checking')),
      h('div', { class: 'card-body' },
        h('div', { class: 'facts' },
          factEl('Samples', health.samples ?? 0),
          factEl('Users', health.users ?? 0),
          factEl('Activity entries', health.auditEntries ?? 0),
          factEl('Uploaded files', health.uploadedFiles ?? 0),
          factEl('Database size', formatBytes(health.dbSize || 0)),
          factEl('Last write', health.lastWriteAt ? fmtDate(health.lastWriteAt) : '—')
        )
      )
    )
  ));
  // Archive bundle card — export JSON + photos ZIP for a date range.
  // Optional: also mark those samples as Archived (soft-hide from registry, data stays).
  const archiveCard = h('div', { class: 'card', style: { marginTop: '12px' } },
    h('div', { class: 'card-header' },
      h('h3', { class: 'card-title' }, 'Archive export'),
      h('span', { class: 'chip' }, 'No deletion')
    ),
    h('div', { class: 'card-body' },
      h('p', { class: 'muted text-sm' }, 'Build a downloadable bundle (JSON + photos ZIP) for samples in a date range. Nothing is deleted. Optionally mark the samples as Archived so they drop out of the day-to-day registry (still searchable via Show archived).'),
      h('div', { class: 'form-grid' },
        fieldWith('From', h('input', { class: 'input', type: 'date', id: 'arcFrom' })),
        fieldWith('To', h('input', { class: 'input', type: 'date', id: 'arcTo' }))
      ),
      h('div', { class: 'row', style: { gap: '12px', alignItems: 'center', marginTop: '8px' } },
        h('button', { class: 'btn', type: 'button', id: 'arcPreview' }, h('span', { class: 'btn-label' }, 'Preview matches')),
        h('span', { id: 'arcPreviewCount', class: 'muted text-sm' }, 'Pick a range and press Preview.')
      ),
      h('label', { class: 'check-label', style: { marginTop: '8px' } },
        h('input', { class: 'checkbox', type: 'checkbox', id: 'arcSoftArchive' }),
        h('span', null, 'Also mark these samples as Archived (hides from registry; data preserved)')
      ),
      h('div', { class: 'row', style: { gap: '8px', marginTop: '12px', flexWrap: 'wrap' } },
        h('button', { class: 'btn btn-primary', type: 'button', id: 'arcExport', 'data-busy-label': 'Building bundle…' }, h('span', { class: 'btn-label' }, 'Download bundle')),
        h('span', { class: 'muted text-xs' }, 'JSON of samples / results / custody + photos from R2.')
      )
    )
  );
  root.appendChild(archiveCard);
  // Default range: last 90 days
  const to = new Date(); const from = new Date(to); from.setDate(from.getDate() - 90);
  $('#arcFrom').value = from.toISOString().slice(0, 10);
  $('#arcTo').value = to.toISOString().slice(0, 10);
  $('#arcPreview').onclick = safe(async () => {
    const r = await api(`/api/archive/preview?from=${$('#arcFrom').value}&to=${$('#arcTo').value}`);
    $('#arcPreviewCount').textContent = `${r.count} sample${r.count === 1 ? '' : 's'} in range (${r.photoCount} photo${r.photoCount === 1 ? '' : 's'}).`;
  });
  $('#arcExport').onclick = safe(async () => {
    const soft = $('#arcSoftArchive').checked;
    const url = apiUrl(`/api/archive/export?from=${$('#arcFrom').value}&to=${$('#arcTo').value}&soft=${soft ? '1' : '0'}&token=${encodeURIComponent(state.token)}`);
    // Trigger download via a transient link so we can keep auth in the token param.
    const a = document.createElement('a');
    a.href = url;
    a.download = `plasma-lab-archive-${$('#arcFrom').value}_to_${$('#arcTo').value}.zip`;
    document.body.appendChild(a); a.click(); a.remove();
    if (soft) {
      notify({ type: 'info', title: 'Archive export started', description: 'Samples will be marked Archived after the download completes server-side.' });
      setTimeout(() => load(), 2500);
    } else {
      notify({ type: 'info', title: 'Archive bundle downloaded', description: 'No changes to the database.' });
    }
  });
}
function formatBytes(b) {
  const v = Number(b || 0);
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v/1024).toFixed(1) + ' KB';
  return (v/1024/1024).toFixed(1) + ' MB';
}

/* ---------------------------------------------------------------------- */
/* Audit log                                                              */
/* ---------------------------------------------------------------------- */
function renderAudit() {
  const root = $('#auditView');
  root.innerHTML = '';
  const f = state.auditFilters;
  const users = uniqueValues(state.audit.map(e => e.userName));
  const actions = uniqueValues(state.audit.map(e => e.action));

  // Filter bar
  const filterBar = h('div', { class: 'audit-filter-bar' },
    h('input', { class: 'input', placeholder: 'Search entries…', value: f.q, oninput: e => { f.q = e.target.value; render(); }, 'aria-label': 'Search activity' }),
    (() => {
      const s = h('select', { class: 'select', 'aria-label': 'Filter by user', onchange: e => { f.user = e.target.value; render(); } });
      s.appendChild(h('option', { value: '' }, 'All users'));
      users.forEach(u => s.appendChild(h('option', { value: u, selected: u === f.user ? true : null }, u)));
      return s;
    })(),
    (() => {
      const s = h('select', { class: 'select', 'aria-label': 'Filter by action', onchange: e => { f.action = e.target.value; render(); } });
      s.appendChild(h('option', { value: '' }, 'All actions'));
      actions.forEach(a => s.appendChild(h('option', { value: a, selected: a === f.action ? true : null }, a)));
      return s;
    })(),
    h('input', { class: 'input', type: 'date', value: f.from, 'aria-label': 'From date', onchange: e => { f.from = e.target.value; render(); } })
  );

  // Apply filters
  const q = (f.q || '').toLowerCase();
  const from = f.from ? new Date(f.from + 'T00:00:00').getTime() : 0;
  const filtered = state.audit.filter(evt => {
    const text = [evt.action, evt.userName, evt.entity, evt.detail].join(' ').toLowerCase();
    const at = new Date(evt.at || 0).getTime();
    return (!q || text.includes(q))
      && (!f.user || evt.userName === f.user)
      && (!f.action || evt.action === f.action)
      && at >= from;
  });

  // Card + timeline
  root.appendChild(h('div', { class: 'card' },
    h('div', { class: 'card-header' },
      h('h3', { class: 'card-title' }, `Activity log · ${filtered.length} of ${state.audit.length}`),
      (f.q || f.user || f.action || f.from) ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => { state.auditFilters = { q:'', user:'', action:'', from:'', to:'' }; render(); } }, h('span',{class:'btn-label'},'Reset filters')) : null
    ),
    h('div', { class: 'card-body' },
      filterBar,
      filtered.length === 0
        ? emptyState({ title: state.audit.length === 0 ? 'No activity yet' : 'No matches', message: state.audit.length === 0 ? 'System actions will appear here as they occur.' : 'Try clearing filters.' })
        : (() => {
            const tl = h('div', { class: 'timeline', role: 'feed' });
            filtered.forEach(evt => {
              tl.appendChild(h('article', { class: 'timeline-event', 'data-type': evt.action?.toLowerCase().includes('approve') ? 'approve' : evt.action?.toLowerCase().includes('dispos') ? 'dispose' : evt.action?.toLowerCase().includes('reject') ? 'reject' : evt.action?.toLowerCase().includes('flag') ? 'flag' : 'default' },
                h('div', { class: 'event-title' }, `${evt.action} — ${evt.userName || 'system'}`),
                h('div', { class: 'event-meta' },
                  h('time', { datetime: evt.at }, fmtDate(evt.at)),
                  evt.entity ? h('span', null, evt.entity) : null,
                  evt.detail ? h('span', null, evt.detail) : null
                )
              ));
            });
            return tl;
          })()
    )
  ));
}

/* ---------------------------------------------------------------------- */
/* Empty state helper                                                     */
/* ---------------------------------------------------------------------- */
function emptyState({ title, message, actionLabel, onAction, icon }) {
  return h('div', { class: 'empty-state' },
    h('div', { class: 'icon', 'aria-hidden': 'true' }, icon || '·'),
    h('div', { class: 'title' }, title),
    message ? h('div', null, message) : null,
    actionLabel ? h('button', { class: 'btn btn-primary', type: 'button', onclick: onAction }, h('span',{class:'btn-label'},actionLabel)) : null
  );
}

/* ---------------------------------------------------------------------- */
/* Sample creation dialog                                                 */
/* ---------------------------------------------------------------------- */
function renderSampleDialogOptions() {
  const storage = $('#fStorage'); const analystWrap = $('#fAnalystWrap'); const bulkStorage = $('#bulkStorage');
  if (storage) {
    storage.innerHTML = '<option value="">Not stored yet</option>' + state.storageLocations.map(loc => `<option value="${loc.id}"${loc.isFull ? ' disabled' : ''}>${esc(loc.name)}${loc.isFull ? ' — FULL' : ''}</option>`).join('');
  }
  if (analystWrap) {
    analystWrap.innerHTML = '';
    analystWrap.appendChild(analystMultiPicker('', 'fAnalyst'));
  }
  const collectorWrap = $('#fCollectorWrap');
  if (collectorWrap) {
    collectorWrap.innerHTML = '';
    collectorWrap.appendChild(analystMultiPicker('', 'fCollectors', collectorPick()));
  }
  if (bulkStorage) {
    bulkStorage.innerHTML = '<option value="">Not stored yet</option>' + state.storageLocations.map(loc => `<option value="${loc.id}">${esc(loc.name)}</option>`).join('');
  }
  // Datalists: known projects (from PROJECT_PANELS + past samples), sites, collectors
  const projectList = $('#projectList');
  if (projectList) {
    const known = new Set([
      ...Object.keys(PROJECT_PANELS),
      ...state.samples.map(s => s.clientName).filter(Boolean)
    ]);
    projectList.innerHTML = [...known].sort().map(p => `<option value="${esc(p)}">`).join('');
  }
  const siteList = $('#siteList');
  if (siteList) {
    const knownSites = [...new Set(state.samples.map(s => s.collectionSite).filter(Boolean))].sort();
    siteList.innerHTML = knownSites.map(s => `<option value="${esc(s)}">`).join('');
  }
  renderTestPicker();
}
function renderTestPicker() {
  const picker = $('#fTestPicker'); const chips = $('#fSelectedTests');
  if (!picker || !chips) return;
  const available = state.tests.map(t => t.name).filter(n => !state.selectedRequestedTests.includes(n));
  picker.innerHTML = '<option value="">Select and add test</option>' + available.map(n => `<option>${esc(n)}</option>`).join('');
  chips.innerHTML = state.selectedRequestedTests.map(n => `<button type="button" class="chip chip-role" data-remove-test="${esc(n)}">${esc(n)} ✕</button>`).join('') || '<span class="muted text-sm">No tests selected</span>';
  picker.onchange = () => {
    if (!picker.value || state.selectedRequestedTests.includes(picker.value)) return;
    state.selectedRequestedTests.push(picker.value);
    renderTestPicker();
  };
  chips.querySelectorAll('[data-remove-test]').forEach(btn => btn.onclick = () => {
    state.selectedRequestedTests = state.selectedRequestedTests.filter(n => n !== btn.dataset.removeTest);
    renderTestPicker();
  });
}
function openSampleDialog() {
  state.selectedRequestedTests = [];
  renderSampleDialogOptions();
  // Reset the hidden geolocation / collection-time fields so a stale value
  // from a previous open doesn't leak into the new sample.
  ['#fCollectedAt', '#fLat', '#fLng'].forEach(id => { const el = $(id); if (el) el.value = ''; });
  const photoHint = $('#fPhotoHint'); if (photoHint) photoHint.textContent = '';
  const clientHint = $('#fClientHint'); if (clientHint) clientHint.textContent = '';

  // When the project name matches a known panel, auto-populate the requested-
  // test picker with that panel's parameters. Analyst can still edit before save.
  const fClient = $('#fClient');
  if (fClient) {
    fClient.oninput = () => {
      const name = fClient.value.trim();
      const match = Object.keys(PROJECT_PANELS).find(k => k.toLowerCase() === name.toLowerCase());
      if (match) {
        const panelTests = PROJECT_PANELS[match].map(p => p.name);
        // Only overwrite if the current set is empty OR came from a previous match
        if (state.selectedRequestedTests.length === 0 || fClient._lastPanel) {
          state.selectedRequestedTests = [...panelTests];
          renderTestPicker();
          fClient._lastPanel = match;
        }
        if (clientHint) clientHint.textContent = `Auto-loaded ${panelTests.length} tests from "${match}" panel — edit below if needed.`;
      } else {
        if (fClient._lastPanel) { state.selectedRequestedTests = []; renderTestPicker(); fClient._lastPanel = null; }
        if (clientHint) clientHint.textContent = '';
      }
    };
  }

  // When the collector picks a photo, that IS the moment the sample was
  // collected — auto-stamp the time and (if available) the GPS coordinates.
  const fPhoto = $('#fPhoto');
  if (fPhoto) {
    fPhoto.onchange = () => {
      if (!fPhoto.files || !fPhoto.files[0]) return;
      const collectedAt = new Date().toISOString();
      $('#fCollectedAt').value = collectedAt;
      const hint = $('#fPhotoHint');
      if (hint) hint.textContent = `Collected at ${new Date(collectedAt).toLocaleString()} — fetching GPS…`;
      if (!('geolocation' in navigator)) {
        if (hint) hint.textContent = `Collected at ${new Date(collectedAt).toLocaleString()} — GPS not available on this browser.`;
        return;
      }
      navigator.geolocation.getCurrentPosition(
        pos => {
          const lat = pos.coords.latitude.toFixed(6);
          const lng = pos.coords.longitude.toFixed(6);
          $('#fLat').value = lat;
          $('#fLng').value = lng;
          if (hint) hint.textContent = `Collected at ${new Date(collectedAt).toLocaleString()} · ${lat}, ${lng} (±${Math.round(pos.coords.accuracy)}m)`;
        },
        err => {
          if (hint) hint.textContent = `Collected at ${new Date(collectedAt).toLocaleString()} — GPS unavailable (${err.message}).`;
        },
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }
      );
    };
  }

  $('#sampleDialog').showModal();
  setTimeout(() => $('#fClient')?.focus(), 100);
}
$('#newSampleBtn').onclick = openSampleDialog;
$('#bulkSampleBtn').onclick = () => {
  renderSampleDialogOptions();
  $('#bulkResult').innerHTML = '';
  state.bulkRowwise = [];
  $('#bulkRowwiseList').innerHTML = '';
  addBulkRowwiseRow();
  $('#bulkSampleDialog').showModal();
};
$('#bulkAddRow').onclick = () => addBulkRowwiseRow();
$('#bulkAddRowFooter').onclick = () => addBulkRowwiseRow();
$('#sampleForm').onsubmit = safe(async e => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const photo = fd.get('samplePhoto');
  fd.delete('samplePhoto');
  const data = Object.fromEntries(fd);
  data.requestedTests = state.selectedRequestedTests;
  data.assignedTo = $('#fAnalyst')?.value || '';
  data.assignedCollectors = $('#fCollectors')?.value || '';
  if (!data.requestedTests.length) throw new Error('Choose at least one requested test');
  const sample = await api('/api/samples', { method: 'POST', body: JSON.stringify(data) });
  if (photo && photo.size > 0) {
    const compressed = await compressImage(photo);
    const upload = new FormData();
    upload.append('category', 'Sample Photo');
    upload.append('files', compressed);
    await api(`/api/samples/${sample.id}/files`, { method: 'POST', body: upload });
  }
  $('#sampleDialog').close();
  e.target.reset();
  state.selectedRequestedTests = [];
  openSampleDetail(sample.id);
  await load();
  notify({ type: 'success', title: 'Sample registered', description: `${sample.sampleCode} — QR label ready to print.` });
});

// Bulk create (row-wise)
$('#createBulkSamples').onclick = safe(async () => {
  const rows = collectBulkRowwiseRows();
  if (!rows.length) throw new Error('Add at least one row');
  const issues = validateBulkRowwise(rows);
  if (issues.length) {
    renderBulkRowwiseErrors(issues);
    throw new Error('Fix the highlighted rows before creating');
  }
  const result = await api('/api/samples/bulk', { method: 'POST', body: JSON.stringify({ rows }) });
  await load();
  renderBulkResult(result.created, result.errors);
  state.bulkRowwise = [];
  $('#bulkRowwiseList').innerHTML = '';
  addBulkRowwiseRow();
  updateBulkRowwiseCount();
  notify({ type: 'success', title: `${result.created.length} sample${result.created.length === 1 ? '' : 's'} created` });
});
// SheetJS is a ~500 KB dependency only needed for the bulk-import Excel flow.
// Lazy-loaded from jsDelivr the first time an admin clicks either Download
// Template or Import Excel. If the CDN is unreachable (offline, strict egress),
// the error bubbles up as an inline notification instead of a cryptic failure.
let _XLSX = null;
async function loadXLSX() {
  if (_XLSX) return _XLSX;
  try {
    const mod = await import('https://cdn.jsdelivr.net/npm/xlsx@0.18.5/+esm');
    _XLSX = mod.default || mod;
    return _XLSX;
  } catch (e) {
    throw new Error('Could not load the Excel parser. Check your internet connection and try again.');
  }
}

// Columns the import understands. Headers are matched case-insensitively,
// and both common aliases are accepted for each field so a workbook written
// by a different lab member still imports.
const BULK_EXCEL_COLUMNS = [
  { header: 'Project',            aliases: ['Project', 'Client', 'Project / Client'] },
  { header: 'Source Type',        aliases: ['Source Type', 'Source', 'Type'] },
  { header: 'Site',               aliases: ['Site', 'Collection Site', 'Sampling Site'] },
  { header: 'Brought By',         aliases: ['Brought By', 'Collector', 'Brought by'] },
  { header: 'Storage',            aliases: ['Storage', 'Storage Location'] },
  { header: 'Analyst',            aliases: ['Analyst', 'Analysts', 'Assigned To'] },
  { header: 'Tests',              aliases: ['Tests', 'Requested Tests', 'Parameters'] },
  { header: 'Target Completion',  aliases: ['Target Completion', 'Due', 'Due Date'] },
  { header: 'Notes',              aliases: ['Notes', 'Note', 'Comments'] }
];

function pickRowValue(row, aliases) {
  const keys = Object.keys(row);
  for (const alias of aliases) {
    const match = keys.find(k => String(k).trim().toLowerCase() === alias.toLowerCase());
    if (match !== undefined) return row[match];
  }
  return '';
}

// Build a template .xlsx with two illustrative rows that match the lab's
// real projects + a Storage Location present on this deployment, so the
// admin can save, edit the real rows, and re-upload.
$('#downloadBulkTemplate').onclick = safe(async () => {
  const XLSX = await loadXLSX();
  const firstStorage = state.storageLocations?.find(s => s.active && !s.isFull)?.name || 'Freezer A';
  const todayPlus3 = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);

  const sample = [
    {
      'Project':           'Devanahalli',
      'Source Type':       'Wastewater',
      'Site':              'Devanahalli - Hoskote lake outlet 3',
      'Brought By':        '',
      'Storage':           firstStorage,
      'Analyst':           'Priya Nair, Rahul Menon',
      'Tests':             'pH, BOD, COD',
      'Target Completion': todayPlus3,
      'Notes':             'Example row — delete before upload'
    },
    {
      'Project':           'KC Valley Water',
      'Source Type':       'Water',
      'Site':              'KC Valley STP outlet',
      'Brought By':        '',
      'Storage':           firstStorage,
      'Analyst':           '',
      'Tests':             'pH, TSS, NH4-N',
      'Target Completion': todayPlus3,
      'Notes':             ''
    }
  ];

  const headers = BULK_EXCEL_COLUMNS.map(c => c.header);
  const ws = XLSX.utils.json_to_sheet(sample, { header: headers });
  // Set reasonable column widths so the file opens cleanly in Excel
  ws['!cols'] = headers.map(h => ({ wch: Math.max(h.length + 2, 18) }));

  // Add data validation dropdowns for specific columns
  if (!ws['!dataValidations']) ws['!dataValidations'] = [];

  // Get the column indices for fields that should have dropdowns
  const colIndices = {};
  headers.forEach((header, index) => {
    colIndices[header] = index;
  });

  // Define dropdown values for each field
  const dropdownValues = {
    'Project': [...new Set((state.people || []).map(p => p.clientName).filter(Boolean))].sort(),
    'Source Type': ['Water', 'Wastewater', 'Soil', 'Drinking Water', 'Treated Water'],
    'Storage': (state.storageLocations || []).filter(s => s.active).map(s => s.name).sort(),
    'Analyst': [...new Set((state.people || []).map(p => p.name).concat((state.users || []).filter(u => u.active && ['admin', 'analyst'].includes(u.role)).map(u => u.name))).filter(Boolean)].sort(),
    'Tests': [] // Tests is free-form, no predefined values
  };

  // Add data validation for each applicable column
  Object.entries(dropdownValues).forEach(([field, values]) => {
    if (colIndices[field] !== undefined && values.length > 0) {
      const colLetter = String.fromCharCode(65 + colIndices[field]); // A, B, C, ...
      const dv = {
        type: 'list',
        allowBlank: true,
        prompts: [],
        sqref: `${colLetter}2:${colLetter}1000`, // Apply to rows 2-1000
        formula1: `"${values.join(',')}"`
      };
      ws['!dataValidations'].push(dv);
    }
  });

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Samples');

  // Add a second sheet with cell-value reference so the lab can see what the
  // Storage / Tests / Source Type values are expected to look like.
  const refRows = [
    { Field: 'Storage',     'Acceptable values': (state.storageLocations || []).filter(s => s.active).map(s => s.name).join(', ') || 'Any name from your Storage Locations' },
    { Field: 'Source Type', 'Acceptable values': 'Water, Wastewater, Soil, Drinking Water, Treated Water' },
    { Field: 'Tests',       'Acceptable values': 'Comma-separated. Any parameter names you use. Example: pH, BOD, COD, TSS, NH4-N' },
    { Field: 'Analyst',     'Acceptable values': 'Comma-separated analyst names (max 2). Leave blank for Unassigned.' },
    { Field: 'Target Completion', 'Acceptable values': 'YYYY-MM-DD or any date Excel recognises' }
  ];
  const refWs = XLSX.utils.json_to_sheet(refRows, { header: ['Field', 'Acceptable values'] });
  refWs['!cols'] = [{ wch: 22 }, { wch: 80 }];
  XLSX.utils.book_append_sheet(wb, refWs, 'Reference');

  XLSX.writeFile(wb, 'plasma-lab-bulk-samples-template.xlsx');
  notify({ type: 'success', title: 'Template downloaded', description: 'plasma-lab-bulk-samples-template.xlsx — fill in the Samples sheet and upload here.' });
});

// Parse the uploaded .xlsx client-side and POST to the existing
// /api/samples/bulk endpoint — no new Worker route needed.
$('#importBulkExcel').onclick = safe(async () => {
  const file = $('#bulkExcel').files[0];
  if (!file) throw new Error('Choose an Excel file');
  const XLSX = await loadXLSX();
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf);
  const firstSheet = wb.Sheets[wb.SheetNames[0]];
  if (!firstSheet) throw new Error('No sheet found in the workbook');
  const raw = XLSX.utils.sheet_to_json(firstSheet, { defval: '', raw: false });
  if (!raw.length) throw new Error('The sheet has no data rows — only a header row');

  const defaultStorageId = $('#bulkStorage').value || '';
  const storageByName = {};
  for (const s of (state.storageLocations || [])) {
    storageByName[s.name.toLowerCase().trim()] = s.id;
  }

  const rows = raw.map((r, idx) => {
    const get = (field) => String(pickRowValue(r, BULK_EXCEL_COLUMNS.find(c => c.header === field).aliases) || '').trim();
    const storageName = get('Storage').toLowerCase();
    const storageId = storageName ? storageByName[storageName] : defaultStorageId;
    const dueRaw = get('Target Completion');
    let dueIso = '';
    if (dueRaw) {
      const d = new Date(dueRaw);
      if (!isNaN(d.getTime())) dueIso = d.toISOString();
    }
    const tests = get('Tests').split(',').map(s => s.trim()).filter(Boolean);
    const analystsRaw = get('Analyst').split(',').map(s => s.trim()).filter(Boolean);
    return {
      _rowNumber: idx + 2,  // +2 because row 1 is headers in the sheet
      clientName:     get('Project'),
      sourceType:     get('Source Type'),
      collectionSite: get('Site'),
      collector:      get('Brought By'),
      storageLocationId: storageId || null,
      assignedTo:     analystsRaw.join(', '),
      requestedTests: tests,
      notes:          get('Notes'),
      dueAt:          dueIso || null
    };
  });

  // Pre-validate so a bad sheet surfaces errors before we hit the API — the
  // server validates too, but client-side check is friendlier.
  const localErrors = [];
  for (const r of rows) {
    const missing = [];
    if (!r.clientName)     missing.push('Project');
    if (!r.sourceType)     missing.push('Source Type');
    if (!r.requestedTests.length) missing.push('Tests');
    if (missing.length) localErrors.push({ row: r._rowNumber, error: 'Missing: ' + missing.join(', ') });
  }
  if (localErrors.length) {
    renderBulkResult([], localErrors);
    throw new Error(`${localErrors.length} row${localErrors.length > 1 ? 's have' : ' has'} missing required fields. See the list below.`);
  }

  const payload = rows.map(({ _rowNumber, ...rest }) => rest);
  const result = await api('/api/samples/bulk', { method: 'POST', body: JSON.stringify({ rows: payload }) });
  await load();
  renderBulkResult(result.created, result.errors);
  notify({
    type: 'success',
    title: `${result.created.length} sample${result.created.length === 1 ? '' : 's'} imported`,
    description: result.errors?.length ? `${result.errors.length} row${result.errors.length > 1 ? 's' : ''} failed — see list below.` : 'All rows accepted.'
  });
});
// --- Row-wise bulk creation state + rendering ---
function addBulkRowwiseRow() {
  if (!state.bulkRowwise) state.bulkRowwise = [];
  // Sticky values from previous row: project, source, site, collector, due date
  const prev = state.bulkRowwise[state.bulkRowwise.length - 1] || {};
  const row = {
    id: 'brw-' + Math.random().toString(36).slice(2),
    clientName: prev.clientName || '',
    sourceType: prev.sourceType || 'Drinking Water',
    collectionSite: prev.collectionSite || '',
    collector: prev.collector || '',
    storageLocationId: prev.storageLocationId || '',
    assignedTo: prev.assignedTo || '',
    requestedTests: Array.isArray(prev.requestedTests) ? [...prev.requestedTests] : [],
    dueAt: prev.dueAt || '',
    notes: ''
  };
  state.bulkRowwise.push(row);
  renderBulkRowwiseList();
  updateBulkRowwiseCount();
  // Focus the first field of the new row
  setTimeout(() => {
    const el = document.querySelector(`[data-brw-id="${row.id}"] input[name="clientName"]`);
    el?.focus();
  }, 50);
}
function removeBulkRowwiseRow(id) {
  state.bulkRowwise = (state.bulkRowwise || []).filter(r => r.id !== id);
  if (!state.bulkRowwise.length) addBulkRowwiseRow();
  else { renderBulkRowwiseList(); updateBulkRowwiseCount(); }
}
function updateBulkRowwiseCount() {
  const n = (state.bulkRowwise || []).length;
  const btn = $('#createBulkSamples .btn-label');
  if (btn) btn.textContent = `Create ${n} sample${n === 1 ? '' : 's'}`;
  const countEl = $('#bulkRowwiseCount');
  if (countEl) countEl.textContent = `${n} row${n === 1 ? '' : 's'}`;
}
function renderBulkRowwiseList() {
  const list = $('#bulkRowwiseList');
  if (!list) return;
  list.innerHTML = '';
  const rows = state.bulkRowwise || [];
  const sourceTypes = ['Drinking Water','Ground Water','Surface Water','Wastewater','Industrial Effluent','Other'];
  const testOptions = [...new Set([
    ...(state.tests || []).map(t => t.name),
    ...Object.values(PROJECT_PANELS || {}).flat().map(p => (p && typeof p === 'object' ? p.name : p))
  ])].filter(x => typeof x === 'string' && x).sort();
  const analystOptions = allAnalystNames();
  rows.forEach((row, idx) => {
    const card = h('div', { class: 'brw-row', 'data-brw-id': row.id });
    const head = h('div', { class: 'brw-row-head' },
      h('span', { class: 'brw-row-index mono' }, `#${idx + 1}`),
      h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onclick: () => removeBulkRowwiseRow(row.id) }, h('span', { class: 'btn-label' }, '× Remove'))
    );
    card.appendChild(head);
    const grid = h('div', { class: 'brw-grid' });
    // Project
    grid.appendChild(brwField('Project / client', textInput(row, 'clientName', { placeholder: 'e.g. KSPCB — Phase 2' })));
    // Source
    grid.appendChild(brwField('Source type', selectInput(row, 'sourceType', sourceTypes)));
    // Site
    grid.appendChild(brwField('Site', textInput(row, 'collectionSite', { placeholder: 'e.g. Borewell 1' })));
    // Brought by
    grid.appendChild(brwField('Brought by', textInput(row, 'collector', { placeholder: 'Collector name' })));
    // Storage
    const storageOptions = [{ value: '', label: 'Not stored yet' }, ...state.storageLocations.map(l => ({ value: l.id, label: l.name + (l.isFull ? ' — FULL' : '') }))];
    grid.appendChild(brwField('Storage', selectInput(row, 'storageLocationId', storageOptions)));
    // Analysts — chip-style compact picker
    grid.appendChild(brwField('Analysts (pick 2)', brwAnalystPicker(row, analystOptions)));
    // Tests — chip-style compact picker
    grid.appendChild(brwField('Tests', brwTestPicker(row, testOptions)));
    // Due at
    grid.appendChild(brwField('Target completion', dateInput(row, 'dueAt')));
    // Notes (full width)
    const notesField = brwField('Notes', textInput(row, 'notes', { placeholder: 'Optional context' }));
    notesField.classList.add('brw-field-wide');
    grid.appendChild(notesField);
    card.appendChild(grid);
    list.appendChild(card);
  });
  function brwField(label, control) {
    return h('div', { class: 'brw-field' },
      h('label', { class: 'field-label' }, label),
      control
    );
  }
  function textInput(r, key, opts = {}) {
    return h('input', { class: 'input input-sm', type: 'text', name: key, value: r[key] || '', placeholder: opts.placeholder || '',
      oninput: e => { r[key] = e.target.value; }
    });
  }
  function dateInput(r, key) {
    return h('input', { class: 'input input-sm', type: 'datetime-local', name: key, value: r[key] ? toDateTimeLocal(r[key]) : '',
      onchange: e => { r[key] = e.target.value ? new Date(e.target.value).toISOString() : ''; }
    });
  }
  function selectInput(r, key, options) {
    const sel = h('select', { class: 'select select-sm', name: key, onchange: e => { r[key] = e.target.value; } });
    const opts = options.map(o => typeof o === 'string' ? { value: o, label: o } : o);
    opts.forEach(o => sel.appendChild(h('option', { value: o.value, selected: o.value === r[key] ? true : null }, o.label)));
    return sel;
  }
  function brwAnalystPicker(r, names) {
    const wrap = h('div', { class: 'brw-chip-picker' });
    const render = () => {
      wrap.innerHTML = '';
      const picked = (r.assignedTo || '').split(',').map(x => x.trim()).filter(Boolean);
      picked.forEach(n => {
        const chip = h('span', { class: 'chip chip-role' }, n,
          h('button', { class: 'chip-x', type: 'button', onclick: () => {
            r.assignedTo = picked.filter(x => x !== n).join(', ');
            render();
          } }, '×'));
        wrap.appendChild(chip);
      });
      if (picked.length < 2) {
        const sel = h('select', { class: 'select select-sm', name: 'addAnalyst', 'aria-label': 'Add analyst' });
        sel.appendChild(h('option', { value: '' }, '+ Add'));
        names.filter(n => !picked.includes(n)).forEach(n => sel.appendChild(h('option', { value: n }, n)));
        sel.onchange = () => { if (!sel.value) return; picked.push(sel.value); r.assignedTo = picked.join(', '); render(); };
        wrap.appendChild(sel);
      }
    };
    render();
    return wrap;
  }
  function brwTestPicker(r, options) {
    const wrap = h('div', { class: 'brw-chip-picker' });
    const render = () => {
      wrap.innerHTML = '';
      (r.requestedTests || []).forEach(t => {
        wrap.appendChild(h('span', { class: 'chip chip-test' }, t,
          h('button', { class: 'chip-x', type: 'button', onclick: () => {
            r.requestedTests = r.requestedTests.filter(x => x !== t); render();
          } }, '×')));
      });
      const sel = h('select', { class: 'select select-sm', name: 'addTest', 'aria-label': 'Add requested test' });
      sel.appendChild(h('option', { value: '' }, '+ Add test'));
      options.filter(o => !(r.requestedTests || []).includes(o)).forEach(o => sel.appendChild(h('option', { value: o }, o)));
      sel.onchange = () => { if (!sel.value) return; r.requestedTests = [...(r.requestedTests || []), sel.value]; render(); };
      wrap.appendChild(sel);
    };
    render();
    return wrap;
  }
}
function collectBulkRowwiseRows() {
  return (state.bulkRowwise || []).map(r => ({
    clientName: r.clientName,
    sourceType: r.sourceType,
    collectionSite: r.collectionSite,
    collector: r.collector,
    storageLocationId: r.storageLocationId,
    assignedTo: r.assignedTo,
    requestedTests: r.requestedTests || [],
    dueAt: r.dueAt || '',
    notes: r.notes || ''
  }));
}
function validateBulkRowwise(rows) {
  const issues = [];
  rows.forEach((row, i) => {
    const n = i + 1;
    if (!row.clientName?.trim()) issues.push(`Row ${n}: Project is required`);
    if (!row.collector?.trim()) issues.push(`Row ${n}: Brought-by is required`);
    if (!row.requestedTests?.length) issues.push(`Row ${n}: pick at least one test`);
    const analysts = (row.assignedTo || '').split(',').map(x => x.trim()).filter(Boolean);
    if (analysts.length > 2) issues.push(`Row ${n}: only 2 analysts allowed, has ${analysts.length}`);
  });
  return issues;
}
function renderBulkRowwiseErrors(issues) {
  const out = $('#bulkRowwiseErrors');
  out.innerHTML = '';
  if (!issues.length) return;
  const list = h('ul', { class: 'bulk-validation-list' });
  issues.forEach(m => list.appendChild(h('li', null, m)));
  out.appendChild(list);
}
  function renderBulkResult(created = [], errors = []) {
  const out = $('#bulkResult');
  out.innerHTML = '';
  out.appendChild(h('div', { class: 'row-between' },
    h('strong', null, `${created.length} samples created`),
    created.length ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => {
      const ids = created.map(s => s.id).join(',');
      window.open(apiUrl(`/api/samples/bulk-tube-qr-labels?ids=${encodeURIComponent(ids)}&token=${encodeURIComponent(state.token)}`), '_blank');
    } }, h('span',{class:'btn-label'},'Print QR labels')) : null
  ));
  if (errors.length) {
    out.appendChild(h('div', { class: 'form-error-banner' }, `${errors.length} row${errors.length === 1 ? '' : 's'} need correction: ` + errors.map(x => `Row ${x.row}: ${x.error}`).join('; ')));
  }
  if (created.length) out.appendChild(h('div', { class: 'card-grid' }, ...created.map(sampleCard)));
}

/* ---------------------------------------------------------------------- */
/* Dialog close bindings                                                  */
/* ---------------------------------------------------------------------- */
document.addEventListener('click', e => {
  const b = e.target.closest('[data-close-dialog]'); if (!b) return;
  const dlg = document.getElementById(b.dataset.closeDialog);
  if (dlg) dlg.close();
});

/* ---------------------------------------------------------------------- */
/* Auth handlers                                                          */
/* ---------------------------------------------------------------------- */
$('#loginForm').onsubmit = safe(async e => {
  e.preventDefault();
  const f = e.target;
  const body = Object.fromEntries(new FormData(f));
  const remember = Boolean(body.rememberMe);
  body.rememberMe = remember;
  const data = await api('/api/login', { method: 'POST', body: JSON.stringify(body) });
  state.token = data.token;
  // Token ALWAYS goes to sessionStorage — it dies when the browser closes
  // so the user lands on the login page next time they open it. Remember
  // Me only remembers the email so the field is pre-filled; the browser's
  // own password manager handles the password itself.
  sessionStorage.setItem('plasma-lab-token', state.token);
  localStorage.removeItem('plasma-lab-token'); // wipe any legacy persisted token
  if (remember) {
    localStorage.setItem('plasma-lab-remember-email', f.elements.email.value.trim());
  } else {
    localStorage.removeItem('plasma-lab-remember-email');
  }
  await enterApp();
  notify({ type: 'success', title: 'Signed in' });
});

$('#sendEmailOtp').onclick = safe(async () => {
  const f = $('#signupForm');
  const checks = await validateSignupFields();
  if (checks.email && (!checks.email.valid || !checks.email.available)) throw new Error(checks.email.message || 'Enter a valid email');
  const data = await api('/api/signup/email/start', { method: 'POST', body: JSON.stringify({
    name: f.elements.name.value.trim(), email: f.elements.email.value.trim()
  }) });
  state.pendingSignupId = data.pendingId;
  $('#emailOtpBox').classList.remove('hidden');
  setTimeout(() => $('#emailOtpInput')?.focus(), 100);
  notify({ type: 'success', title: 'Email OTP sent', description: 'Check the inbox for the 6-digit code.' });
});
$('#verifyEmailOtp').onclick = safe(async () => {
  await api('/api/signup/email/verify', { method: 'POST', body: JSON.stringify({
    pendingId: state.pendingSignupId, emailOtp: $('#emailOtpInput').value
  }) });
  setSignupStep('phone');
  setTimeout(() => $('#signupPhone')?.focus(), 100);
  notify({ type: 'success', title: 'Email verified' });
});
$('#resendEmailOtp').onclick = safe(async () => {
  if (!state.pendingSignupId) throw new Error('Enter email and click Send OTP first');
  await api('/api/signup/resend', { method: 'POST', body: JSON.stringify({ pendingId: state.pendingSignupId, channel: 'email' }) });
  notify({ type: 'success', title: 'OTP resent' });
});
$('#savePhone').onclick = safe(async () => {
  const f = $('#signupForm');
  const checks = await validateSignupFields();
  if (checks.phone && (!checks.phone.valid || !checks.phone.available)) throw new Error(checks.phone.message || 'Enter a valid phone number');
  await api('/api/signup/phone/save', { method: 'POST', body: JSON.stringify({
    pendingId: state.pendingSignupId,
    countryCode: f.elements.countryCode.value,
    phone: f.elements.phone.value.trim()
  }) });
  setSignupStep('password');
  setTimeout(() => $('#signupPassword')?.focus(), 100);
  notify({ type: 'success', title: 'Phone saved' });
});
$('#signupForm').onsubmit = safe(async e => {
  e.preventDefault();
  if (!validatePasswordFields()) throw new Error('Check the password fields');
  const f = e.target;
  const body = {
    pendingId: state.pendingSignupId,
    password: f.elements.password.value,
    confirmPassword: f.elements.confirmPassword.value
  };
  const data = await api('/api/signup/complete', { method: 'POST', body: JSON.stringify(body) });
  f.reset();
  state.pendingSignupId = '';
  showSlide('login');
  $('#loginEmail').value = data.user.email;
  // New signups need admin approval before they can sign in. The very
  // first-ever user of a fresh deployment auto-approves as admin.
  if (data.approvalStatus === 'approved' && data.token) {
    // First user path — server returned a token, log them straight in.
    state.token = data.token;
    sessionStorage.setItem('plasma-lab-token', data.token);
    await enterApp();
    notify({ type: 'success', title: 'Account created', description: 'Signed in as first admin.' });
  } else {
    notify({
      type: 'info',
      title: 'Awaiting admin approval',
      description: 'Your account was created. An admin needs to approve it before you can sign in. You\'ll get access as soon as they do.'
    });
  }
});
$('#resetStartForm').onsubmit = safe(async e => {
  e.preventDefault();
  const data = await api('/api/password-reset/start', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(e.target))) });
  state.resetId = data.resetId;
  showSlide('resetConfirm');
  setTimeout(() => $('#resetOtpInput')?.focus(), 100);
  notify({ type: 'success', title: 'Reset OTP sent' });
});
$('#resetConfirmForm').onsubmit = safe(async e => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target));
  body.resetId = state.resetId;
  await api('/api/password-reset/confirm', { method: 'POST', body: JSON.stringify(body) });
  e.target.reset();
  showSlide('login');
  notify({ type: 'success', title: 'Password updated', description: 'Sign in with your new password.' });
});

// Live signup validation
['email','phone','countryCode'].forEach(name => {
  const el = $('#signupForm')?.elements[name];
  el?.addEventListener('input', scheduleSignupValidation);
  el?.addEventListener('change', scheduleSignupValidation);
});
['password','confirmPassword'].forEach(name => {
  const el = $('#signupForm')?.elements[name];
  el?.addEventListener('input', validatePasswordFields);
});

// Auth navigation links
document.addEventListener('click', e => {
  const a = e.target.closest('[data-auth]'); if (!a) return;
  e.preventDefault();
  showSlide(a.dataset.auth);
});

// Password toggles
document.addEventListener('click', e => {
  const b = e.target.closest('[data-toggle-password]'); if (!b) return;
  const input = b.closest('.password-field')?.querySelector('input'); if (!input) return;
  const hide = input.type === 'text';
  input.type = hide ? 'password' : 'text';
  b.setAttribute('aria-label', hide ? 'Show password' : 'Hide password');
});

// Header buttons
$('#logoutBtn').onclick = async () => {
  stopScanner();
  // Fire the server-side sign-out so this user's session_version bumps and
  // every token signed under the previous version is revoked.
  try { await api('/api/sign-out', { method: 'POST' }); } catch {}
  clearSession();
  showAuth();
  notify({ type: 'info', title: 'Signed out' });
};
$('#syncBtn').onclick = safe(async () => { const b = $('#syncBtn'); b.dataset.state = 'syncing'; try { await load(); b.dataset.state = 'live'; notify({ type: 'success', title: 'Synced' }); } catch (e) { b.dataset.state = 'failed'; throw e; } });
$('#backupBtn').onclick = safe(async () => {
  const res = await fetch(apiUrl('/api/backup'), { headers: { Authorization: 'Bearer ' + state.token } });
  if (!res.ok) throw new Error('Backup failed');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `plasma-lab-backup-${new Date().toISOString().slice(0,10)}.json`; a.click();
  URL.revokeObjectURL(url);
  notify({ type: 'success', title: 'Backup downloaded' });
});

// Remember me — pre-fills the email (and ticks the checkbox so it stays
// on). Password is NOT stored here; the browser's native password manager
// handles that via the input's autocomplete="current-password" hint.
const rememberedEmail = localStorage.getItem('plasma-lab-remember-email');
if (rememberedEmail) {
  $('#loginEmail').value = rememberedEmail;
  $('#loginForm').elements.rememberMe.checked = true;
  // Focus password so browser's password manager offers to fill it
  setTimeout(() => $('#loginForm').elements.password?.focus(), 100);
}

// Boot
if (state.token) {
  enterApp().catch(() => { clearSession(); showAuth(); });
} else {
  showAuth();
}

window.addEventListener('unhandledrejection', evt => {
  notify({ type: 'error', title: 'Unexpected error', description: evt.reason?.message || 'Something went wrong' });
});

// Debug handle intentionally removed: exposing the live API client + bearer token
// on window makes it trivial for any extension to act as the signed-in user.

