/* 无界译 · 并发翻译队列（无 DOM 依赖） */
(function (BT) {
  'use strict';

  function sleep(ms, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) {
        reject(Object.assign(new Error('已取消'), { name: 'AbortError' }));
        return;
      }
      var timer = setTimeout(function () {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(Object.assign(new Error('已取消'), { name: 'AbortError' }));
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function isRetryable(error) {
    if (!error) return false;
    if (error.name === 'AbortError') return false;
    return error.retryable !== false;
  }

  function backoffMs(attempt, error, base) {
    if (error && error.retryAfter) return Math.min(30000, error.retryAfter * 1000);
    var wait = (base || 800) * Math.pow(2, attempt);
    return Math.min(15000, wait + Math.floor(Math.random() * 250));
  }

  function makeTimeoutSignal(parent, timeoutMs) {
    var controller = new AbortController();
    var timedOut = false;
    var timer = null;
    function abort() { try { controller.abort(); } catch (err) { /* ignore */ } }
    if (parent) {
      if (parent.aborted) abort();
      else parent.addEventListener('abort', abort, { once: true });
    }
    if (timeoutMs > 0) {
      timer = setTimeout(function () { timedOut = true; abort(); }, timeoutMs);
    }
    return {
      signal: controller.signal,
      didTimeout: function () { return timedOut; },
      cleanup: function () {
        if (timer) clearTimeout(timer);
        if (parent) parent.removeEventListener('abort', abort);
      }
    };
  }

  function timeoutError() {
    var err = new Error('单段翻译超时，已自动重试');
    err.retryable = true;
    err.code = 'timeout';
    return err;
  }

  /**
   * 执行分段翻译。
   * translate(chunk, {attempt}) 必须返回 Promise<string>。
   */
  async function runJob(options) {
    var chunks = options.chunks || [];
    var translate = options.translate;
    var concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 2));
    var retries = Math.max(0, Math.min(6, Number(options.retries == null ? 2 : options.retries)));
    var minGapMs = Math.max(0, Number(options.minGapMs) || 0);
    var timeoutMs = Number(options.timeoutMs) || 120000;
    var signal = options.signal;
    var onProgress = options.onProgress;
    var getCached = options.getCached;
    var setCached = options.setCached;
    var baseBackoffMs = Number(options.baseBackoffMs) || 800;

    var results = new Map();
    var failed = new Map();
    var done = 0;
    var total = chunks.length;
    var cursor = 0;
    var shared = new Map();
    var nextSlot = 0;

    if (!total) return { translations: results, failed: failed, aborted: false, done: 0, total: 0 };

    async function pace() {
      if (!minGapMs) return;
      var now = Date.now();
      var wait = Math.max(0, nextSlot - now);
      nextSlot = Math.max(now, nextSlot) + minGapMs;
      if (wait) await sleep(wait, signal);
    }

    async function translateShared(chunk) {
      if (shared.has(chunk.text)) return shared.get(chunk.text);
      var promise = (async function () {
        var cached = null;
        if (getCached) {
          try { cached = await getCached(chunk); } catch (err) { cached = null; }
        }
        if (cached != null && cached !== '') return cached;

        var lastError = null;
        for (var attempt = 0; attempt <= retries; attempt++) {
          if (signal && signal.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
          await pace();
          var timeout = makeTimeoutSignal(signal, timeoutMs);
          try {
            var value = await translate(chunk, { attempt: attempt, signal: timeout.signal });
            if (typeof value !== 'string' || !value.trim()) {
              var empty = new Error('引擎返回了空译文');
              empty.retryable = true;
              throw empty;
            }
            if (setCached) {
              try { await setCached(chunk, value); } catch (err) { /* cache failure is non-fatal */ }
            }
            return value;
          } catch (err) {
            lastError = err;
            if (timeout.didTimeout() && !(signal && signal.aborted)) lastError = timeoutError();
            if (signal && signal.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
            if (!isRetryable(lastError) || attempt >= retries) throw lastError;
            try {
              await sleep(backoffMs(attempt, lastError, baseBackoffMs), signal);
            } catch (abortErr) {
              throw Object.assign(new Error('已取消'), { name: 'AbortError' });
            }
          } finally {
            timeout.cleanup();
          }
        }
        throw lastError || new Error('翻译失败');
      })();
      shared.set(chunk.text, promise);
      promise.catch(function () {}).then(function () {
        if (shared.get(chunk.text) === promise) shared.delete(chunk.text);
      });
      return promise;
    }

    async function worker() {
      while (true) {
        if (signal && signal.aborted) return;
        var index = cursor++;
        if (index >= total) return;
        var chunk = chunks[index];
        var error = null;
        try {
          var value = await translateShared(chunk);
          results.set(chunk.id, value);
        } catch (err) {
          if (signal && signal.aborted) return;
          error = err;
          failed.set(chunk.id, err);
        }
        done += 1;
        if (onProgress) {
          try {
            onProgress({
              done: done,
              total: total,
              failed: failed.size,
              chunk: chunk,
              error: error
            });
          } catch (err) { /* UI must never break the queue */ }
        }
      }
    }

    var workers = [];
    var count = Math.min(concurrency, total);
    for (var i = 0; i < count; i++) workers.push(worker());
    await Promise.all(workers);

    return {
      translations: results,
      failed: failed,
      aborted: !!(signal && signal.aborted),
      done: done,
      total: total
    };
  }

  BT.Pipeline = {
    runJob: runJob,
    isRetryable: isRetryable,
    _test: { sleep: sleep, backoffMs: backoffMs, makeTimeoutSignal: makeTimeoutSignal }
  };
})(globalThis.BT = globalThis.BT || {});
