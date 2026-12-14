// Multi-Account Containers for Chrome and Edge — background service worker.
//
// Chrome gives extensions one cookie jar, so containers are built from three parts:
//
// 1. Ownership swap. For each site (registrable domain) one container "owns" the browser's
//    real cookies at a time. The other containers' cookies for that site wait in extension
//    storage. When you use a tab, its container claims the tab's sites: the current owner's
//    cookies are saved, removed, and the tab's container's saved cookies are put back.
//    Sites that sign in together (for example microsoftonline.com and office.com) swap as a group.
//
// 2. Header rules (declarativeNetRequest). Requests from a tab to a site its container does not
//    own go out with no Cookie header, and any Set-Cookie in the response is dropped. So a
//    background tab can never use or overwrite another container's login.
//
// 3. Storage namespacing (content/isolate.js). Each page learns its container from a
//    Server-Timing header added by a rule, and its localStorage, IndexedDB and
//    BroadcastChannel names get a per-container prefix.

import { siteOfUrl, hostnameOfUrl, expandSites } from './sites.js';

const NONE = 'none'; // normal tabs: no container
const MARKER = '__mac_ctr'; // cookie naming the site's current owner, read by isolate.js as a fallback
const STALE_STATUS = new Set([401, 440]);
const COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
const OLD_COLOR_NAMES = { teal: 'cyan' };

const DEBUG = false;
function debug(...args) {
  if (DEBUG) console.log('[containers]', ...args);
}

const DEFAULT_CONTAINERS = {
  personal: { name: 'Personal', color: 'blue' },
  work: { name: 'Work', color: 'orange' },
  banking: { name: 'Banking', color: 'green' },
  shopping: { name: 'Shopping', color: 'pink' },
};

// ---------------------------------------------------------------------------
// State
//
// local:   containers, owners {site: cid}, assignments {hostname: cid}, jar|<cid>|<site> cookie lists
// session: tabMap {tabId: cid}, tabSites {tabId: [site]}, stale {tabId: true}, ready
// memory:  transitioning sites, per-tab assignment times, per-site claim windows

let statePromise = null;

function loadState() {
  statePromise ||= (async () => {
    const local = await chrome.storage.local.get(['containers', 'owners', 'assignments']);
    const session = await chrome.storage.session.get(['tabMap', 'tabSites', 'stale', 'ready']);
    return {
      containers: local.containers || structuredClone(DEFAULT_CONTAINERS),
      owners: local.owners || {},
      assignments: local.assignments || {},
      tabMap: session.tabMap || {},
      tabSites: session.tabSites || {},
      stale: session.stale || {},
      ready: !!session.ready,
      transitioning: new Set(),
      assignedAt: {},
      claimWindows: {},
      renavigated: {},
    };
  })();
  return statePromise;
}

async function saveSession(s) {
  await chrome.storage.session.set({ tabMap: s.tabMap, tabSites: s.tabSites, stale: s.stale, ready: s.ready });
}

async function saveLocal(s) {
  await chrome.storage.local.set({ containers: s.containers, owners: s.owners, assignments: s.assignments });
}

// Every job that reads or changes ownership, tabs or rules runs one at a time.
let queue = Promise.resolve();
function serial(job) {
  const run = queue.then(job);
  queue = run.catch((e) => console.error('[containers]', e));
  return run;
}

async function ready() {
  const s = await loadState();
  if (!s.ready) await init(s);
  return s;
}

function containerOf(s, tabId) {
  const cid = s.tabMap[String(tabId)];
  return cid && s.containers[cid] ? cid : NONE;
}

function findContainerForGroup(s, group) {
  if (!group || !group.title) return null;
  const matches = Object.entries(s.containers).filter(([, c]) => c.name === group.title);
  const exact = matches.find(([, c]) => c.color === group.color);
  return (exact || matches[0] || [null])[0];
}

// ---------------------------------------------------------------------------
// Start-up: tab ids change across browser restarts, so rebuild tab→container from tab groups.

