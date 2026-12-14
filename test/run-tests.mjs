// End-to-end tests in a real Chromium.
//
// Playwright's page automation changes how navigations are sent (request-header rules stop
// applying), so it is not used to drive pages. Instead Chromium runs with the extension and a
// DevTools connection to the extension's service worker only; tests act through chrome.* APIs
// there, and check results against what the local test server received.
//
//   cd test && npm install && npx playwright install chromium && npm test
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const extSource = path.resolve(here, '..');
const headed = process.argv.includes('--headed');
const verbose = process.argv.includes('--verbose');
const shotDir = process.argv.includes('--screenshots') ? process.argv[process.argv.indexOf('--screenshots') + 1] : null;

// ---------------------------------------------------------------------------
// Build a test copy of the extension: adds "scripting" (to read pages) and a test hook.

function buildTestExtension() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-ext-'));
  for (const sub of ['background', 'content', 'popup', 'icons', 'hold']) {
    fs.cpSync(path.join(extSource, sub), path.join(dir, sub), { recursive: true });
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(extSource, 'manifest.json'), 'utf8'));
  manifest.permissions.push('scripting');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const bgFile = path.join(dir, 'background', 'background.js');
  fs.writeFileSync(bgFile, fs.readFileSync(bgFile, 'utf8').replace('const DEBUG = false;', `const DEBUG = ${verbose};`));
  fs.appendFileSync(path.join(dir, 'background', 'background.js'), `
self.__test = {
  send: (m) => serial(async () => handleMessage(await ready(), m)),
  state: async () => { const s = await ready(); return { tabMap: s.tabMap, owners: s.owners, stale: s.stale, containers: s.containers, assignments: s.assignments }; },
  idle: async () => { let q, n = 0; do { q = queue; await Promise.race([q.catch(() => {}), new Promise(r => setTimeout(r, 3000))]); await new Promise(r => setTimeout(r, 30)); } while (q !== queue && ++n < 100); if (n >= 100) console.log('[test] worker never went idle'); },
};
`);
  return dir;
}

// ---------------------------------------------------------------------------
// Minimal DevTools client

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method) {
        this.listeners.forEach((l) => l(msg));
      }
    });
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    return new Cdp(ws);
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  close() { this.ws.close(); }
}

async function launch(extDir, userDataDir) {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  for (let i = 0; i < 50 && fs.existsSync(portFile); i++) { try { fs.rmSync(portFile); } catch { await sleep(100); } }
  const proc = spawn(process.env.BROWSER_PATH || chromium.executablePath(), [
    `--user-data-dir=${userDataDir}`,
    `--disable-extensions-except=${extDir}`,
    `--load-extension=${extDir}`,
    '--host-resolver-rules=MAP *.test 127.0.0.1',
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    ...(headed ? [] : ['--headless=new']),
    'about:blank',
  ], { stdio: 'ignore' });
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
  await sleep(200);
  const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
  const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${wsPath}`);
  return { proc, cdp };
}

async function attachWorker(cdp) {
  for (let i = 0; i < 100; i++) {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.endsWith('/background/background.js'));
    if (sw) {
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
      await cdp.send('Runtime.enable', {}, sessionId);
      // Extension APIs appear a moment after the worker starts.
      for (let j = 0; j < 100; j++) {
        const r = await cdp.send('Runtime.evaluate', { expression: '!!(globalThis.chrome && chrome.tabs && self.__test)', returnByValue: true }, sessionId);
        if (r.result.value) return sessionId;
        await sleep(100);
      }
      throw new Error('extension APIs never became available in the worker');
    }
    await sleep(100);
  }
  throw new Error('extension service worker not found');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------

const results = [];
let logMark = 0;
function check(name, ok, detail = '') {
  if (verbose) {
    for (const e of log.slice(logMark)) console.log(`   srv: ${e.host} ${e.path} ${JSON.stringify(e.query)} cookie=${JSON.stringify(e.cookie)}`);
    logMark = log.length;
  }
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  -> ${detail}`}`);
}

const { server, port, log } = await startServer();
const extDir = buildTestExtension();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-profile-'));
fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({ session: { restore_on_startup: 1 }, extensions: { ui: { developer_mode: true } } }));
let { proc, cdp } = await launch(extDir, profile);
const workerErrors = [];
cdp.listeners.push((m) => {
  if (m.method === 'Runtime.exceptionThrown') workerErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') workerErrors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
  if (verbose && m.method === 'Runtime.consoleAPICalled') console.log('   ext:', m.params.args.map((a) => a.value ?? a.description).join(' '));
});
let session = await attachWorker(cdp);

async function sw(fn, ...args) {
  const started = Date.now();
  const expression = `(${fn})(...${JSON.stringify(args)})`;
  const r = await Promise.race([
    cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, session),
    sleep(30000).then(() => { throw new Error(`worker call timed out: ${String(fn).slice(0, 120)}`); }),
  ]);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

if (process.argv.includes('--probe')) {
  await sleep(1000);
  console.log(await sw(() => ({ href: location.href, keys: Object.keys(chrome), test: typeof self.__test })).catch((e) => e.message));
  const { targetInfos } = await cdp.send('Target.getTargets');
  console.log(targetInfos.map((t) => `${t.type} ${t.url}`));
  console.log('worker errors', workerErrors);
  cdp.close(); proc.kill(); server.close();
  process.exit(0);
}

const app = `http://app.alpha.test:${port}`;
const beta = `http://app.beta.test:${port}`;

