// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 CalcPlex. Part of nspirelink: https://github.com/calcplex/nspirelink
//
// Send to calculator on the TI-Nspire games and math pages, in the Evo
// pages' UI (send-ui.mjs): the connect panel (.evo-conn, written into the
// page by the build in the words painted here first), and on every card the
// Evo game page's split button: Send to calculator, its arrow offering
// Download and Delete from calculator; while the calculator has the game,
// Delete (red), its arrow offering Send again and Download. Messages go in
// the card's .evo-status box, as on the Evo hub.
//
// On a hub the panel sits above the cards and has a Connect button. On a
// single game or program page (data-ns-page="leaf") the panel, the one card
// and its messages share the Evo game page's box (.evo-sendbox), and there
// is no Connect button: Send to calculator connects, as on the Evo page.
//
// Only the transport and the words are the Nspire's: the link is WebUSB
// (nspirelink.mjs), the game goes into My Documents, and a game whose
// licence wants its notice in every copy is sent with a small notice
// document beside it (taken out of the same .zip the Download button gives,
// so the game bytes never travel without it).
//
// The script tag carries data-ns-games, the URL of the games list:
// [{ file, label, url, size, sha256, zip?, notice? }], every file the hub
// lists (a page under a hub reads the hub's list). data-ns-kind="programs"
// marks the math hub and its pages.

import { LINK_LOST, CX2_PRODUCT_ID, PRODUCT_IDS, NspireLink } from '../nspirelink.mjs';
import {
  openLink, relink, isFree, readCalculator, sendGame, deleteGame, sendText, deleteText, failReason, failText, failDetail, platformOf,
  connectParams, calcLine,
} from './sendgame.mjs';
import { makeOneSplit, showIn, showBusy, watchMenus } from './send-ui.mjs';
import { IN_OTHER_TAB, TAB_BUSY_TEXT, tabLink } from './tablink.mjs';

const TAG = document.querySelector('script[src*="/nspire-send.mjs"]');
const CFG = TAG?.dataset ?? {};
const PREVIEW = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
// ?win=1 previews the Windows wording on localhost.
const PLATFORM = PREVIEW && /[?&]win=1\b/.test(location.search) ? 'windows' : platformOf(navigator);

const LEAF = CFG.nsPage === 'leaf';
const PROGRAMS = CFG.nsKind === 'programs';
// FIRST-BEGIN
// Connect first (data-ns-first on a hub's tag): every card keeps its own
// Download button until a calculator is connected, and only then shows Send
// to calculator, with Download under its arrow. The panel is the one way to
// connect. A failure says what to do in the panel's own colours, and the
// cards stay on Download.
const FIRST = !LEAF && CFG.nsFirst !== undefined;
// FIRST-END

// The words the site's build writes into the panel, so the first paint here
// changes nothing.
const PANEL_ON = LEAF ? 'Plug in your TI-Nspire, turn it on, and click Send to calculator.'
  : PROGRAMS ? 'Plug in your TI-Nspire, turn it on, and click Connect to send programs.'
    : 'Plug in your TI-Nspire, turn it on, and click Connect to send games.';
const WIN_HINT = 'On Windows this works with the CX II. For an original CX, use TI\'s TI-Nspire software.';

const panel = document.getElementById('ns-conn');
const cards = [];
let games = [];
let link = null;
let calc = null;
let busy = false;
let connecting = false; // a connect or a return nobody clicked for
let parked = '';        // another tab of the site has the calculator
let used = false;       // Connect was clicked here: the page may connect on its own again
let held = null;        // something else has the calculator (heldNow below)
let looking = null;     // a look whether it still does; a click waits for it