async function init(s) {
  // Upgrade data saved by the original extension.
  if (s.containers.default) delete s.containers.default;
  for (const c of Object.values(s.containers)) {
    c.color = OLD_COLOR_NAMES[c.color] || c.color;
    if (!COLORS.includes(c.color)) c.color = 'grey';
    delete c.icon;
  }
  await saveLocal(s);

  s.tabMap = {};
  s.tabSites = {};
  s.stale = {};
  const groups = new Map((await chrome.tabGroups.query({})).map((g) => [g.id, g]));
  for (const tab of await chrome.tabs.query({})) {
    if (tab.incognito) continue;
    const cid = findContainerForGroup(s, groups.get(tab.groupId));
    if (!cid) continue;
    s.tabMap[String(tab.id)] = cid;
    const site = siteOfUrl(tab.url || tab.pendingUrl || '');
    if (site) {
      s.tabSites[String(tab.id)] = [site];
      // It may have loaded before these rules existed; reload it when it is next used.
      if (!tab.discarded) s.stale[String(tab.id)] = true;
    }
  }
  s.ready = true;
  await saveSession(s);
  await syncRules(s);
  for (const tab of await chrome.tabs.query({ active: true })) await focusTab(s, tab.id);
}

// Session storage and session rules are cleared on browser start, install, update and reload,
// so ready() runs init() exactly once after each of those.
chrome.runtime.onInstalled.addListener(() => serial(ready));
chrome.runtime.onStartup.addListener(() => serial(ready));

// ---------------------------------------------------------------------------
// Header rules

const STRIP_COOKIES = {
  type: 'modifyHeaders',
  requestHeaders: [{ header: 'cookie', operation: 'remove' }],
  responseHeaders: [{ header: 'set-cookie', operation: 'remove' }],
};

function tagAction(cid) {
  return {
    type: 'modifyHeaders',
    responseHeaders: [{ header: 'server-timing', operation: 'append', value: `mac-ctr;desc="${cid}"` }],
  };
}

const BLOCK = { type: 'block' };
// Page loads go to a short "switching account" page instead of an error page; it swaps the
// sign-in for its tab and then continues to the original address (hold/hold.js).
const HOLD_FILTER = '^https?://.*$';
const HOLD = { type: 'redirect', redirect: { regexSubstitution: `chrome-extension://${chrome.runtime.id}/hold/hold.html#\\0` } };

async function syncRules(s) {
  const tabsByContainer = {};
  for (const [tid, cid] of Object.entries(s.tabMap)) {
    if (!s.containers[cid]) continue;
    (tabsByContainer[cid] ||= []).push(Number(tid));
  }
  const ownedBy = {};
  for (const [site, cid] of Object.entries(s.owners)) {
    if (!s.transitioning.has(site)) (ownedBy[cid] ||= []).push(site);
  }
  const transitioning = [...s.transitioning];

  // Header rules are not applied again when a request is redirected, so a page load that could
  // send the wrong cookies is blocked instead (block rules are checked on every redirect hop).
  // The worker then swaps the site to the tab's container and loads the page again.
  const rules = [];
  let id = 1;
  for (const [cid, tabIds] of Object.entries(tabsByContainer)) {
    const owned = ownedBy[cid] || [];
    const notOwned = owned.length ? { excludedRequestDomains: owned } : {};
    rules.push({ id: id++, priority: 1, condition: { tabIds, ...notOwned }, action: STRIP_COOKIES });
    rules.push({ id: id++, priority: 2, condition: { tabIds, resourceTypes: ['main_frame'], regexFilter: HOLD_FILTER, ...notOwned }, action: HOLD });
    // Frames: only block sites holding another container's sign-in, so ordinary embeds keep working.
    const others = [...new Set([...transitioning, ...Object.entries(ownedBy).filter(([c]) => c !== cid).flatMap(([, list]) => list)])];
    if (others.length) {
      rules.push({ id: id++, priority: 2, condition: { tabIds, resourceTypes: ['sub_frame'], requestDomains: others }, action: BLOCK });
    }
    rules.push({ id: id++, priority: 1, condition: { tabIds, resourceTypes: ['main_frame', 'sub_frame'] }, action: tagAction(cid) });
  }

  // Normal tabs: everything except container tabs and non-tab requests (service workers).
  const containerTabs = Object.values(tabsByContainer).flat();
  const excludedTabIds = [chrome.tabs.TAB_ID_NONE, ...containerTabs];
  const foreignSites = [...new Set([...Object.keys(s.owners), ...transitioning])];
  if (foreignSites.length) {
    rules.push({ id: id++, priority: 1, condition: { requestDomains: foreignSites, excludedTabIds }, action: STRIP_COOKIES });
    rules.push({ id: id++, priority: 2, condition: { requestDomains: foreignSites, excludedTabIds, resourceTypes: ['main_frame'], regexFilter: HOLD_FILTER }, action: HOLD });
    rules.push({ id: id++, priority: 2, condition: { requestDomains: foreignSites, excludedTabIds, resourceTypes: ['sub_frame'] }, action: BLOCK });
  }
  rules.push({ id: id++, priority: 1, condition: { excludedTabIds, resourceTypes: ['main_frame', 'sub_frame'] }, action: tagAction(NONE) });

  const old = await chrome.declarativeNetRequest.getSessionRules();
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: old.map((r) => r.id), addRules: rules });
}