// Wait until a tab finished loading and the extension finished reacting.
async function settle(tabId) {
  await sw(async (id) => {
    for (let i = 0; i < 200; i++) {
      await self.__test.idle();
      const t = await chrome.tabs.get(id).catch(() => null);
      if (!t || (t.status === 'complete' && !t.pendingUrl)) { await self.__test.idle(); const t2 = await chrome.tabs.get(id).catch(() => null); if (!t2 || t2.status === 'complete') return; }
      await new Promise((r) => setTimeout(r, 50));
    }
  }, tabId);
}

async function inPage(tabId, src) {
  return sw(async (id, code) => {
    const [r] = await chrome.scripting.executeScript({ target: { tabId: id }, world: 'MAIN', func: (c) => (0, eval)(c), args: [code] });
    return r.result;
  }, tabId, src);
}

async function navigate(tabId, url) {
  await sw((id, u) => chrome.tabs.update(id, { url: u }), tabId, url);
  await sleep(100);
  await settle(tabId);
}

async function activate(tabId) {
  await sw((id) => chrome.tabs.update(id, { active: true }), tabId);
  await sleep(100);
  await settle(tabId);
}

async function reload(tabId) {
  await sw((id) => chrome.tabs.reload(id), tabId);
  await sleep(100);
  await settle(tabId);
}

const serverUser = (tabId) => inPage(tabId, `document.getElementById('server-user')?.textContent ?? null`);
const readStorage = (tabId) => inPage(tabId, `window.readStorage()`);
const writeStorage = (tabId, v) => inPage(tabId, `window.writeStorage(${JSON.stringify(v)})`);
const tabUrl = (tabId) => sw(async (id) => (await chrome.tabs.get(id)).url, tabId);

