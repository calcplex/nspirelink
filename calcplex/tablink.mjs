// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 CalcPlex. Part of celink: https://github.com/calcplex/celink
//
// One calculator among a site's tabs, and let go while nobody looks at the
// page. It knows no calculator: a page says how its link opens and closes and
// what an error means.

// How long a page whose tab is hidden keeps a calculator it is not using.
export const AWAY_MS = 500;

/**
 * Opens a link, trying again for a moment while something else holds the
 * calculator: another page lets it go soon after its tab is hidden (AWAY_MS),
 * and a program just closed takes a moment to end. held(err) says whether that
 * is why it did not open.
 */
export async function openHeld(link, { held, tries = 5, wait = AWAY_MS } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await link.open();
    } catch (err) {
      if (i >= tries || !held(err)) throw err;
    }
    await new Promise(resolve => setTimeout(resolve, wait));
  }
}

// What a Connect click says when another tab of the site is sending or
// deleting (tabHandoff below).
export const TAB_BUSY_TEXT = 'Your calculator is busy in another tab. Wait for it to finish there, then try again.';
// What a page says while another tab of the site has the calculator.
export const IN_OTHER_TAB = 'Your calculator is connected in another tab. Click Connect to use it here.';

/**
 * The calculator shared between this site's tabs. Only one tab can hold it,
 * so before a Connect click opens it, `claim()` asks the other tabs to let it
 * go, over a BroadcastChannel (which only reaches pages of the same origin).
 * A tab that is mid-job answers busy and keeps it; any other tab parks (no
 * connecting on its own while the other tab has it), and the one holding it
 * closes it and says so. The page says what it is through:
 *   holding()    it has the calculator open
 *   busy()       it is sending, deleting or otherwise mid-job
 *   release()    close the link (a promise); called only when holding
 *   park(who)    another tab, a 'page' or the 'installer', is taking it
 *   freed(who)   another tab let it go unasked, and no tab holds it now
 * held(on) tells the other tabs this one opened it or lost it; the page
 * calls it whenever that may have changed (it only sends on a change). An
 * installer that lost it waits for the calculator to start again, so to the
 * other tabs it keeps it until letGo(). letGo() says this tab is done with it
 * for now: any other tab may take it.
 * claim() resolves 'busy' when the holder is mid-job, else 'free', after the
 * holder's answer or `wait` ms, and at once when no other tab holds it (in
 * the first `settle` ms after load, once those had their moment).
 * othersHold() says whether another tab holds it, once the tabs that were
 * open at load had a moment to answer. alone(fn) runs fn, a connect nobody
 * clicked for, one tab at a time, and not while another tab holds the
 * calculator. Without BroadcastChannel every tab acts alone: claim() is
 * 'free' and othersHold() false.
 */
