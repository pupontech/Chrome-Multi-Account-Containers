// Runs in the page's own JavaScript world before any page script (document_start, all frames).
//
// Cookies are separated by the background worker. This file separates the storage a site keeps in
// the browser — localStorage, IndexedDB, BroadcastChannel — by giving each container its own key
// prefix. Normal (no-container) tabs keep using the unprefixed names, and never see container data.
(() => {
  const KEY = Symbol.for('multi-account-containers.id');
  const NS = '__mac[';

  function fromHeader() {
    try {
      const nav = performance.getEntriesByType('navigation')[0];
      if (!nav || !nav.serverTiming) return null;
      let id = null;
      for (const e of nav.serverTiming) if (e.name === 'mac-ctr' && e.description) id = e.description;
      return id;
    } catch {
      return null;
    }
  }

  function fromRelatives() {
    // about:blank and srcdoc frames, and same-origin pop-ups, inherit from the page that made them.
    for (const w of [window.parent !== window ? window.parent : null, window.opener]) {
      try {
        if (w && w[KEY]) return w[KEY];
      } catch { /* cross-origin */ }
    }
    return null;
  }

  function fromMarkerCookie() {
    // Pages served by a service worker or the cache carry no header. The site's current
    // cookie owner is then the best answer: it is the container of the tab in use.
    const m = document.cookie.match(/(?:^|;\s*)__mac_ctr=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : 'none';
  }

  const cid = fromHeader() || fromRelatives() || fromMarkerCookie();
  try {
    Object.defineProperty(window, KEY, { value: cid });
  } catch { /* already set */ }

  const inContainer = cid !== 'none' && /^[a-z0-9_-]{1,40}$/i.test(cid);
  const prefix = inContainer ? `${NS}${cid}]:` : '';

  // Page scripts read and write cookies directly too. Only the container whose cookies are live
  // for this site (named by the marker cookie) may do that; a tab of another container sees none.
  if (window === window.top) patchCookieAccess();

  let realLocal;
  try {
    realLocal = window.localStorage;
  } catch {
    return; // storage blocked for this page
  }

  // A normal tab only needs patching if containers have stored something on this site.
  if (!inContainer) {
    let hasContainerData = false;
    try {
      for (let i = 0; i < realLocal.length; i++) {
        if ((realLocal.key(i) || '').startsWith(NS)) { hasContainerData = true; break; }
      }
    } catch { /* ignore */ }
    if (hasContainerData) patchLocalStorage();
    patchIndexedDb();
    return;
  }

  patchLocalStorage();
  patchIndexedDb();
  patchBroadcastChannel();

  // ---------------------------------------------------------------------------

  function patchCookieAccess() {
    const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    if (!desc || !desc.get || !desc.set) return;
    const MARK = /(?:^|;\s*)__mac_ctr=([^;]*)/;
    const live = (raw) => {
      const m = raw.match(MARK);
      return (m ? decodeURIComponent(m[1]) : 'none') === cid;
    };
    const hideMarker = (raw) => raw.split(/;\s*/).filter((p) => p && !p.startsWith('__mac_ctr=')).join('; ');
    Object.defineProperty(Document.prototype, 'cookie', {
      configurable: true,
      enumerable: desc.enumerable,
      get() {
        const raw = desc.get.call(this);
        return live(raw) ? hideMarker(raw) : '';
      },
      set(value) {
        if (/^\s*__mac_ctr=/.test(String(value))) return;
        if (live(desc.get.call(this))) desc.set.call(this, value);
      },
    });
    if (typeof CookieStore !== 'undefined' && window.cookieStore) {
      const proto = CookieStore.prototype;
      const isLive = () => live(desc.get.call(document));
      const orig = { get: proto.get, getAll: proto.getAll, set: proto.set, delete: proto.delete };
      proto.get = function (...a) {
        if (!isLive()) return Promise.resolve(null);
        return orig.get.apply(this, a).then((c) => (c && c.name === '__mac_ctr' ? null : c));
      };
      proto.getAll = function (...a) {
        if (!isLive()) return Promise.resolve([]);
        return orig.getAll.apply(this, a).then((list) => list.filter((c) => c.name !== '__mac_ctr'));
      };
      proto.set = function (...a) { return isLive() ? orig.set.apply(this, a) : Promise.resolve(); };
      proto.delete = function (...a) { return isLive() ? orig.delete.apply(this, a) : Promise.resolve(); };
    }
  }

  function mine(rawKey) {
    if (rawKey === null) return false;
    return inContainer ? rawKey.startsWith(prefix) : !rawKey.startsWith(NS);
  }

  function patchLocalStorage() {
    const real = realLocal;
    const toRaw = (k) => prefix + String(k);
    const fromRaw = (k) => k.slice(prefix.length);
    const keys = () => {
      const out = [];
      for (let i = 0; i < real.length; i++) {
        const k = real.key(i);
        if (mine(k)) out.push(fromRaw(k));
      }
      return out;
    };
    const api = {
      getItem: (k) => real.getItem(toRaw(k)),
      setItem: (k, v) => real.setItem(toRaw(k), String(v)),
      removeItem: (k) => real.removeItem(toRaw(k)),
      clear: () => keys().forEach((k) => real.removeItem(toRaw(k))),
      key: (i) => {
        const list = keys();
        i = Number(i);
        return i >= 0 && i < list.length ? list[i] : null;
      },
    };
    const protoProps = new Set(Object.getOwnPropertyNames(Storage.prototype));

    const proxy = new Proxy(real, {
      get(target, prop) {
        if (prop === 'length') return keys().length;
        if (typeof prop === 'string' && prop in api) return api[prop];
        if (prop === 'hasOwnProperty') return (k) => api.getItem(k) !== null;
        if (typeof prop === 'symbol' || protoProps.has(prop) || prop in Object.prototype) {
          const v = Reflect.get(target, prop, target);
          return typeof v === 'function' ? v.bind(target) : v;
        }
        const v = api.getItem(prop);
        return v === null ? undefined : v;
      },
      set(target, prop, value) {
        if (typeof prop === 'symbol') return Reflect.set(target, prop, value);
        api.setItem(prop, value);
        return true;
      },
      deleteProperty(target, prop) {
        if (typeof prop !== 'symbol') api.removeItem(prop);
        return true;
      },
      has(target, prop) {
        if (typeof prop === 'symbol' || protoProps.has(prop) || prop in Object.prototype) return prop in target;
        return api.getItem(prop) !== null;
      },
      ownKeys() {
        return keys();
      },
      getOwnPropertyDescriptor(target, prop) {
        if (typeof prop !== 'string') return undefined;
        const v = api.getItem(prop);
        return v === null ? undefined : { value: v, writable: true, enumerable: true, configurable: true };
      },
      defineProperty(target, prop, desc) {
        if (typeof prop !== 'symbol') api.setItem(prop, desc.value);
        return true;
      },
      getPrototypeOf() {
        return Storage.prototype;
      },
    });

    // Code that calls Storage.prototype methods directly on the proxy.
    const wrapped = new WeakMap([[proxy, api]]);
    for (const name of ['getItem', 'setItem', 'removeItem', 'clear', 'key']) {
      const orig = Storage.prototype[name];
      Storage.prototype[name] = function (...args) {
        const own = wrapped.get(this);
        return own ? own[name](...args) : orig.apply(this, args);
      };
    }
    const lengthDesc = Object.getOwnPropertyDescriptor(Storage.prototype, 'length');
    if (lengthDesc && lengthDesc.get) {
      Object.defineProperty(Storage.prototype, 'length', {
        ...lengthDesc,
        get() { return wrapped.has(this) ? keys().length : lengthDesc.get.call(this); },
      });
    }

    Object.defineProperty(window, 'localStorage', { get: () => proxy, configurable: true, enumerable: true });

    // "storage" events from other tabs: only pass on our own keys, with the prefix removed.
    const convert = (ev) => {
      if (ev.storageArea !== real) return ev;
      if (ev.key === null) return ev;
      if (!mine(ev.key)) return null;
      return new StorageEvent('storage', {
        key: fromRaw(ev.key), oldValue: ev.oldValue, newValue: ev.newValue, url: ev.url, storageArea: proxy,
      });
    };
    const listenerMap = new WeakMap();
    const wrapListener = (listener) => {
      if (!listenerMap.has(listener)) {
        listenerMap.set(listener, function (ev) {
          const out = convert(ev);
          if (!out) return;
          return typeof listener === 'function' ? listener.call(this, out) : listener.handleEvent(out);
        });
      }
      return listenerMap.get(listener);
    };
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (this === window && type === 'storage' && listener) return add.call(this, type, wrapListener(listener), options);
      return add.call(this, type, listener, options);
    };
    EventTarget.prototype.removeEventListener = function (type, listener, options) {
      if (this === window && type === 'storage' && listener && listenerMap.has(listener)) {
        return remove.call(this, type, listenerMap.get(listener), options);
      }
      return remove.call(this, type, listener, options);
    };
    let onstorage = null;
    Object.defineProperty(window, 'onstorage', {
      configurable: true,
      enumerable: true,
      get: () => onstorage,
      set(fn) {
        if (onstorage) remove.call(window, 'storage', wrapListener(onstorage));
        onstorage = typeof fn === 'function' ? fn : null;
        if (onstorage) add.call(window, 'storage', wrapListener(onstorage));
      },
    });
  }

  function patchIndexedDb() {
    if (typeof IDBFactory === 'undefined') return;
    const open = IDBFactory.prototype.open;
    const del = IDBFactory.prototype.deleteDatabase;
    const list = IDBFactory.prototype.databases;
    const toRaw = (name) => prefix + String(name);
    IDBFactory.prototype.open = function (name, ...rest) {
      return open.call(this, toRaw(name), ...rest);
    };
    IDBFactory.prototype.deleteDatabase = function (name, ...rest) {
      return del.call(this, toRaw(name), ...rest);
    };
    if (list) {
      IDBFactory.prototype.databases = function () {
        return list.call(this).then((dbs) => dbs.filter((d) => mine(d.name)).map((d) => ({ ...d, name: d.name.slice(prefix.length) })));
      };
    }
    if (inContainer) {
      const nameDesc = Object.getOwnPropertyDescriptor(IDBDatabase.prototype, 'name');
      if (nameDesc && nameDesc.get) {
        Object.defineProperty(IDBDatabase.prototype, 'name', {
          ...nameDesc,
          get() {
            const n = nameDesc.get.call(this);
            return n.startsWith(prefix) ? n.slice(prefix.length) : n;
          },
        });
      }
    }
  }

  function patchBroadcastChannel() {
    const Real = window.BroadcastChannel;
    if (!Real) return;
    const nameDesc = Object.getOwnPropertyDescriptor(Real.prototype, 'name');
    class ContainerBroadcastChannel extends Real {
      constructor(name) {
        super(prefix + String(name));
      }
    }
    if (nameDesc && nameDesc.get) {
      Object.defineProperty(ContainerBroadcastChannel.prototype, 'name', {
        configurable: true,
        get() {
          return nameDesc.get.call(this).slice(prefix.length);
        },
      });
    }
    Object.defineProperty(ContainerBroadcastChannel, 'name', { value: 'BroadcastChannel' });
    window.BroadcastChannel = ContainerBroadcastChannel;
  }
})();
