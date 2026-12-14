const inPopup = new URLSearchParams(location.search).has('popup');
document.body.classList.toggle('in-popup', inPopup);

let state = null;
let newColor = 'blue';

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

function swatches(selected, onPick) {
  const wrap = document.createElement('div');
  wrap.className = 'colors';
  for (const color of state.colors) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `swatch dot ${color}`;
    b.title = color;
    b.setAttribute('aria-label', color);
    b.setAttribute('aria-pressed', String(color === selected));
    b.addEventListener('click', () => onPick(color));
    wrap.append(b);
  }
  return wrap;
}

function render() {
  const list = document.getElementById('list');
  list.replaceChildren(...Object.entries(state.containers).map(([cid, c]) => {
    const item = document.createElement('div');
    item.className = 'item';

    const dot = document.createElement('span');
    dot.className = `dot ${c.color}`;

    const name = document.createElement('input');
    name.type = 'text';
    name.value = c.name;
    name.maxLength = 40;
    name.setAttribute('aria-label', 'Container name');
    const saveName = async () => {
      const value = name.value.trim();
      if (!value) { name.value = c.name; return; }
      if (value === c.name) return;
      await send({ type: 'saveContainer', cid, name: value, color: c.color });
      await load();
    };
    name.addEventListener('change', () => saveName().catch(showError));
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') name.blur(); });

    const colorBtn = document.createElement('button');
    colorBtn.type = 'button';
    colorBtn.className = 'icon-btn';
    colorBtn.title = 'Change color';
    colorBtn.textContent = '🎨';
    colorBtn.addEventListener('click', () => {
      const picker = swatches(c.color, (color) => {
        send({ type: 'saveContainer', cid, name: c.name, color }).then(load).catch(showError);
      });
      picker.style.padding = '0 14px 8px 34px';
      item.after(picker);
      colorBtn.disabled = true;
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'icon-btn';
    del.title = 'Delete container';
    del.textContent = '✕';
    del.addEventListener('click', async () => {
      const tabs = state.tabCounts[cid] || 0;
      const msg = `Delete "${c.name}"?\n\nIts saved sign-ins are removed` + (tabs ? ` and its ${tabs} open tab${tabs === 1 ? '' : 's'} will close.` : '.');
      if (!confirm(msg)) return;
      try {
        await send({ type: 'deleteContainer', cid });
        await load();
      } catch (e) { showError(e); }
    });

    item.append(dot, name, colorBtn, del);
    return item;
  }));

  const colorWrap = document.getElementById('new-colors');
  colorWrap.replaceWith(Object.assign(swatches(newColor, (color) => { newColor = color; render(); }), { id: 'new-colors' }));

  const assignments = Object.entries(state.assignments);
  const box = document.getElementById('assignments');
  if (!assignments.length) {
    const p = document.createElement('div');
    p.className = 'empty';
    p.textContent = 'None yet. Use "Always open this site in…" from the toolbar button.';
    box.replaceChildren(p);
  } else {
    box.replaceChildren(...assignments.map(([host, cid]) => {
      const c = state.containers[cid];
      const item = document.createElement('div');
      item.className = 'item';
      const h = document.createElement('span');
      h.className = 'host';
      h.textContent = host;
      const target = document.createElement('span');
      target.className = 'target';
      const dot = document.createElement('span');
      dot.className = `dot ${c ? c.color : 'none'}`;
      const n = document.createElement('span');
      n.textContent = c ? c.name : '(deleted)';
      target.append(dot, n);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'icon-btn';
      del.title = 'Stop always opening this site in a container';
      del.textContent = '✕';
      del.addEventListener('click', () => send({ type: 'assignSite', host, cid: null }).then(load).catch(showError));
      item.append(h, target, del);
      return item;
    }));
  }
}

async function load() {
  state = await send({ type: 'getState' });
  render();
}

document.getElementById('back-btn').addEventListener('click', () => { location.href = 'popup.html'; });
document.getElementById('add-btn').addEventListener('click', async () => {
  const input = document.getElementById('new-name');
  const name = input.value.trim();
  if (!name) { input.focus(); return; }
  try {
    await send({ type: 'saveContainer', name, color: newColor });
    input.value = '';
    await load();
  } catch (e) { showError(e); }
});
document.getElementById('new-name').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('add-btn').click();
});

load().catch(showError);