export function tabHandoff({ who = 'page', holding, busy, release, park = () => {}, freed = () => {}, name = 'ce-usb', wait = 500, settle = 100, Channel = globalThis.BroadcastChannel, locks = globalThis.navigator?.locks } = {}) {
  let ch = null;
  try { if (typeof Channel === 'function') ch = new Channel(name); } catch { ch = null; }
  if (!ch) {
    return { claim: async () => 'free', held() {}, letGo() {}, othersHold: async () => false, alone: fn => fn(), close() {} };
  }
  const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const others = new Set(); // tabs that said they hold it
  const pending = new Map(); // claim id -> { waitFor, finish }
  let mine = false, had = false, seq = 0; // mine: the other tabs count this one as the holder
  const post = m => { try { ch.postMessage({ ...m, from: id }); } catch { /* channel closed */ } };
  const answered = (req, from, value) => {
    const p = pending.get(req);
    if (!p) return;
    if (value === 'busy') p.finish('busy');
    else {
      p.waitFor.delete(from);
      if (!p.waitFor.size) p.finish('free');
    }
  };
  ch.onmessage = async ({ data: m }) => {
    if (!m || m.from === id) return;
    switch (m.t) {
      case 'who': if (mine) post({ t: 'hold' }); break;
      case 'hold': others.add(m.from); break;
      case 'free':
        others.delete(m.from);
        if (m.done && !others.size) freed(m.who === 'installer' ? 'installer' : 'page');
        break;
      case 'released': others.delete(m.from); if (m.to === id) answered(m.req, m.from, 'free'); break;
      case 'busy': if (m.to === id) answered(m.req, m.from, 'busy'); break;
      case 'release': {
        const has = holding();
        if (busy()) {
          if (has || mine) post({ t: 'busy', to: m.from, req: m.req });
          return;
        }
        others.add(m.from); // it is about to open it
        park(m.who === 'installer' ? 'installer' : 'page');
        if (has) await Promise.resolve(release()).catch(() => {});
        if (has || mine) {
          mine = had = false;
          post({ t: 'released', to: m.from, req: m.req });
        }
        break;
      }
      default: break;
    }
  };
  post({ t: 'who' });
  const moment = () => new Promise(resolve => setTimeout(resolve, settle));
  const settled = moment();
  return {
    async claim() {
      const req = `${id}:${++seq}`;
      await settled;
      const waitFor = new Set(others);
      // Posted with no await before pending.set, so no answer can come first.
      post({ t: 'release', who, req });
      const answer = !waitFor.size ? 'free' : await new Promise(resolve => {
        const finish = value => {
          clearTimeout(timer);
          pending.delete(req);
          resolve(value);
        };
        const timer = setTimeout(() => {
          for (const tab of waitFor) others.delete(tab); // no answer: a crashed tab holds nothing
          finish('free');
        }, wait);
        pending.set(req, { waitFor, finish });
      });
      if (answer === 'free') mine = true;
      else if (!mine) post({ t: 'free' });
      return answer;
    },
    held(on) {
      if (on) had = true;
      else if (had && who === 'installer') return;
      if (!!on === mine) return;
      mine = !!on;
      post({ t: mine ? 'hold' : 'free' });
    },
    letGo() {
      had = false;
      if (!mine) return;
      mine = false;
      post({ t: 'free', who, done: true });
    },
    async othersHold() {
      await settled;
      return others.size > 0;
    },
    async alone(fn) {
      await settled;
      const go = async () => { if (!others.size) await fn(); };
      if (!locks?.request) await go();
      else await locks.request(name, async () => {
        await go();
        await moment(); // this tab's word that it holds it reaches the others
      });
    },
    close() {
      for (const p of pending.values()) p.finish('free');
      try { ch.close(); } catch { /* already closed */ }
    },
  };
}

/**
 * A page's one link to the calculator, shared with the site's other tabs
 * (tabHandoff, whose methods it adds to) and closed while nobody looks at the
 * page: half a second after the tab is hidden with no job running, so another
 * site's page or TI Connect CE can open the calculator. The page keeps what it
 * shows, and the link opens again when the student comes back. The page
 * connects without a click when its tab is seen and no other tab has the
 * calculator: never while hidden or mid-job, and never two tabs at once.
 *   link()         its link, or null; forget() drops it and what it knew
 *   busy()         a job is running
 *   parked()       who took the calculator, as park(who) was told ('' clears it)
 *   waiting(on)    a connect nobody clicked for starts or ends
 *   connect()      that connect; look() goes through it, when allowed
 *   refresh()      the student is back and nothing is open: look() if a
 *                  calculator is there
 *   open(link)     open the closed link again: resolves to it, or to a new
 *                  link that takes its place, which the page gets as moved(link)
 *   list(link)     read the calculator again; listed(now) keeps the answer
 *   silent(err)    a listing that failed on a link that still works: the page
 *                  keeps what it knew
 *   held(err)      an open refused because something else has the calculator
 *   back()         after the link opened again
 *   lost(err)      it did not open again
 *   report(outcome, err)  for the page's analytics, how the return went: back
 *                  (err: a silent listing's), other_tab, or lost
 *   changed()      paint
 *   keep           true: hidden too, the page keeps its link until another tab
 *                  asks for it or the page is left, and then only a job opens it
 * The page calls tell() on every change, failed(err) after a connect failed,
 * and wake() before it uses a link that is asleep().
 */