// ---------------------------------------------------------------------------
// Cookie ownership swap

const jarKey = (cid, site) => `jar|${cid}|${site}`;

function cookieUrl(c) {
  return `http${c.secure ? 's' : ''}://${c.domain.replace(/^\./, '')}${c.path}`;
}

function slimCookie(c) {
  return {
    name: c.name, value: c.value, domain: c.domain, hostOnly: c.hostOnly, path: c.path,
    secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, session: c.session,
    expirationDate: c.expirationDate, storeId: c.storeId,
  };
}

async function setCookie(c) {
  if (!c.session && c.expirationDate && c.expirationDate * 1000 < Date.now()) return;
  const details = { url: cookieUrl(c), name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly, storeId: c.storeId };
  if (!c.hostOnly) details.domain = c.domain;
  if (c.sameSite && c.sameSite !== 'unspecified') details.sameSite = c.sameSite;
  if (!c.session && c.expirationDate) details.expirationDate = c.expirationDate;
  try {
    await chrome.cookies.set(details);
  } catch (e) {
    console.warn('[containers] could not restore cookie', c.name, c.domain, e.message);
  }
}

async function removeCookie(c) {
  try {
    await chrome.cookies.remove({ url: cookieUrl(c), name: c.name, storeId: c.storeId });
  } catch { /* already gone */ }
}

function isIpOrSingleLabel(site) {
  return !site.includes('.') || /^\d+(\.\d+){3}$/.test(site) || site.includes(':');
}

async function swapSite(s, site, cid) {
  const prev = s.owners[site] || NONE;
  const current = await chrome.cookies.getAll({ domain: site });
  const keep = current.filter((c) => c.name !== MARKER);
  if (prev === NONE || s.containers[prev]) {
    await chrome.storage.local.set({ [jarKey(prev, site)]: keep.map(slimCookie) });
  }
  await Promise.all(current.map(removeCookie));
  const saved = (await chrome.storage.local.get(jarKey(cid, site)))[jarKey(cid, site)] || [];
  await Promise.all(saved.map(setCookie));
  if (cid !== NONE) {
    // Tells pages which container's cookies are live (see content/isolate.js).
    const hostOnly = isIpOrSingleLabel(site);
    await setCookie({ name: MARKER, value: cid, domain: hostOnly ? site : `.${site}`, hostOnly, path: '/', secure: false, httpOnly: false, sameSite: 'lax', session: true });
  }
  if (cid === NONE) delete s.owners[site];
  else s.owners[site] = cid;
}

