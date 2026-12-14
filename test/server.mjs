// Local test web server used by run-tests.mjs.
// Every hostname resolves here (the browser is started with --host-resolver-rules).
//
//   app.alpha.test   a "company app": httpOnly session cookie + localStorage + IndexedDB
//   idp.test         a separate sign-in site the app redirects to (like login.microsoftonline.com)
//
// All requests are logged so tests can check which cookies each request carried.
import http from 'node:http';

export function startServer() {
  const log = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const host = url.hostname;
    const cookies = parseCookies(req.headers.cookie || '');
    log.push({ host, path: url.pathname, query: Object.fromEntries(url.searchParams), cookie: req.headers.cookie || '', xtest: req.headers['x-test'], time: Date.now() });

    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
      res.end(body);
    };
    const redirect = (to, setCookie) => {
      const h = { location: to, 'cache-control': 'no-store' };
      if (setCookie) h['set-cookie'] = setCookie;
      res.writeHead(302, h);
      res.end();
    };

    if (host === 'idp.test') {
      if (url.pathname === '/authorize') {
        const ret = url.searchParams.get('return');
        if (cookies.idp) return redirect(`${ret}?code=${encodeURIComponent(cookies.idp)}`);
        return send(200, `<h1>Sign in</h1><p id="state">idp-login-form</p>`);
      }
      if (url.pathname === '/signin') {
        const u = url.searchParams.get('u');
        const ret = url.searchParams.get('return');
        return redirect(`${ret}?code=${encodeURIComponent(u)}`, `idp=${encodeURIComponent(u)}; Path=/; HttpOnly; Max-Age=86400`);
      }
      return send(404, 'not found');
    }

    // app.*.test
    if (url.pathname === '/login') {
      const u = url.searchParams.get('u');
      return redirect('/', `sid=${encodeURIComponent(u)}; Path=/; HttpOnly; Max-Age=86400`);
    }
    if (url.pathname === '/callback') {
      const code = url.searchParams.get('code');
      return redirect('/', `sid=${encodeURIComponent(code)}; Path=/; HttpOnly; Max-Age=86400`);
    }
    if (url.pathname === '/logout') {
      return redirect('/', 'sid=; Path=/; Max-Age=0');
    }
    if (url.pathname === '/sso') {
      if (cookies.sid) return redirect('/');
      return redirect(`http://idp.test:${server.address().port}/authorize?return=${encodeURIComponent(`http://${req.headers.host}/callback`)}`);
    }
    if (url.pathname === '/whoami') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ user: cookies.sid || null }));
    }
    if (url.pathname === '/frame') {
      return send(200, `<p id="frame-user">${cookies.sid || ''}</p>`);
    }
    if (url.pathname === '/') {
      const user = cookies.sid || '';
      return send(200, `<!doctype html><html><head><title>app</title>
<script>
  // Runs before anything else on the page, like a real app's first script.
  window.__early = {
    ls: localStorage.getItem('who'),
    lsKeys: Object.keys(localStorage),
  };
</script></head><body>
<p id="server-user">${user}</p>
<script>
  window.writeStorage = (v) => {
    localStorage.setItem('who', v);
    localStorage.extra = v + '-extra';
    sessionStorage.setItem('who', v);
    return new Promise((resolve, reject) => {
      const r = indexedDB.open('appdb', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => {
        const tx = r.result.transaction('kv', 'readwrite');
        tx.objectStore('kv').put(v, 'who');
        tx.oncomplete = () => { r.result.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      r.onerror = () => reject(r.error);
    });
  };
  window.readStorage = () => new Promise((resolve) => {
    const out = { ls: localStorage.getItem('who'), extra: localStorage.extra, keys: Object.keys(localStorage), len: localStorage.length };
    const r = indexedDB.open('appdb', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => {
      const g = r.result.transaction('kv').objectStore('kv').get('who');
      g.onsuccess = () => { out.idb = g.result ?? null; r.result.close(); resolve(out); };
    };
  });
  window.poll = (expect, ms) => {
    window.__pollTimer = setInterval(() => fetch('/whoami?expect=' + encodeURIComponent(expect) + '&t=' + Date.now()), ms);
  };
</script></body></html>`);
    }
    return send(404, 'not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, log }));
  });
}

function parseCookies(header) {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