try {
  // --- 1. normal tab -------------------------------------------------------
  const normal = await sw(async (u) => (await chrome.tabs.create({ url: u })).id, `${app}/login?u=alice`);
  await settle(normal);
  check('normal tab signs in as alice', (await serverUser(normal)) === 'alice', await serverUser(normal));
  await writeStorage(normal, 'alice');

  // --- 2. Work container: fresh session, sign in as bob --------------------
  const work = await sw((u) => self.__test.send({ type: 'openTab', cid: 'work', url: u }), `${app}/`);
  await settle(work);
  check('Work tab starts signed out', (await serverUser(work)) === '', await serverUser(work));
  const workEmpty = await readStorage(work);
  check('Work tab starts with empty storage', workEmpty.ls === null && workEmpty.idb === null && workEmpty.len === 0, JSON.stringify(workEmpty));
  await navigate(work, `${app}/login?u=bob`);
  check('Work tab signs in as bob', (await serverUser(work)) === 'bob', await serverUser(work));
  await writeStorage(work, 'bob');

  // --- 3. Personal container: carol ----------------------------------------
  const personal = await sw((u) => self.__test.send({ type: 'openTab', cid: 'personal', url: u }), `${app}/login?u=carol`);
  await settle(personal);
  check('Personal tab signs in as carol', (await serverUser(personal)) === 'carol', await serverUser(personal));
  await writeStorage(personal, 'carol');

  // --- 4. switching back keeps every account --------------------------------
  await activate(normal);
  await reload(normal);
  check('normal tab is still alice after switching', (await serverUser(normal)) === 'alice', await serverUser(normal));
  let st = await readStorage(normal);
  check('normal tab storage is alice (localStorage + IndexedDB), no container keys visible',
    st.ls === 'alice' && st.idb === 'alice' && st.extra === 'alice-extra' && st.keys.every((k) => !k.startsWith('__mac[')), JSON.stringify(st));

  await activate(work);
  await reload(work);
  check('Work tab is still bob after switching', (await serverUser(work)) === 'bob', await serverUser(work));
  st = await readStorage(work);
  check('Work tab storage is bob', st.ls === 'bob' && st.idb === 'bob' && st.extra === 'bob-extra' && st.len === 2, JSON.stringify(st));

  await activate(personal);
  await reload(personal);
  check('Personal tab is still carol after switching', (await serverUser(personal)) === 'carol', await serverUser(personal));
  st = await readStorage(personal);
  check('Personal tab storage is carol', st.ls === 'carol' && st.idb === 'carol', JSON.stringify(st));

  // --- 5. a background tab never uses another container's session -----------
  await activate(work);
  await inPage(work, `window.poll('bob', 150)`);
  await sleep(400);
  await activate(personal); // Personal now owns the site; Work keeps polling in the background
  const bgStart = log.length;
  await sleep(3000);
  const bgCookie = await inPage(work, `document.cookie = 'jsc=from-work; path=/'; document.cookie`);
  check("background Work tab's scripts can't read Personal's cookies", bgCookie === '', JSON.stringify(bgCookie));
  await inPage(work, `clearInterval(window.__pollTimer)`);
  const polls = log.slice(bgStart).filter((e) => e.path === '/whoami' && e.query.expect === 'bob');
  const leaked = polls.filter((e) => /sid=/.test(e.cookie));
  check(`background Work polls went out without Personal's cookie (${polls.length} polls)`, polls.length >= 1 && leaked.length === 0, JSON.stringify(leaked.slice(0, 3)));
  await reload(personal);
  check('Personal still carol after Work polled in background', (await serverUser(personal)) === 'carol', await serverUser(personal));
  const lastPersonal = log.filter((e) => e.path === '/').at(-1);
  check("a background Work tab's script cookie didn't land in Personal", !/jsc=/.test(lastPersonal.cookie), lastPersonal.cookie);
  const fgCookie = await inPage(personal, `document.cookie = 'jsc2=personal; path=/'; document.cookie`);
  check('the active tab reads and writes its own cookies normally (marker hidden)', fgCookie === 'jsc2=personal', JSON.stringify(fgCookie));

  // --- 6. switching to a tab whose page got signed-out answers reloads it ----
  await sw((id) => chrome.tabs.update(id, { active: true }), work);
  await sleep(300);
  await settle(work);
  check('Work tab shows bob when switched back to', (await serverUser(work)) === 'bob', await serverUser(work));

  // --- 7. sign-in through a separate identity site (like Microsoft's login page) ---
  await navigate(work, `${app}/logout`);
  await navigate(work, `${app}/sso`);
  check('Work: sign-in redirect reaches the identity site form', (await inPage(work, `document.getElementById('state')?.textContent`)) === 'idp-login-form', await tabUrl(work));
  await navigate(work, `http://idp.test:${port}/signin?u=bob-sso&return=${encodeURIComponent(`${app}/callback`)}`);
  check('Work: signed in through identity site as bob-sso', (await serverUser(work)) === 'bob-sso', await serverUser(work));

  await activate(personal);
  const personalSsoStart = log.length;
  await navigate(personal, `${app}/logout`);
  await navigate(personal, `${app}/sso`);
  const personalIdp = await inPage(personal, `document.getElementById('state')?.textContent ?? document.getElementById('server-user')?.textContent`);
  check("Personal: identity site does NOT silently sign in with Work's account", personalIdp === 'idp-login-form', `${personalIdp} at ${await tabUrl(personal)}`);
  await navigate(personal, `http://idp.test:${port}/signin?u=carol-sso&return=${encodeURIComponent(`${app}/callback`)}`);
  check('Personal: signed in through identity site as carol-sso', (await serverUser(personal)) === 'carol-sso', await serverUser(personal));
  const crossed = log.slice(personalSsoStart).filter((e) => /bob/.test(e.cookie));
  check("Personal's sign-in never sent Work's cookies, even across redirects", crossed.length === 0, JSON.stringify(crossed));

  await activate(work);
  const workSsoStart = log.length;
  await navigate(work, `${app}/logout`);
  await navigate(work, `${app}/sso`);
  const crossed2 = log.slice(workSsoStart).filter((e) => /carol/.test(e.cookie));
  check("Work's sign-in never sent Personal's cookies, even across redirects", crossed2.length === 0, JSON.stringify(crossed2));
  check('Work: identity site remembers bob-sso (single sign-on per container)', (await serverUser(work)) === 'bob-sso', `${await serverUser(work)} at ${await tabUrl(work)}`);

  // --- 8. links opened from a container tab stay in it -----------------------
  // Same as Ctrl+click / middle-click on a link: the new tab records the tab it came from.
  // (window.open from a script is blocked as a pop-up without a real click.)
  const child = await sw(async (opener, u) => (await chrome.tabs.create({ openerTabId: opener, url: u, active: false })).id, work, `${app}/`);
  await settle(child);
  await activate(child);
  const childState = await sw(() => self.__test.state());
  check('pop-up from Work tab is in Work', childState.tabMap[child] === 'work', JSON.stringify(childState.tabMap));
  check('pop-up from Work tab is signed in as bob-sso', (await serverUser(child)) === 'bob-sso', await serverUser(child));
  const grouped = await sw(async (id) => { const t = await chrome.tabs.get(id); return t.groupId === -1 ? null : (await chrome.tabGroups.get(t.groupId)).title; }, child);
  check('pop-up is in the Work tab group', grouped === 'Work', grouped);

  // --- 8b. a link that opens in a new focused tab and redirects (like Splashtop's Connect) ---
  await activate(work);
  const child2 = await sw(async (opener, u) => (await chrome.tabs.create({ openerTabId: opener, url: u, active: true })).id, work, `${app}/sso`);
  await sleep(300);
  await settle(child2);
  await sleep(500);
  await settle(child2);
  const child2Url = await tabUrl(child2);
  const child2User = await serverUser(child2).catch((e) => `error: ${e.message}`);
  check('new focused tab from Work loads (not left blocked) and is signed in as bob-sso', child2User === 'bob-sso', `${child2User} at ${child2Url}`);
  await sw((id) => chrome.tabs.remove(id), child2);

  // --- 9. "Always open this site in" ----------------------------------------
  await sw(() => self.__test.send({ type: 'assignSite', host: 'app.beta.test', cid: 'personal' }));
  const betaTab = await sw(async (u) => (await chrome.tabs.create({ url: u })).id, `${beta}/`);
  await sleep(800);
  await sw(() => self.__test.idle());
  const afterAssign = await sw(async () => {
    const s = await self.__test.state();
    const tabs = await chrome.tabs.query({});
    return tabs.filter((t) => (t.url || t.pendingUrl || '').startsWith('http://app.beta.test')).map((t) => ({ id: t.id, cid: s.tabMap[t.id] || 'none' }));
  });
  check('assigned site reopens in Personal and the normal tab closes',
    afterAssign.length === 1 && afterAssign[0].cid === 'personal' && afterAssign[0].id !== betaTab, JSON.stringify(afterAssign));

  // --- 9b. toolbar popup and manage page -----------------------------------
  const extId = await sw(() => chrome.runtime.id);
  async function openExtPage(file, width, height) {
    const { targetId } = await cdp.send('Target.createTarget', { url: `chrome-extension://${extId}/popup/${file}` });
    const { sessionId: ps } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, ps);
    if (width) await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false }, ps);
    const errors = [];
    cdp.listeners.push((m) => { if (m.sessionId === ps && m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description); });
    await sleep(800);
    const ev = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, ps);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const shot = async (name) => {
      if (!shotDir) return;
      fs.mkdirSync(shotDir, { recursive: true });
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, ps);
      fs.writeFileSync(path.join(shotDir, name), Buffer.from(data, 'base64'));
    };
    return { targetId, ev, errors, shot };
  }
  const popup = await openExtPage('popup.html', 320, 420);
  const popupInfo = await popup.ev(`({ rows: [...document.querySelectorAll('#open-list .row')].map(r => r.textContent.trim()), current: document.getElementById('current-name').textContent })`);
  check('popup lists the containers with tab counts', popupInfo.rows.length === 4 && popupInfo.rows.some((r) => /Work.*tab/.test(r)), JSON.stringify(popupInfo));
  await popup.shot('popup.png');
  check('popup has no script errors', popup.errors.length === 0, popup.errors.join(' | '));
  await cdp.send('Target.closeTarget', { targetId: popup.targetId });

  const manage = await openExtPage('manage.html?popup=1', 340, 640);
  await manage.ev(`document.getElementById('new-name').value = 'Client B'; document.querySelector('#new-colors [aria-label=red]').click(); document.getElementById('add-btn').click(); true`);
  await sleep(500);
  const added = await sw(async () => Object.values((await self.__test.state()).containers).find((c) => c.name === 'Client B'));
  check('manage page adds a container', added && added.color === 'red', JSON.stringify(added));
  const listed = await manage.ev(`[...document.querySelectorAll('#list input[type=text]')].map(i => i.value)`);
  check('manage page shows the new container', listed.includes('Client B'), JSON.stringify(listed));
  await manage.shot('manage.png');
  check('manage page has no script errors', manage.errors.length === 0, manage.errors.join(' | '));
  await cdp.send('Target.closeTarget', { targetId: manage.targetId });
  const clientB = await sw(async () => Object.entries((await self.__test.state()).containers).find(([, c]) => c.name === 'Client B')[0]);
  await sw((cid) => self.__test.send({ type: 'deleteContainer', cid }), clientB);

  // --- 10. extension restart rebuilds containers from tab groups -------------
  await sw(() => { setTimeout(() => chrome.runtime.reload(), 50); return true; });
  await sleep(2000);
  // The reloaded worker starts on the next browser event; switching tabs is one.
  const pageTarget = (await cdp.send('Target.getTargets')).targetInfos.find((x) => x.type === 'page' && x.url.startsWith(app));
  await cdp.send('Target.activateTarget', { targetId: pageTarget.targetId });
  // Edge needs a tab event to start the worker; opening a blank tab is one.
  const waker = await cdp.send('Target.createTarget', { url: 'about:blank' });
  await sleep(300);
  await cdp.send('Target.closeTarget', { targetId: waker.targetId });
  if (verbose) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'chrome://extensions/' });
    await sleep(1500);
    const { sessionId: ps } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const info = await cdp.send('Runtime.evaluate', { expression: `chrome.developerPrivate.getExtensionsInfo().then(l => JSON.stringify(l.map(e => ({ name: e.name, state: e.state, errors: e.runtimeErrors.map(x => x.message), manifestErrors: e.manifestErrors.map(x => x.message), disableReasons: e.disableReasons }))))`, awaitPromise: true, returnByValue: true }, ps);
    console.log('   extensions:', info.result.value || JSON.stringify(info));
    console.log('   targets:', (await cdp.send('Target.getTargets')).targetInfos.map((x) => `${x.type} ${x.url}`).join(' | '));
  }
  session = await attachWorker(cdp);
  await sw(() => self.__test.idle());
  const rebuilt = await sw(() => self.__test.state());
  check('after extension reload, tabs are back in their containers', rebuilt.tabMap[work] === 'work' && rebuilt.tabMap[personal] === 'personal' && !rebuilt.tabMap[normal],
    JSON.stringify(rebuilt.tabMap));
  await activate(normal);
  await reload(normal);
  check('after extension reload, normal tab still alice', (await serverUser(normal)) === 'alice', await serverUser(normal));
  await activate(personal);
  await reload(personal);
  check('after extension reload, Personal still carol-sso', (await serverUser(personal)) === 'carol-sso', await serverUser(personal));
  await activate(work);
  await reload(work);
  check('after extension reload, Work still bob-sso', (await serverUser(work)) === 'bob-sso', await serverUser(work));

  // --- 11. new containers and deleting one ----------------------------------
  const clientA = await sw(() => self.__test.send({ type: 'saveContainer', name: 'Client A', color: 'purple' }));
  const caTab = await sw((cid, u) => self.__test.send({ type: 'openTab', cid, url: u }), clientA, `${app}/login?u=dave`);
  await settle(caTab);
  check('new container "Client A" signs in as dave', (await serverUser(caTab)) === 'dave', await serverUser(caTab));
  await sw((cid) => self.__test.send({ type: 'deleteContainer', cid }), clientA);
  const afterDelete = await sw(async (cid) => {
    const s = await self.__test.state();
    const all = await chrome.storage.local.get(null);
    return { exists: !!s.containers[cid], jars: Object.keys(all).filter((k) => k.startsWith(`jar|${cid}|`)).length, owns: Object.values(s.owners).includes(cid) };
  }, clientA);
  check('deleting a container removes it and its saved sign-ins', !afterDelete.exists && afterDelete.jars === 0 && !afterDelete.owns, JSON.stringify(afterDelete));
  await activate(normal);
  await reload(normal);
  check('normal tab still alice at the end', (await serverUser(normal)) === 'alice', await serverUser(normal));

  // --- 12. close and reopen the browser: sessions and containers survive ------
  await cdp.send('Browser.close').catch(() => {});
  await new Promise((r) => (proc.exitCode !== null ? r() : proc.once('exit', r)));
  cdp.close();
  ({ proc, cdp } = await launch(extDir, profile));
  cdp.listeners.push((m) => {
    if (m.method === 'Runtime.exceptionThrown') workerErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (verbose && m.method === 'Runtime.consoleAPICalled') console.log('   ext:', m.params.args.map((a) => a.value ?? a.description).join(' '));
  });
  await sleep(1500);
  session = await attachWorker(cdp);
  await sw(() => self.__test.idle());
  const restored = await sw(async () => {
    const s = await self.__test.state();
    const tabs = await chrome.tabs.query({});
    const out = [];
    for (const t of tabs) {
      if (!(t.url || '').startsWith('http://app.alpha.test')) continue;
      const g = t.groupId === -1 ? null : (await chrome.tabGroups.get(t.groupId)).title;
      out.push({ id: t.id, group: g, cid: s.tabMap[t.id] || 'none' });
    }
    return out;
  });
  const expectFor = { Work: 'bob-sso', Personal: 'carol-sso' };
  check('after browser restart, tabs were restored', restored.length >= 3, JSON.stringify(restored));
  check('after browser restart, grouped tabs are back in their containers',
    restored.every((r) => (r.group ? r.cid === r.group.toLowerCase() : r.cid === 'none')), JSON.stringify(restored));
  for (const r of restored) {
    await activate(r.id);
    await reload(r.id);
    const want = r.group ? expectFor[r.group] : 'alice';
    const got = await serverUser(r.id);
    check(`after browser restart, ${r.group || 'normal'} tab is ${want}`, got === want, got);
  }

  const realErrors = workerErrors.filter((e) => !/browser is shutting down/i.test(e));
  check('no errors in the extension', realErrors.length === 0, realErrors.slice(0, 5).join(' | '));
} catch (e) {
  check('test run finished without crashing', false, e.stack);
} finally {
  cdp.close();
  proc.kill();
  server.close();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(extDir, { recursive: true, force: true }); } catch {}
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