function track(event, params) {
  try {
    if (PREVIEW) console.info('[not sent: preview]', event, params);
    else if (typeof window.gtag === 'function') window.gtag('event', event, params);
  } catch { /* analytics never breaks the page */ }
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const reasonOf = (e, productId = link?.device?.productId) =>
  (e?.code === 'TAB_BUSY' ? 'tab_busy' : failReason(e, { platform: PLATFORM, productId }));

// On Windows a calculator opened a second time may not answer until it is
// plugged in again, so there only a click opens or closes it.
const ONLY_CLICKS = PLATFORM === 'windows';

// The calculator among the site's tabs, and let go while this one is hidden
// with nothing running.
const handoff = tabLink({
  name: 'nspire-usb',
  link: () => link,
  forget,
  busy: () => busy,
  parked: () => parked,
  park: who => { parked = who; held = null; paint(who ? 'elsewhere' : 'idle'); },
  waiting: on => { connecting = on; changed(); },
  connect: async () => { if ((await NspireLink.granted()).length) await connect({ quiet: true }); },
  refresh: () => (used && !ONLY_CLICKS && !held?.look ? handoff.look() : undefined),
  keep: ONLY_CLICKS,
  open: reopen,
  moved: l => { link = l; },
  list: async () => reread,
  listed: now => { calc = now; mark(); paint('ok'); },
  held: e => reasonOf(e) === 'busy_elsewhere',
  lost: e => paint('fail', { reason: reasonOf(e) }),
  report: (outcome, e) => track('nspire_link_back', { outcome, ...(e ? { reason: reasonOf(e) } : {}) }),
  changed,
});

// A return opens the calculator and reads it; one that does not answer is
// tried once more on a new link, as a send is.
let reread = null;
async function reopen(l, again = true) {
  let next = null;
  try {
    next = await openLink({ device: l.device });
    reread = await readCalculator(next, games);
    return next;
  } catch (e) {
    await next?.close();
    if (!again || link !== l || reasonOf(e) === 'busy_elsewhere') throw e;
    return reopen(l, false);
  }
}

// ---------------------------------------------------------------------------
// Something else has the calculator: another site's page, or a program. The
// page looks now and then whether it was let go, and then connects by itself.
// How it ended is counted once, nspire_held:
//   outcome  by_itself (the page saw it let go), click (a Connect that was not
//            refused), again (refused after it was plugged back in), left
//   detail   where the student was meanwhile (here, another window, another tab
//            or a window over this one, or replugged) and for how long
//   reason   when it was let go and the connect still failed

const LOOK_MS = 2000;
const LOOK_FOR_MS = 5 * 60 * 1000;

function heldNow() {
  const was = held;
  if (was?.unplugged) heldOver('again');
  held = { since: was?.since ?? Date.now(), away: was?.away ?? 'here', still: !!(was?.still || was?.unplugged), unplugged: false, look: true };
  lookOut(held);
}

function heldOver(outcome, reason) {
  const s = ((held.freed || Date.now()) - held.since) / 1000;
  const long = s < 5 ? 'under 5 s' : s < 30 ? 'under 30 s' : s < 120 ? 'under 2 min' : 'over 2 min';
  track('nspire_held', { outcome, detail: `${held.unplugged ? 'replugged' : held.away} ${long}`, ...(reason ? { reason } : {}) });
  held = null;
}

async function lookOut(h) {
  for (const end = Date.now() + LOOK_FOR_MS; Date.now() < end;) {
    await new Promise(resolve => setTimeout(resolve, LOOK_MS));
    if (held !== h || !h.look) return;
    if (document.hidden || busy || connecting) continue;
    const [device] = await NspireLink.granted();
    if (!device || held !== h || busy || connecting) continue;
    looking = isFree(device);
    h.freed = (await looking) ? Date.now() : 0;
    looking = null;
    if (h.freed && held === h) await handoff.look();
  }
  h.look = false;
}

function watchHeld() {
  const away = where => { if (held && !busy && held.away !== 'tab') held.away = where; };
  window.addEventListener('blur', () => away('window'));
  document.addEventListener('visibilitychange', () => { if (document.hidden) away('tab'); });
  window.addEventListener('pagehide', () => { if (held) heldOver('left'); });
  // A student who takes the file has TI's software to send it with.
  document.addEventListener('click', e => { if (held && e.target.closest('a[href^="/downloads/nspire/"]')) held.look = false; });
}

function mark() {
  for (const c of cards) c.there = calc?.onCalc.get(c.game.file) ?? null;
}

function forget() {
  link = null;
  calc = null;
  mark();
}

function changed() {
  handoff.tell();
  for (const c of cards) c.paint();
  const go = panel.querySelector('.ns-conn-go');
  if (go) go.disabled = busy || connecting;
  // A page's one card: the panel says whether the calculator has it.
  if (LEAF && link && calc && !busy) paint('ok');
}

// A page has no Connect button: its Send to calculator connects.
const ownButton = text => (LEAF ? text.replace(/\b([Cc])lick Connect\b/g, '$1lick Send to calculator') : text);
const failWords = reason => ownButton(reason === 'tab_busy' ? TAB_BUSY_TEXT : failText(reason, PLATFORM));

// ---------------------------------------------------------------------------
// The panel (the Evo hub's .evo-conn: blue, green when connected, amber on a
// failure)

function paint(state, extra = {}) {
  const on = panel.querySelector('.ns-on');
  const pickHint = panel.querySelector('.ce-hint');
  if (pickHint) pickHint.hidden = ['ok', 'fail', 'elsewhere'].includes(state);
  const goButton = (label = 'Connect your calculator', disabled = false) =>
    `<button type="button" class="btn ns-conn-go"${disabled ? ' disabled' : ''}>${label}</button>`;
  // Shown on Windows only (<html class="ns-onwin">, set in <head>).
  const hint = `<p class="ns-sub ns-winhint">${WIN_HINT}</p>`;
// FIRST-BEGIN
  if (FIRST && state === 'fail') {
    panel.className = 'evo-conn';
    on.innerHTML = `<p class="msg">${esc(failWords(extra.reason))}</p>${goButton()}`;
    on.querySelector('.ns-conn-go').addEventListener('click', () => { connect(); });
    return;
  }
// FIRST-END
  panel.className = 'evo-conn' + (state === 'ok' ? ' ok' : state === 'fail' ? ' warn' : '');
  if (state === 'idle') {
    on.innerHTML = `<p class="msg">${PANEL_ON}</p>${LEAF ? '' : goButton()}${hint}`;
  } else if (state === 'elsewhere') {
    on.innerHTML = `<p class="msg">${ownButton(IN_OTHER_TAB)}</p>${LEAF ? '' : goButton()}`;
  } else if (state === 'connecting') {
    on.innerHTML = LEAF ? '<p class="msg">Select your calculator in the popup…</p>'
      : `<p class="msg">${PANEL_ON}</p>${goButton('Select your calculator in the popup…', true)}`;
  } else if (state === 'ok') {
    let more = '';
    const one = LEAF ? cards[0] : null;
    const next = !LEAF ? `Click Send to calculator on any ${PROGRAMS ? 'program' : 'game'} below.`
      : one?.there?.ours ? `${esc(one.game.label)} is already on it.` : 'Click Send to calculator below.';
    on.innerHTML = `<p class="msg"><strong>Calculator connected.</strong> ${esc(calcLine(calc.info))} ${next}</p>` + more;
  } else if (state === 'fail') {
    on.innerHTML = `<p class="msg">${esc(failWords(extra.reason))}</p>${LEAF ? '' : goButton('Try again')}`;
  }
  on.querySelector('.ns-conn-go')?.addEventListener('click', () => { connect(); });
}

async function dropLink() {
  const l = link;
  forget();
  changed();
  try { await l?.close(); } catch { /* already gone */ }
}

/**
 * Connect, read the calculator, mark the cards. Resolves true when connected.
 * `quiet` is a connect nobody clicked for: it says nothing when it fails.
 */
async function connect({ quiet = false } = {}) {
  if (busy || (connecting && !quiet)) return false;
  if (link && !handoff.asleep()) return true;
  if (!quiet) {
    busy = used = true;
    parked = '';
    changed();
  }
  try {
    if (!quiet) await looking;
    if (handoff.asleep()) {
      await handoff.wake();
      return !!link;
    }
    if (!quiet) {
      paint('connecting');
      if ((await handoff.claim()) === 'busy') throw Object.assign(new Error(TAB_BUSY_TEXT), { code: 'TAB_BUSY' });
    }
    const l = await openLink();
    if (parked) {
      await l.close();
      return false;
    }
    link = l;
    const now = await readCalculator(l, games);
    if (link !== l) return false;
    calc = now;
    mark();
    paint('ok');
    const mended = ['noHandshake', 'repeatDropped', 'badMessage'].filter(k => link.anomalies[k]).join(' ');
    track('nspire_connect', { ...connectParams(calc), ...(mended ? { detail: mended } : {}) });
    if (held) heldOver(quiet ? 'by_itself' : 'click');
    return true;
  } catch (e) {
    const productId = e?.productId ?? link?.device?.productId;
    const reason = reasonOf(e, productId);
    handoff.failed(e);
    if (quiet) {
      await dropLink();
      if (held && !held.unplugged && reason !== 'busy_elsewhere') {
        heldOver('by_itself', reason);
        paint('fail', { reason });
      }
      return false;
    }
    track('nspire_connect_fail', { reason, ...(productId ? { model: productId === CX2_PRODUCT_ID ? 'cx2' : 'cx' } : {}), ...(e?.code ? { code: e.code } : {}), ...(failDetail(e) ? { detail: failDetail(e) } : {}) });
    await dropLink();
    if (reason === 'busy_elsewhere') heldNow();
    else if (held && !['cancelled', 'tab_busy'].includes(reason)) heldOver('click', reason);
    paint('fail', { reason: reason === 'busy_elsewhere' && held.still ? 'still_held' : reason });
    return false;
  } finally {
    if (!quiet) busy = false;
    changed();
  }
}

// ---------------------------------------------------------------------------
// Getting the bytes: a .tns as served, or the game and nothing else out of
// its .zip (the zip the Download button gives; the notice document is served
// on its own, it is ours)

async function fetchBytes(url) {
  const res = await fetch(url);
  if (!res.ok) throw Object.assign(new Error(`The download answered ${res.status}.`), { code: 'FETCH' });
  return new Uint8Array(await res.arrayBuffer());
}

async function unzipOne(zip, name) {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw Object.assign(new Error('not a zip'), { code: 'FETCH' });
  let p = v.getUint32(eocd + 16, true);
  const count = v.getUint16(eocd + 10, true);
  for (let n = 0; n < count; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true);
    const csize = v.getUint32(p + 20, true);
    const nlen = v.getUint16(p + 28, true), xlen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const entry = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nlen));
    if (entry === name) {
      const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
      const raw = zip.subarray(start, start + csize);
      if (method === 0) return raw.slice();
      if (method !== 8) break;
      const out = new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw')));
      return new Uint8Array(await out.arrayBuffer());
    }
    p += 46 + nlen + xlen + clen;
  }
  throw Object.assign(new Error(`${name} is not in the zip`), { code: 'FETCH' });
}

