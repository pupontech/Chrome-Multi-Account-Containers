// A page load that could have carried another container's cookies lands here first.
// Ask the extension to switch this site to this tab's container, then continue to the page.
const target = location.hash.slice(1);
const msg = document.getElementById('msg');
const go = document.getElementById('go');
document.getElementById('url').textContent = target;

function valid(url) {
  try { return /^https?:$/.test(new URL(url).protocol); } catch { return false; }
}

// Guard against two windows taking a site back and forth forever.
function tooManyTries() {
  const key = 'mac-hold:' + target;
  const now = Date.now();
  let tries = [];
  try { tries = JSON.parse(sessionStorage.getItem(key) || '[]').filter((t) => now - t < 15000); } catch {}
  tries.push(now);
  try { sessionStorage.setItem(key, JSON.stringify(tries)); } catch {}
  return tries.length > 4;
}

let started = false;
async function resume() {
  if (started) return;
  started = true;
  try {
    await chrome.runtime.sendMessage({ type: 'resume', url: target });
  } catch { /* continue anyway */ }
  location.replace(target);
}

if (!valid(target)) {
  msg.textContent = 'Nothing to open.';
} else if (tooManyTries()) {
  msg.textContent = 'Another window is using this site in a different container.';
  go.hidden = false;
  go.addEventListener('click', () => { started = false; resume(); });
} else if (document.visibilityState === 'visible') {
  resume();
} else {
  // Background tab: switch only when you look at it, so it doesn't take the site from the tab you're using.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') resume(); });
}