// Make `cid` the owner of `sites` (and the sites they sign in with). Returns true if anything moved.
async function claim(s, cid, sites) {
  const targets = expandSites(sites).filter((site) => (s.owners[site] || NONE) !== cid);
  if (!targets.length) return false;
  const start = Date.now();
  debug('claim', cid, targets.join(','));
  targets.forEach((site) => s.transitioning.add(site));
  await syncRules(s); // while swapping, nobody sends or receives cookies for these sites
  try {
    await Promise.all(targets.map((site) => swapSite(s, site, cid)));
  } finally {
    targets.forEach((site) => s.transitioning.delete(site));
    await chrome.storage.local.set({ owners: s.owners });
    await syncRules(s);
    const end = Date.now();
    targets.forEach((site) => { s.claimWindows[site] = { start, end }; });
  }
  return true;
}

// ---------------------------------------------------------------------------
// Tabs

async function groupTab(s, tabId, cid) {
  const c = s.containers[cid];
  if (!c) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.groupId !== -1) {
      const g = await chrome.tabGroups.get(tab.groupId);
      if (findContainerForGroup(s, g) === cid) return;
    }
    const groups = (await chrome.tabGroups.query({ windowId: tab.windowId })).filter((g) => findContainerForGroup(s, g) === cid);
    if (groups.length) {
      await chrome.tabs.group({ tabIds: [tabId], groupId: groups[0].id });
    } else {
      const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
      await chrome.tabGroups.update(groupId, { title: c.name, color: c.color });
    }
  } catch (e) {
    console.warn('[containers] grouping failed', e.message);
  }
}

async function assignTab(s, tabId, cid) {
  const tid = String(tabId);
  if (cid === NONE) delete s.tabMap[tid];
  else s.tabMap[tid] = cid;
  await saveSession(s);
  await syncRules(s);
  s.assignedAt[tid] = Date.now();
  if (cid !== NONE) await groupTab(s, tabId, cid);
}

async function openInContainer(s, cid, url, { windowId, index, active = true } = {}) {
  if (!url) {
    // New Tab page: nothing loads from the network until the user goes somewhere.
    const tab = await chrome.tabs.create({ active, windowId, index });
    await assignTab(s, tab.id, cid);
    return tab.id;
  }
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false, windowId, index });
  await assignTab(s, tab.id, cid);
  const site = siteOfUrl(url);
  if (site) {
    s.tabSites[String(tab.id)] = [site];
    await claim(s, cid, [site]);
    await saveSession(s);
  }
  await chrome.tabs.update(tab.id, { url, active });
  return tab.id;
}

async function reopenIn(s, tabId, cid, url) {
  const old = await chrome.tabs.get(tabId);
  const target = url || old.pendingUrl || old.url;
  await openInContainer(s, cid, target, { windowId: old.windowId, index: old.index + 1, active: old.active });
  await chrome.tabs.remove(tabId).catch(() => {});
}

// The user is looking at this tab: its container takes over the tab's sites.
async function focusTab(s, tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.incognito) return;
  debug('focus', tabId, containerOf(s, tabId), 'sites', JSON.stringify(s.tabSites[String(tabId)] || []), 'stale', !!s.stale[String(tabId)]);
  const tid = String(tabId);
  const cid = containerOf(s, tid);
  const sites = new Set(s.tabSites[tid] || []);
  const main = siteOfUrl(tab.url || tab.pendingUrl || '');
  if (main) sites.add(main);
  if (sites.size) await claim(s, cid, [...sites]);
  if (s.stale[tid]) {
    delete s.stale[tid];
    await saveSession(s);
    if (!tab.discarded) await chrome.tabs.reload(tabId).catch(() => {});
  }
}

chrome.tabs.onActivated.addListener(({ tabId }) => serial(async () => focusTab(await ready(), tabId)));

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  serial(async () => {
    const s = await ready();
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    if (tab) await focusTab(s, tab.id);
  });
});