async function sha256(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** The game's bytes (and its notice's), checked against the list. */
async function gameBytes(game) {
  const got = await fetchBytes(game.url);
  const bytes = game.zip ? await unzipOne(got, game.file) : got;
  if (bytes.length !== game.size || (await sha256(bytes)) !== game.sha256) {
    throw Object.assign(new Error(`${game.file} is not the file this page lists.`), { code: 'FETCH' });
  }
  let notice = null;
  if (game.notice) {
    const nb = await fetchBytes(game.notice.url);
    if (nb.length !== game.notice.size || (await sha256(nb)) !== game.notice.sha256) {
      throw Object.assign(new Error(`${game.notice.file} is not the file this page lists.`), { code: 'FETCH' });
    }
    notice = { ...game.notice, bytes: nb };
  }
  return { bytes, notice };
}

// ---------------------------------------------------------------------------
// The cards

function mountCard(btn) {
  const game = games.find(g => g.file === btn.dataset.file);
  const row = btn.closest('.wp-block-media-text__content, .evo-sendbox');
  if (!game || !row) return;
  const dl = row.querySelector('.ns-dl a');
  const status = document.createElement('div');
  status.className = 'evo-status';
  status.setAttribute('role', 'status');
  row.append(status);
  const c = { game, there: null };
  status.addEventListener('click', e => {
    if (e.target.closest('.evo-close')) showIn(status, '', '');
    else if (e.target.closest('.ns-replace')) send(true);
  });

  async function linkFailed(e, op) {
    const reason = reasonOf(e);
    track(`nspire_${op}`, { game: game.file, result: 'fail', reason, ...(e?.code ? { code: e.code } : {}), ...(failDetail(e) ? { detail: failDetail(e) } : {}) });
    if (LINK_LOST.includes(e?.code) || !link?.opened) {
      await dropLink();
      paint('fail', { reason });
      // a page's box already says it, in the panel's line
      if (LEAF) return void showIn(status, '', '');
    }
    showIn(status, `<p>${esc(failWords(reason))}</p>`, 'bad');
  }

  async function send(replace = false) {
    if (busy || !(await connect())) return;
    busy = true;
    changed();
    try {
      showBusy(status, 'Getting the file…');
      const { bytes, notice } = await gameBytes(game);
      showBusy(status, 'Sending to your calculator… 0%');
      // Once bytes went over, a file of that name is what this send left there.
      let began = replace;
      const put = async () => sendGame(link, game, bytes, {
        info: await link.info(), replace: began, notice,
        onProgress: (sent, total) => {
          began = true;
          const pct = Math.floor(100 * sent / total);
          split.label(`Sending… ${pct}%`);
          showBusy(status, `Sending to your calculator… ${pct}%`);
        },
      });
      let relinked = false;
      const r = await put().catch(async e => {
        if (e?.code !== 'TIMEOUT') throw e;
        try { link = await relink(link); } catch { throw e; }
        relinked = true;
        return put();
      });
      track('nspire_send', { game: game.file, result: r.result, ...(replace ? { replace: 1 } : {}), ...(relinked ? { detail: 'relinked' } : {}) });
      if (r.result === 'sent') {
        c.there = { size: bytes.length, ours: true };
        showIn(status, `<p>${esc(sendText(game, r))}</p>`, 'ok');
      } else if (r.result === 'exists_different') {
        showIn(status, `<p>${esc(sendText(game, r))} <button type="button" class="evo-send-again ns-replace">Replace it</button></p>`, 'warn');
      } else {
        showIn(status, `<p>${esc(sendText(game, r))}</p>`, 'bad');
      }
    } catch (e) {
      if (e?.code === 'FETCH') {
        track('nspire_send', { game: game.file, result: 'fail', reason: 'fetch' });
        showIn(status, '<p>The file did not download. Check your connection and try again.</p>', 'bad');
      } else {
        await linkFailed(e, 'send');
      }
    } finally {
      busy = false;
      split.restore();
      changed();
    }
  }

  async function remove(via) {
    if (busy || !link || !(await connect())) return;
    busy = true;
    changed();
    try {
      split.label('Deleting…');
      showBusy(status, 'Deleting…');
      const r = await deleteGame(link, game);
      track('nspire_delete', { game: game.file, result: r.result, ...(via ? { from: via } : {}) });
      c.there = r.result === 'not_ours' ? c.there : null;
      showIn(status, `<p>${esc(deleteText(game, r))}</p>`, r.result === 'deleted' ? 'ok' : 'warn');
    } catch (e) {
      await linkFailed(e, 'delete');
    } finally {
      busy = false;
      split.restore();
      changed();
    }
  }

  // Delete from calculator in the menu, before the page has read the
  // calculator: connect first, then the same Delete.
  async function removeFirst() {
    if (busy || !(await connect())) return;
    if (c.there?.ours) return remove('menu');
    const r = c.there ? { result: 'not_ours' } : { result: 'not_there' };
    track('nspire_delete', { game: game.file, result: r.result, from: 'menu' });
    showIn(status, `<p>${esc(deleteText(game, r))}</p>`, 'warn');
  }

  const split = makeOneSplit({
    btn, label: game.label, dl,
    onSend: () => send(false), onDelete: () => remove(), onDeleteFirst: removeFirst,
  });
  c.paint = () => {
    split.setDelete(!!c.there?.ours, busy);
    split.setRemove(!link);
    split.setBusy(busy || connecting);
// FIRST-BEGIN
    if (FIRST) {
      const linked = !!(link && calc);
      btn.closest('.ns-send').classList.toggle('ns-wait', !linked);
      if (dl) (dl.closest('.wp-block-button') || dl).hidden = linked;
    }
// FIRST-END
  };
  cards.push(c);
}

async function mount() {
  const off = () => document.documentElement.classList.add('ns-nosend');
  if (!panel || document.documentElement.classList.contains('ns-nosend') || !CFG.nsGames) return;
  try {
    games = await (await fetch(CFG.nsGames)).json();
  } catch {
    off(); // no list, no Send: the Download buttons come back
    return;
  }
  if (PLATFORM === 'windows') document.documentElement.classList.add('ns-onwin');
  watchMenus();
  watchHeld();
  document.querySelectorAll('.ns-send-btn').forEach(mountCard);
  changed();
  paint('idle');
  navigator.usb?.addEventListener('disconnect', ev => {
    if (held && PRODUCT_IDS.includes(ev.device.productId)) Object.assign(held, { unplugged: true, look: false });
    // opening it again can make some calculators come back as a new device
    if (link && ev.device === link.device && !(handoff.asleep() && (busy || connecting))) {
      dropLink();
      paint('fail', { reason: 'disconnected' });
    }
  });
}

mount();