export function tabLink({
  link, forget, busy, parked, park, waiting, connect, refresh, open, moved = () => {}, list, listed, silent = () => false, held,
  back = () => {}, lost = () => {}, report = () => {}, changed,
  keep = false, away = AWAY_MS, document = globalThis.document, window = globalThis.window, ...handoff
}) {
  let connecting = false, resting = null, closing = null, waking = null;
  let comeBack = false; // a connect to try when the student comes back
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const asleep = () => !!link() && resting === link();
  const wait = on => { connecting = on; waiting(on); };
  const cancelled = () => new Error('Another tab took the calculator.');

  const tab = tabHandoff({
    ...handoff,
    holding: () => !!link(),
    busy,
    park,
    release: async () => {
      const l = link();
      forget();
      await l.close().catch(() => {});
      changed();
    },
    freed: who => {
      if (link()) return;
      if (parked() === 'page' || parked() === who) park('');
      comeBack = true;
      seen();
    },
  });

  function rest({ leaving = false } = {}) {
    if (!link() || asleep() || busy() || connecting || !(leaving || (document.hidden && !keep))) return;
    resting = link();
    closing = resting.close().catch(() => {});
    tab.letGo();
  }

  // Opens the resting link again. What is on the calculator may have changed
  // meanwhile, so it is read again. One that is running a game does not
  // answer: the link is kept, with what the page knew.
  const wake = () => (waking ??= reopen(resting).finally(() => { waking = null; }));
  async function reopen(l) {
    let quiet, tried = false;
    try {
      await Promise.race([closing, pause(1000)]); // a page kept for Back may never hear that it closed
      // The tab the student came from lets go in a moment (AWAY_MS).
      for (const end = Date.now() + 4 * away; (await tab.othersHold()) && Date.now() < end;) await pause(away / 5);
      await tab.alone(async () => {
        tried = true;
        if (link() !== l) throw cancelled();
        const next = await open(l);
        if (next !== l) {
          if (link() !== l) {
            await next.close().catch(() => {});
            throw cancelled();
          }
          moved(next);
          resting = l = next;
        }
        const now = await list(l).catch(async err => {
          if (link() !== l || !silent(err)) throw err;
          quiet = err;
          if (!l.opened) await l.open();
        });
        if (link() !== l) throw cancelled();
        if (now) listed(now);
        resting = null;
        tab.held(true);
      });
      if (!tried) throw cancelled();
      report('back', quiet);
    } catch (err) {
      resting = null;
      await l.close().catch(() => {});
      if (link() !== l) return;
      forget();
      if (!tried) {
        park('page');
        report('other_tab');
        return;
      }
      failed(err);
      report('lost', err);
      lost(err);
    }
  }

  function failed(err) { comeBack = held(err); }

  async function seen() {
    if (document.hidden || busy() || connecting) return;
    if (asleep()) {
      if (keep) return;
      wait(true);
      await wake();
      wait(false);
      await back();
    } else if (!link() && (comeBack || parked() === 'page')) {
      if (parked() === 'page') {
        if (await tab.othersHold()) return;
        park('');
      }
      comeBack = false;
      await refresh();
    }
  }

  async function look() {
    const free = () => {
      if (document.hidden) comeBack = true;
      return !document.hidden && !link() && !busy() && !connecting && !parked();
    };
    if (!free()) return;
    await tab.alone(async () => {
      if (!free()) return;
      wait(true);
      try { await connect(); } catch { /* leaves the Connect button */ }
      wait(false);
    });
  }

  // A moment later, so a click that brought the window forward lands first.
  const cameBack = () => setTimeout(seen, 300);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) setTimeout(rest, away);
    else cameBack();
  });
  window.addEventListener('focus', cameBack);
  window.addEventListener('pagehide', () => {
    rest({ leaving: true });
    link()?.close().catch(() => {});
    tab.letGo();
  });

  return {
    ...tab, asleep, wake, look, failed,
    tell() {
      if (link() || !busy()) tab.held(!!link() && !asleep());
      if (document.hidden) setTimeout(rest, away);
    },
  };
}
