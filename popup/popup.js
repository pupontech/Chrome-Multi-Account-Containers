const NONE = 'none';
let state = null;
let activeTab = null;

async function send(message) {
  const res = await chrome.runtime.sendMessage(message);
  if (!res || !res.ok) throw new Error(res ? res.error : 'No answer from the extension.');
  return res.result;
}

function showError(e) {
  const el = document.getElementById('error');
  el.textContent = e.message || String(e);
  el.classList.remove('hidden');
}

function row({ color, name, meta, checked, onClick }) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'row';
  const dot = document.createElement('span');
  dot.className = `dot ${color}`;
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = name;
  btn.append(dot, label);
  if (meta) {
    const m = document.createElement('span');
    m.className = 'meta';
    m.textContent = meta;
    btn.append(m);
  }
  if (checked) {
    const c = document.createElement('span');
    c.className = 'check';
    c.textContent = '✓';
    btn.append(c);
  }
  btn.addEventListener('click', () => onClick().catch(showError));
  return btn;
}

function containerEntries() {
  return Object.entries(state.containers);
}

function renderMain() {
  const current = state.containers[state.current];
  document.getElementById('current-dot').className = `dot ${current ? current.color : NONE}`;
  document.getElementById('current-name').textContent = current ? current.name : 'No container';

  const list = document.getElementById('open-list');
  list.replaceChildren(...containerEntries().map(([cid, c]) => row({
    color: c.color,
    name: c.name,
    meta: state.tabCounts[cid] ? `${state.tabCounts[cid]} tab${state.tabCounts[cid] === 1 ? '' : 's'}` : '',
    onClick: async () => {
      await send({ type: 'openTab', cid, windowId: activeTab.windowId });
      window.close();
    },
  })));

  const webPage = /^https?:/.test(activeTab.url || '');
  document.getElementById('reopen-btn').classList.toggle('hidden', !webPage);
  document.getElementById('assign-btn').classList.toggle('hidden', !state.host);
  document.getElementById('actions-divider').classList.toggle('hidden', !webPage && !state.host);
  if (state.host) {
    const assigned = state.containers[state.assignment];
    document.getElementById('assign-label').textContent = assigned
      ? `${state.host} always opens in ${assigned.name}`
      : `Always open ${state.host} in…`;
  }
}

function showSub(title, rows) {
  document.getElementById('sub-title').textContent = title;
  document.getElementById('sub-list').replaceChildren(...rows);
  document.getElementById('main-view').classList.add('hidden');
  document.getElementById('sub-view').classList.remove('hidden');
}

function showReopen() {
  const rows = [
    row({
      color: NONE,
      name: 'No container',
      checked: state.current === NONE,
      onClick: async () => {
        await send({ type: 'reopenTab', tabId: activeTab.id, cid: NONE });
        window.close();
      },
    }),
    ...containerEntries().map(([cid, c]) => row({
      color: c.color,
      name: c.name,
      checked: state.current === cid,
      onClick: async () => {
        await send({ type: 'reopenTab', tabId: activeTab.id, cid });
        window.close();
      },
    })),
  ];
  showSub('Reopen this tab in', rows);
}

function showAssign() {
  const rows = [
    row({
      color: NONE,
      name: "Don't always open in a container",
      checked: !state.assignment,
      onClick: async () => {
        await send({ type: 'assignSite', host: state.host, cid: null });
        await load();
        showMain();
      },
    }),
    ...containerEntries().map(([cid, c]) => row({
      color: c.color,
      name: c.name,
      checked: state.assignment === cid,
      onClick: async () => {
        await send({ type: 'assignSite', host: state.host, cid });
        await load();
        showMain();
      },
    })),
  ];
  showSub(`Always open ${state.host} in`, rows);
}

function showMain() {
  document.getElementById('sub-view').classList.add('hidden');
  document.getElementById('main-view').classList.remove('hidden');
}

async function load() {
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state = await send({ type: 'getState', tabId: activeTab ? activeTab.id : undefined });
  renderMain();
}

document.getElementById('reopen-btn').addEventListener('click', showReopen);
document.getElementById('assign-btn').addEventListener('click', showAssign);
document.getElementById('back-btn').addEventListener('click', showMain);
document.getElementById('manage-btn').addEventListener('click', () => {
  window.location.href = 'manage.html?popup=1';
});

load().catch(showError);
