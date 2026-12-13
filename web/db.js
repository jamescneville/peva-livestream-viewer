/* IndexedDB layer shared by the page and the service worker (classic script, global PevaDB). */
(function (g) {
  const NAME = 'peva-viewer', VER = 1;
  let dbp;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(NAME, VER);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('saved')) d.createObjectStore('saved', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('segs')) d.createObjectStore('segs');
        if (!d.objectStoreNames.contains('marks')) d.createObjectStore('marks', { keyPath: 'id' }).createIndex('bid', 'bid');
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  const wrap = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  async function store(name, mode = 'readonly') { return (await open()).transaction(name, mode).objectStore(name); }

  g.PevaDB = {
    async get(s, k) { return wrap((await store(s)).get(k)); },
    async put(s, v, k) { return wrap((await store(s, 'readwrite')).put(v, k)); },
    async del(s, k) { return wrap((await store(s, 'readwrite')).delete(k)); },
    async all(s) { return wrap((await store(s)).getAll()); },
    async marksFor(bid) { return wrap((await store('marks')).index('bid').getAll(bid)); },
    async hasSeg(id, i) { return (await wrap((await store('segs')).count(`${id}:${i}`))) > 0; },
    async delSegs(id) {
      const s = await store('segs', 'readwrite');
      return wrap(s.delete(IDBKeyRange.bound(`${id}:`, `${id}:￿`)));
    },
    async delMarks(bid) {
      for (const m of await this.marksFor(bid)) await this.del('marks', m.id);
    },
  };
})(typeof self !== 'undefined' ? self : window);