// Links and pop-ups opened from a container tab stay in that container.
async function inheritContainer(s, tabId, openerTabId) {
  if (openerTabId === undefined || s.tabMap[String(tabId)]) return;
  const parent = containerOf(s, openerTabId);
  if (parent === NONE) return;
  debug('inherit', tabId, 'from', openerTabId, parent);
  await assignTab(s, tabId, parent);
  // Its first page load may have started before the tab joined the container.
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const url = tab && (tab.pendingUrl || tab.url);
  if (!tab || !siteOfUrl(url || '')) return;
  if (tab.active || isNewTab(String(tabId))) {
    await claim(s, parent, [siteOfUrl(url)]);
    if (!recentlyRenavigated(s, String(tabId), url)) await chrome.tabs.update(tabId, { url }).catch(() => {});
  } else {
    s.stale[String(tabId)] = true;
    await saveSession(s);
  }
}

const createdAt = {}; // tabId -> ms, set the moment a tab appears (before any queued work)
const isNewTab = (tid) => Date.now() - (createdAt[tid] || 0) < 15000;

chrome.tabs.onCreated.addListener((tab) => {
  createdAt[String(tab.id)] = Date.now();
  debug('created', tab.id, 'opener', tab.openerTabId);
  if (tab.incognito) return;
  serial(async () => {
    const s = await ready();
    // openerTabId is sometimes filled in just after the tab is created.
    const opener = tab.openerTabId ?? (await chrome.tabs.get(tab.id).catch(() => ({}))).openerTabId;
    await inheritContainer(s, tab.id, opener);
  });
});

chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => {
  serial(async () => inheritContainer(await ready(), d.tabId, d.sourceTabId));
});

chrome.tabs.onRemoved.addListener((tabId) => serial(async () => {
  const s = await ready();
  const tid = String(tabId);
  const wasContainer = tid in s.tabMap;
  delete s.tabMap[tid];
  delete s.tabSites[tid];
  delete s.stale[tid];
  delete s.assignedAt[tid];
  delete createdAt[tid];
  await saveSession(s);
  if (wasContainer) await syncRules(s);
}));

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => serial(async () => {
  const s = await ready();
  const from = String(removedTabId);
  const to = String(addedTabId);
  for (const map of [s.tabMap, s.tabSites, s.stale]) {
    if (from in map) { map[to] = map[from]; delete map[from]; }
  }
  await saveSession(s);
  await syncRules(s);
}));

// Dragging a tab into a container's group moves it into that container.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!('groupId' in info) || info.groupId === -1) return;
  serial(async () => {
    const s = await ready();
    const group = await chrome.tabGroups.get(info.groupId).catch(() => null);
    const cid = findContainerForGroup(s, group);
    if (!cid || containerOf(s, tabId) === cid) return;
    await assignTab(s, tabId, cid);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || !siteOfUrl(tab.url || '')) return;
    if (tab.active) await focusTab(s, tabId);
    else s.stale[String(tabId)] = true;
    await saveSession(s);
    if (tab.active) await chrome.tabs.reload(tabId).catch(() => {});
  });
});

// ---------------------------------------------------------------------------
// Page loads

// Loading a page again after a swap is safe, but never let two tabs bounce a page back and forth.
function recentlyRenavigated(s, tid, url) {
  const key = `${tid} ${url}`;
  const now = Date.now();
  const times = (s.renavigated[key] || []).filter((t) => now - t < 30000);
  if (times.length >= 3) return true;
  times.push(now);
  s.renavigated[key] = times;
  return false;
}

chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (d.tabId < 0) return;
  const site = siteOfUrl(d.url);
  if (!site) return;
  serial(async () => {
    const s = await ready();
    const tid = String(d.tabId);
    // A link opened from a container tab can start loading before the "new tab" events are handled.
    if (d.type === 'main_frame' && !s.tabMap[tid] && isNewTab(tid)) {
      const t = await chrome.tabs.get(d.tabId).catch(() => null);
      if (t && t.openerTabId !== undefined && containerOf(s, t.openerTabId) !== NONE) {
        await assignTab(s, d.tabId, containerOf(s, t.openerTabId));
      }
    }
    const cid = containerOf(s, tid);

    const before = JSON.stringify([s.tabSites[tid], s.stale[tid]]);
    const saveIfChanged = () => (JSON.stringify([s.tabSites[tid], s.stale[tid]]) !== before ? saveSession(s) : null);

    if (d.type === 'main_frame') {
      s.tabSites[tid] = [site];
      // "Always open this site in…" applies to normal tabs, so picking another container on purpose still works.
      const host = hostnameOfUrl(d.url);
      const target = host && s.assignments[host];
      if (cid === NONE && target && s.containers[target] && d.method === 'GET') {
        await reopenIn(s, d.tabId, target, d.url);
        return;
      }
    } else {
      const list = (s.tabSites[tid] ||= []);
      if (!list.includes(site)) {
        list.push(site);
        if (list.length > 40) list.splice(1, 1);
      }
    }

    // Did this request leave with the right cookies? Not if the tab joined its container after it was sent,
    // a swap of this site was running when it was sent, or another container owns the site.
    const swap = s.claimWindows[site];
    const wrong = (s.owners[site] || NONE) !== cid
      || d.timeStamp < (s.assignedAt[tid] || 0)
      || (swap && d.timeStamp >= swap.start - 50 && d.timeStamp <= swap.end);
    if (!wrong) {
      if (d.type === 'main_frame') delete s.stale[tid];
      await saveIfChanged();
      return;
    }

    const tab = await chrome.tabs.get(d.tabId).catch(() => null);
    debug('wrong-cookies request', d.type, d.url, 'tab', d.tabId, cid, 'owner', s.owners[site] || NONE, 'active', tab && tab.active);
    if (!tab) return;
    const otherContainerSite = d.type === 'sub_frame' && (s.owners[site] || NONE) !== NONE && (s.owners[site] || NONE) !== cid;
    if (tab.active || isNewTab(tid)) {
      await claim(s, cid, [site]);
      if (d.type === 'main_frame') {
        // The page went to hold.html, which continues to d.url once the swap is done.
      } else if (otherContainerSite && !recentlyRenavigated(s, tid, tab.url)) {
        await chrome.tabs.reload(d.tabId).catch(() => {}); // that frame was blocked
      }
    } else if (d.type === 'main_frame' || otherContainerSite) {
      s.stale[tid] = true;
    }
    await saveSession(s);
  });
}, { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame'] });

// A background tab got "signed out" responses because another container had its site: reload it when it is used.
chrome.webRequest.onErrorOccurred.addListener((d) => {
  if (d.tabId < 0 || d.type !== 'main_frame' || d.error !== 'net::ERR_BLOCKED_BY_CLIENT' || d.method !== 'GET') return;
  const site = siteOfUrl(d.url);
  if (!site) return;
  serial(async () => {
    const s = await ready();
    const tid = String(d.tabId);
    const tab = await chrome.tabs.get(d.tabId).catch(() => null);
    if (!tab) return;
    if (!tab.active && !isNewTab(tid)) { s.stale[tid] = true; await saveSession(s); return; }
    const cid = containerOf(s, tid);
    debug('blocked page, loading again', d.url, cid);
    await claim(s, cid, [site]);
    if (!recentlyRenavigated(s, tid, d.url)) await chrome.tabs.update(d.tabId, { url: d.url }).catch(() => {});
  });
}, { urls: ['<all_urls>'], types: ['main_frame'] });

chrome.webRequest.onCompleted.addListener((d) => {
  if (d.tabId < 0 || !STALE_STATUS.has(d.statusCode)) return;
  const site = siteOfUrl(d.url);
  if (!site) return;
  serial(async () => {
    const s = await ready();
    const tid = String(d.tabId);
    if ((s.owners[site] || NONE) !== containerOf(s, tid)) {
      s.stale[tid] = true;
      await saveSession(s);
    }
  });
}, { urls: ['<all_urls>'] });

// ---------------------------------------------------------------------------
// Popup and manage page

function newContainerId() {
  return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

async function handleMessage(s, msg, sender = {}) {
  switch (msg.type) {
    case 'resume': {
      // From hold.html: make this tab's container own the site, then the page continues there.
      const tabId = sender.tab ? sender.tab.id : msg.tabId;
      const site = siteOfUrl(msg.url || '');
      if (tabId === undefined || !site) return false;
      const tid = String(tabId);
      if (!s.tabMap[tid] && isNewTab(tid)) {
        const t = await chrome.tabs.get(tabId).catch(() => null);
        if (t && t.openerTabId !== undefined && containerOf(s, t.openerTabId) !== NONE) await assignTab(s, tabId, containerOf(s, t.openerTabId));
      }
      const cid = containerOf(s, tid);
      debug('resume', tabId, cid, msg.url);
      await claim(s, cid, [site]);
      s.tabSites[tid] = [site];
      delete s.stale[tid];
      await saveSession(s);
      return true;
    }
    case 'getState': {
      let tab = null;
      if (msg.tabId !== undefined) tab = await chrome.tabs.get(msg.tabId).catch(() => null);
      const host = tab ? hostnameOfUrl(tab.url || '') : null;
      return {
        containers: s.containers,
        colors: COLORS,
        current: tab ? containerOf(s, tab.id) : NONE,
        host,
        assignment: host ? s.assignments[host] || null : null,
        assignments: s.assignments,
        tabCounts: Object.values(s.tabMap).reduce((acc, cid) => ({ ...acc, [cid]: (acc[cid] || 0) + 1 }), {}),
      };
    }
    case 'openTab': {
      const opts = {};
      if (msg.windowId !== undefined) opts.windowId = msg.windowId;
      return openInContainer(s, msg.cid, msg.url || null, opts);
    }
    case 'reopenTab':
      return reopenIn(s, msg.tabId, msg.cid);
    case 'assignSite': {
      if (!msg.host) throw new Error('This page has no site to assign.');
      if (msg.cid && s.containers[msg.cid]) s.assignments[msg.host] = msg.cid;
      else delete s.assignments[msg.host];
      await saveLocal(s);
      return s.assignments[msg.host] || null;
    }
    case 'saveContainer': {
      const name = String(msg.name || '').trim().slice(0, 40);
      if (!name) throw new Error('Give the container a name.');
      const color = COLORS.includes(msg.color) ? msg.color : 'grey';
      const cid = msg.cid && s.containers[msg.cid] ? msg.cid : newContainerId();
      const before = s.containers[cid];
      s.containers[cid] = { name, color };
      await saveLocal(s);
      if (before) await renameGroups(s, cid, before);
      return cid;
    }
    case 'deleteContainer':
      return deleteContainer(s, msg.cid);
    default:
      throw new Error('Unknown message ' + msg.type);
  }
}

async function renameGroups(s, cid, before) {
  const c = s.containers[cid];
  const groups = await chrome.tabGroups.query({});
  for (const g of groups) {
    if (g.title === before.name && g.color === before.color) {
      await chrome.tabGroups.update(g.id, { title: c.name, color: c.color }).catch(() => {});
    }
  }
}

async function deleteContainer(s, cid) {
  if (!s.containers[cid]) return false;
  const tabIds = Object.entries(s.tabMap).filter(([, c]) => c === cid).map(([t]) => Number(t));
  for (const t of tabIds) delete s.tabMap[String(t)];
  await saveSession(s);
  if (tabIds.length) await chrome.tabs.remove(tabIds).catch(() => {});

  // Give its sites back to normal tabs, then forget its saved logins.
  const owned = Object.entries(s.owners).filter(([, c]) => c === cid).map(([site]) => site);
  if (owned.length) await claim(s, NONE, owned);
  const all = await chrome.storage.local.get(null);
  const jarKeys = Object.keys(all).filter((k) => k.startsWith(`jar|${cid}|`));
  if (jarKeys.length) await chrome.storage.local.remove(jarKeys);

  delete s.containers[cid];
  for (const [host, c] of Object.entries(s.assignments)) if (c === cid) delete s.assignments[host];
  await saveLocal(s);
  await syncRules(s);
  return true;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  serial(async () => handleMessage(await ready(), msg, sender)).then(
    (result) => sendResponse({ ok: true, result }),
    (e) => sendResponse({ ok: false, error: String(e?.message || e) }),
  );
  return true;
});

// Wake-up after the worker was idle: make sure start-up work has run.
serial(ready);
