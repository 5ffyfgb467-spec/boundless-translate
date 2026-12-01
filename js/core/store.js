/* 无界译 · 本地设置、草稿与翻译缓存 */
(function (BT) {
  'use strict';

  var DB_NAME = 'boundless-translate';
  var DB_VERSION = 1;
  var SETTINGS_KEY = 'boundless.settings.v1';
  var CACHE_LIMIT = 1600;
  var dbPromise = null;
  var memoryDraft = null;
  var memoryCache = new Map();
  var cacheWrites = 0;
  var pruning = false;

  function supportsIDB() {
    try { return typeof indexedDB !== 'undefined' && !!indexedDB; } catch (err) { return false; }
  }

  function openDatabase() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!supportsIDB()) { reject(new Error('IndexedDB unavailable')); return; }
      var request;
      try { request = indexedDB.open(DB_NAME, DB_VERSION); } catch (err) { reject(err); return; }
      request.onupgradeneeded = function (event) {
        var db = event.target.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('cache')) {
          var store = db.createObjectStore('cache', { keyPath: 'key' });
          store.createIndex('ts', 'ts');
        }
      };
      request.onsuccess = function () {
        var db = request.result;
        db.onversionchange = function () { try { db.close(); } catch (err) { /* ignore */ } };
        resolve(db);
      };
      request.onerror = function () { reject(request.error || new Error('IndexedDB open failed')); };
      request.onblocked = function () { reject(new Error('IndexedDB blocked')); };
    });
    dbPromise.catch(function () { dbPromise = null; });
    return dbPromise;
  }

  function txDone(transaction) {
    return new Promise(function (resolve, reject) {
      transaction.oncomplete = function () { resolve(); };
      transaction.onerror = function () { reject(transaction.error); };
      transaction.onabort = function () { reject(transaction.error || new Error('Transaction aborted')); };
    });
  }

  async function idbGet(storeName, key) {
    var db = await openDatabase();
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, 'readonly');
      var request = tx.objectStore(storeName).get(key);
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error); };
      tx.oncomplete = function () {};
    });
  }

  async function idbPut(storeName, value, key) {
    var db = await openDatabase();
    var tx = db.transaction(storeName, 'readwrite');
    var store = tx.objectStore(storeName);
    if (key === undefined) store.put(value);
    else store.put(value, key);
    await txDone(tx);
  }

  async function idbDelete(storeName, key) {
    var db = await openDatabase();
    var tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    await txDone(tx);
  }

  async function idbClear(storeName) {
    var db = await openDatabase();
    var tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).clear();
    await txDone(tx);
  }

  function loadSettings() {
    try {
      var raw = localStorage.getItem(SETTINGS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (err) { return null; }
  }

  function saveSettings(settings) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (err) { /* ignore quota */ }
  }

  function fnv(str) {
    var h1 = 0x811c9dc5;
    var h2 = 0x1000193;
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      h1 ^= c; h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
    }
    return ('00000000' + h1.toString(16)).slice(-8) + ('00000000' + h2.toString(16)).slice(-8);
  }

  async function cacheKey(parts) {
    var raw = JSON.stringify(parts);
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
      try {
        var digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
        return Array.from(new Uint8Array(digest)).map(function (b) {
          return b.toString(16).padStart(2, '0');
        }).join('');
      } catch (err) { /* fall through */ }
    }
    return 'fnv-' + fnv(raw);
  }

  async function pruneCache() {
    if (pruning) return;
    pruning = true;
    try {
      var db = await openDatabase();
      var tx = db.transaction('cache', 'readwrite');
      var store = tx.objectStore('cache');
      var countRequest = store.count();
      countRequest.onsuccess = function () {
        if (countRequest.result <= CACHE_LIMIT) return;
        var remove = countRequest.result - CACHE_LIMIT + 250;
        var cursorRequest = store.index('ts').openCursor();
        cursorRequest.onsuccess = function () {
          var cursor = cursorRequest.result;
          if (!cursor || remove <= 0) return;
          store.delete(cursor.primaryKey);
          remove -= 1;
          cursor.continue();
        };
      };
      await txDone(tx);
    } catch (err) {
      /* cache is best effort */
    } finally {
      pruning = false;
    }
  }

  async function cacheGet(key) {
    try {
      var row = await idbGet('cache', key);
      if (row && typeof row.value === 'string' && row.value) return row.value;
    } catch (err) { /* ignore */ }
    return memoryCache.get(key) || null;
  }

  async function cacheSet(key, value) {
    memoryCache.set(key, value);
    if (memoryCache.size > 400) {
      var oldest = memoryCache.keys().next();
      if (!oldest.done) memoryCache.delete(oldest.value);
    }
    try {
      await idbPut('cache', { key: key, value: value, ts: Date.now() });
      cacheWrites += 1;
      if (cacheWrites % 20 === 0) pruneCache();
    } catch (err) { /* ignore */ }
  }

  async function cacheClear() {
    memoryCache.clear();
    try { await idbClear('cache'); } catch (err) { /* ignore */ }
  }

  async function cacheCount() {
    try {
      var db = await openDatabase();
      return await new Promise(function (resolve) {
        var tx = db.transaction('cache', 'readonly');
        var request = tx.objectStore('cache').count();
        request.onsuccess = function () { resolve(request.result || 0); };
        request.onerror = function () { resolve(memoryCache.size); };
      });
    } catch (err) { return memoryCache.size; }
  }

  async function saveDraft(draft) {
    memoryDraft = draft;
    try {
      await idbPut('kv', draft, 'draft');
      return true;
    } catch (err) {
      try {
        localStorage.setItem('boundless.draft.fallback.v1', JSON.stringify(draft));
        return true;
      } catch (fallbackErr) { return false; }
    }
  }

  async function loadDraft() {
    try {
      var row = await idbGet('kv', 'draft');
      if (row) return row;
    } catch (err) { /* ignore */ }
    try {
      var raw = localStorage.getItem('boundless.draft.fallback.v1');
      if (raw) return JSON.parse(raw);
    } catch (err) { /* ignore */ }
    return memoryDraft;
  }

  async function clearDraft() {
    memoryDraft = null;
    try { await idbDelete('kv', 'draft'); } catch (err) { /* ignore */ }
    try { localStorage.removeItem('boundless.draft.fallback.v1'); } catch (err) { /* ignore */ }
  }

  BT.Store = {
    loadSettings: loadSettings,
    saveSettings: saveSettings,
    cacheKey: cacheKey,
    cacheGet: cacheGet,
    cacheSet: cacheSet,
    cacheClear: cacheClear,
    cacheCount: cacheCount,
    saveDraft: saveDraft,
    loadDraft: loadDraft,
    clearDraft: clearDraft
  };
})(globalThis.BT = globalThis.BT || {});
