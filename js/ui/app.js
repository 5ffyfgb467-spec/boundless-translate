/* 无界译 · iOS-first app logic */
(function () {
  'use strict';

  var BT = globalThis.BT;
  var ENGINE_ORDER = ['mymemory', 'google', 'llm'];
  var DEFAULT_SETTINGS = {
    engine: 'mymemory',
    source: 'ja',
    target: 'zh-CN',
    style: 'general',
    concurrency: 3,
    chunkChars: 0,
    lineMode: false,
    theme: 'auto',
    settingsVersion: 2,
    googleAutoFallback: true,
    llm: {
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: ''
    },
    mymemoryEmail: '',
    googleProxy: '',
    installTipDismissed: false
  };

  var state = {
    settings: null,
    doc: null,
    job: null,
    translations: new Map(),
    failed: new Map(),
    result: null,
    resultView: 'translated',
    busy: false,
    abort: null,
    startedAt: 0,
    timer: null,
    wakeLock: null,
    toastTimer: null,
    countTimer: null,
    draftTimer: null,
    settingsOpen: false,
    sheetCloseTimer: null,
    lastFocus: null,
    draftVersion: 0,
    restoring: false,
    googleHealth: null,
    engineHintAction: 'llm'
  };

  var $ = function (id) { return document.getElementById(id); };
  var numberFormat = new Intl.NumberFormat('zh-CN');

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function node(tag, className, text) {
    var element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  function normalizeSettings(raw) {
    var settings = clone(DEFAULT_SETTINGS);
    if (!raw || typeof raw !== 'object') return settings;
    function knownLanguage(code) {
      return BT.Engines.LANGUAGES.some(function (language) { return language.code === code; });
    }
    if (BT.Engines.ENGINES[raw.engine]) settings.engine = raw.engine;
    if (raw.source === 'auto' || knownLanguage(raw.source)) settings.source = raw.source;
    if (raw.target !== 'auto' && knownLanguage(raw.target)) settings.target = raw.target;
    if (['general', 'faithful', 'formal', 'casual', 'academic'].indexOf(raw.style) !== -1) settings.style = raw.style;
    if (['auto', 'light', 'dark'].indexOf(raw.theme) !== -1) settings.theme = raw.theme;
    settings.concurrency = Math.max(1, Math.min(5, Number(raw.concurrency) || 3));
    if (raw.settingsVersion == null && Number(raw.concurrency) === 2) settings.concurrency = 3;
    settings.settingsVersion = 2;
    settings.googleAutoFallback = raw.googleAutoFallback !== false;
    var chunkChars = Number(raw.chunkChars);
    settings.chunkChars = isFinite(chunkChars) && chunkChars > 0
      ? Math.max(100, Math.min(8000, Math.round(chunkChars)))
      : 0;
    settings.lineMode = !!raw.lineMode;
    settings.mymemoryEmail = String(raw.mymemoryEmail || '');
    settings.googleProxy = String(raw.googleProxy || '');
    settings.installTipDismissed = !!raw.installTipDismissed;
    if (raw.llm && typeof raw.llm === 'object') {
      settings.llm.provider = BT.Engines.PROVIDERS[raw.llm.provider] ? raw.llm.provider : 'deepseek';
      if (raw.llm.baseUrl != null) settings.llm.baseUrl = String(raw.llm.baseUrl);
      if (raw.llm.model != null) settings.llm.model = String(raw.llm.model);
      if (raw.llm.apiKey != null) settings.llm.apiKey = String(raw.llm.apiKey);
    }
    return settings;
  }

  function persistSettings() {
    BT.Store.saveSettings(state.settings);
  }

  function applyTheme(theme) {
    if (theme === 'light' || theme === 'dark') {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    var buttons = document.querySelectorAll('#themeOptions button');
    buttons.forEach(function (button) {
      button.classList.toggle('active', button.dataset.theme === theme);
      button.setAttribute('aria-checked', button.dataset.theme === theme ? 'true' : 'false');
    });
  }

  function isStandalone() {
    return !!(window.navigator.standalone ||
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches));
  }

  function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function formatNumber(number) {
    return numberFormat.format(number);
  }

  function formatClock(seconds) {
    var value = Math.max(0, Math.round(Number(seconds) || 0));
    var minutes = Math.floor(value / 60);
    var remainder = value % 60;
    if (minutes >= 60) {
      var hours = Math.floor(minutes / 60);
      return hours + ':' + String(minutes % 60).padStart(2, '0') + ':' + String(remainder).padStart(2, '0');
    }
    return String(minutes).padStart(2, '0') + ':' + String(remainder).padStart(2, '0');
  }

  function shortLanguage(code) {
    var map = {
      ja: '日', 'zh-CN': '中', 'zh-TW': '繁', en: '英', ko: '韩', fr: '法', de: '德',
      es: '西', ru: '俄', ar: '阿', pt: '葡', it: '意', th: '泰', vi: '越', id: '印尼',
      tr: '土', nl: '荷', pl: '波', uk: '乌', hi: '印', auto: '自动'
    };
    return map[code] || BT.Engines.language(code).label;
  }

  function languageLabel(code) {
    return BT.Engines.language(code).label;
  }

  function engineConfig() {
    return BT.Engines.getEngine(state.settings.engine);
  }

  function hasApiKey() {
    return !!String(state.settings.llm.apiKey || '').trim();
  }

  function effectiveChunkChars(engine, transport) {
    engine = engine || engineConfig();
    var cap = engine.id === 'google' && transport === 'get' ? 1200 : engine.chunkChars;
    var configured = Number(state.settings.chunkChars) || 0;
    if (!configured) return cap;
    // A configured value is treated as the target; allow a little room for
    // finishing the current sentence without exceeding the provider cap.
    return Math.max(100, Math.min(cap, Math.max(configured, Math.round(configured * 1.12))));
  }

  function targetChunkChars(engine, transport) {
    engine = engine || engineConfig();
    var max = effectiveChunkChars(engine, transport);
    var configured = Number(state.settings.chunkChars) || 0;
    var target = configured || engine.targetChars || max;
    target = Math.min(target, max);
    if (target >= max) target = Math.max(100, Math.floor(max * 0.92));
    return target;
  }

  function maxEncodedFor(engine, transport) {
    if (engine.id === 'google' && transport === 'get') return 7000;
    return engine.maxEncodedBytes;
  }

  function concurrencyFor(engine) {
    var max = engine.maxConcurrency || 5;
    return Math.max(1, Math.min(state.settings.concurrency, max));
  }

  function setGoogleHealth(health) {
    state.googleHealth = health;
    try {
      if (health) sessionStorage.setItem('boundless.googleHealth', JSON.stringify(health));
      else sessionStorage.removeItem('boundless.googleHealth');
    } catch (err) { /* private mode */ }
  }

  function restoreGoogleHealth() {
    try {
      var raw = sessionStorage.getItem('boundless.googleHealth');
      if (!raw) return;
      var health = JSON.parse(raw);
      if (health && health.until > Date.now()) state.googleHealth = health;
    } catch (err) { /* ignore */ }
  }

  function jobSignature() {
    return JSON.stringify({
      engine: state.settings.engine,
      source: state.settings.source,
      target: state.settings.target,
      style: state.settings.style,
      chunkChars: state.settings.chunkChars,
      lineMode: state.settings.lineMode,
      base: String(state.settings.llm.baseUrl || '').trim(),
      model: String(state.settings.llm.model || '').trim()
    });
  }

  function toast(message) {
    var element = $('toast');
    element.textContent = message;
    element.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { element.classList.remove('show'); }, 2800);
  }

  function populateLanguageSelects() {
    var source = $('sourceLang');
    var target = $('targetLang');
    var sourceValue = state.settings.source;
    var targetValue = state.settings.target;
    source.replaceChildren();
    target.replaceChildren();
    BT.Engines.LANGUAGES.forEach(function (language) {
      var option = node('option', null, language.label);
      option.value = language.code;
      source.appendChild(option);
      if (language.code !== 'auto') {
        var targetOption = node('option', null, language.label);
        targetOption.value = language.code;
        target.appendChild(targetOption);
      }
    });
    source.value = sourceValue;
    target.value = targetValue;
  }

  function renderEngineChips() {
    var container = $('engineChips');
    container.replaceChildren();
    ENGINE_ORDER.forEach(function (id) {
      var engine = BT.Engines.getEngine(id);
      var button = node('button', 'engine-chip');
      button.type = 'button';
      button.dataset.engine = id;
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', state.settings.engine === id ? 'true' : 'false');
      button.title = engine.name + ' · ' + engine.desc;
      button.appendChild(node('span', 'chip-dot'));
      button.appendChild(node('span', 'chip-name', engine.name));
      if (engine.id === 'llm' && !hasApiKey()) button.appendChild(node('span', 'chip-alert'));
      if (state.settings.engine === id) button.classList.add('active');
      container.appendChild(button);
    });
  }

  function renderEngineOptions() {
    var container = $('engineOptions');
    container.replaceChildren();
    ENGINE_ORDER.forEach(function (id) {
      var engine = BT.Engines.getEngine(id);
      var button = node('button', 'engine-option');
      button.type = 'button';
      button.dataset.engine = id;
      if (state.settings.engine === id) button.classList.add('active');
      button.setAttribute('aria-pressed', state.settings.engine === id ? 'true' : 'false');

      var radio = node('span', 'radio-dot');
      var text = node('div', 'option-text');
      var title = node('div', 'option-title');
      title.appendChild(node('strong', null, engine.name));
      title.appendChild(node('span', 'option-tag', engine.short));
      text.appendChild(title);
      text.appendChild(node('p', null, engine.desc));
      button.appendChild(radio);
      button.appendChild(text);
      container.appendChild(button);
    });
  }

  function populateProviders() {
    var select = $('llmProvider');
    select.replaceChildren();
    Object.keys(BT.Engines.PROVIDERS).forEach(function (id) {
      var provider = BT.Engines.PROVIDERS[id];
      var option = node('option', null, provider.label);
      option.value = id;
      select.appendChild(option);
    });
  }

  function populateStyles() {
    var select = $('styleSelect');
    select.replaceChildren();
    BT.Engines.STYLES.forEach(function (style) {
      var option = node('option', null, style.label);
      option.value = style.id;
      select.appendChild(option);
    });
  }

  function updateKeyLink() {
    var provider = BT.Engines.PROVIDERS[state.settings.llm.provider] || BT.Engines.PROVIDERS.custom;
    var link = $('keyLink');
    if (provider.keyUrl) {
      link.href = provider.keyUrl;
      link.classList.remove('hidden');
    } else {
      link.classList.add('hidden');
      link.removeAttribute('href');
    }
    var note = $('providerNote');
    if (note) note.textContent = provider.note || '';
  }

  function applyProviderFields(usePreset) {
    var provider = BT.Engines.PROVIDERS[state.settings.llm.provider] || BT.Engines.PROVIDERS.custom;
    if (usePreset && provider.id !== 'custom') {
      state.settings.llm.baseUrl = provider.baseUrl;
      state.settings.llm.model = provider.model;
      persistSettings();
    }
    $('llmBase').value = state.settings.llm.baseUrl;
    $('llmModel').value = state.settings.llm.model;
    $('llmKey').value = state.settings.llm.apiKey;
    updateKeyLink();
  }

  function refreshEngineUI() {
    var engine = engineConfig();
    var chips = document.querySelectorAll('#engineChips .engine-chip');
    chips.forEach(function (chip) {
      var active = chip.dataset.engine === state.settings.engine;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-checked', active ? 'true' : 'false');
    });
    var options = document.querySelectorAll('#engineOptions .engine-option');
    options.forEach(function (option) {
      var active = option.dataset.engine === state.settings.engine;
      option.classList.toggle('active', active);
      option.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    $('llmSection').classList.toggle('hidden', engine.id !== 'llm');
    $('mymemorySection').classList.toggle('hidden', engine.id !== 'mymemory');
    $('googleSection').classList.toggle('hidden', engine.id !== 'google');
    updateKeyLink();
    updateCtaNote();
    updateEngineHint();
    refreshRetryButton();
  }

  function updateCtaNote() {
    var source = languageLabel(state.settings.source);
    var target = languageLabel(state.settings.target);
    var engine = engineConfig();
    var note = source + ' → ' + target + ' · ' + engine.name;
    if (engine.id === 'mymemory') note += ' 免费额度';
    else if (engine.id === 'google') note += ' · 需可访问 Google';
    else note += hasApiKey() ? ' · 已配置 Key' : ' · 需要 API Key';
    $('ctaNote').textContent = note;
  }

  function updateEngineHint() {
    var hint = $('engineHint');
    if (!hint) return;
    var engine = engineConfig();
    var chars = $('inputText').value.length;
    var type = BT.Chunker.detectDocType($('inputText').value);
    var message = '';
    var action = 'llm';
    if (state.settings.lineMode && chars > 1000 && type === 'text') {
      message = '逐行翻译会把每一行单独发送，长文会明显变慢。建议关闭后按 4000 字合批。';
      action = 'disableLineMode';
    } else if (chars > 1200 && engine.id === 'mymemory') {
      message = 'MyMemory 每日免费额度有限，整篇长文建议换用 AI 大模型。';
    } else if (chars > 3000 && engine.id === 'google') {
      message = 'Google 免费接口可能限流，长文建议换用 AI 大模型。';
    }
    state.engineHintAction = action;
    if (!message) {
      hint.classList.add('hidden');
      return;
    }
    hint.classList.remove('hidden');
    $('engineHintText').textContent = message;
    $('engineHintBtn').textContent = action === 'disableLineMode'
      ? '关闭逐行'
      : (engine.id === 'llm' ? '去配置' : '切换并配置');
  }

  function applySettingsToUI() {
    $('sourceLang').value = state.settings.source;
    $('targetLang').value = state.settings.target;
    $('llmProvider').value = state.settings.llm.provider;
    $('styleSelect').value = state.settings.style;
    $('concurrency').value = String(state.settings.concurrency);
    $('concurrencyValue').textContent = String(state.settings.concurrency);
    $('chunkChars').value = state.settings.chunkChars ? String(state.settings.chunkChars) : '';
    $('lineMode').checked = !!state.settings.lineMode;
    $('mmEmail').value = state.settings.mymemoryEmail;
    $('googleProxy').value = state.settings.googleProxy;
    $('googleFallback').checked = state.settings.googleAutoFallback !== false;
    applyProviderFields(false);
    applyTheme(state.settings.theme);
    renderEngineChips();
    renderEngineOptions();
    refreshEngineUI();
    updateCounts();
  }

  function updateCounts() {
    var text = $('inputText').value;
    var chars = text.length;
    $('charCount').textContent = formatNumber(chars) + ' 字';
    var type = BT.Chunker.detectDocType(text);
    var badge = $('docBadge');
    if (type === 'srt' || type === 'vtt') {
      badge.textContent = type.toUpperCase() + ' 字幕';
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
    if (chars) {
      if (type === 'srt' || type === 'vtt') {
        $('chunkHint').textContent = '· 字幕逐条对齐';
        $('chunkHint').title = '字幕必须逐条保留时间轴，不按 4000 字合并';
      } else if (state.settings.lineMode) {
        $('chunkHint').textContent = '· 逐行模式';
        $('chunkHint').title = '逐行模式按行翻译；整篇长文建议关闭，速度会更快';
      } else {
        var target = targetChunkChars();
        var estimate = Math.max(1, Math.ceil(chars / target));
        $('chunkHint').textContent = '· 约 ' + estimate + ' 批（' + formatNumber(target) + ' 字/批）';
        $('chunkHint').title = '短段落会先合并成约 ' + formatNumber(target) + ' 字的批次，实际批次数可能更少';
      }
    } else {
      $('chunkHint').textContent = '';
      $('chunkHint').removeAttribute('title');
    }
    updateEngineHint();
  }

  function setBusy(busy) {
    state.busy = busy;
    $('translateBtn').disabled = busy;
    $('translateBtn').setAttribute('aria-busy', busy ? 'true' : 'false');
    $('translateBtn').querySelector('span').textContent = busy ? '翻译中…' : '开始翻译';
    $('cancelBtn').classList.toggle('hidden', !busy);
    $('sourceLang').disabled = busy;
    $('targetLang').disabled = busy;
    $('swapLang').disabled = busy;
    $('inputText').readOnly = busy;
    $('pasteBtn').disabled = busy;
    $('fileBtn').disabled = busy;
    $('clearBtn').disabled = busy;
    $('openSettings').disabled = busy;
    $('retryMissing').disabled = busy;
    document.querySelectorAll('.engine-chip, .engine-option').forEach(function (button) {
      button.disabled = busy;
    });
    if (busy) closeSettings();
  }

  function startTimer() {
    state.startedAt = Date.now();
    $('progressTime').textContent = '00:00';
    clearInterval(state.timer);
    state.timer = setInterval(function () {
      $('progressTime').textContent = formatClock((Date.now() - state.startedAt) / 1000);
    }, 1000);
  }

  function stopTimer() {
    clearInterval(state.timer);
    state.timer = null;
  }

  async function acquireWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      state.wakeLock = await navigator.wakeLock.request('screen');
    } catch (err) { /* iOS may deny; the tip explains it */ }
  }

  function releaseWakeLock() {
    if (state.wakeLock) {
      try { state.wakeLock.release(); } catch (err) { /* ignore */ }
      state.wakeLock = null;
    }
  }

  function setProgress(done, total, failed) {
    var percent = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    $('progressPct').textContent = percent + '%';
    $('progressBar').style.width = percent + '%';
    $('progressTrack').setAttribute('aria-valuenow', String(percent));
    var detail = '已译 ' + formatNumber(done) + ' / ' + formatNumber(total) + ' 批';
    if (failed) detail += ' · 失败 ' + formatNumber(failed);
    $('progressDetail').textContent = detail;
  }

  function scrollToElement(element) {
    if (!element) return;
    setTimeout(function () {
      try { element.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (err) { element.scrollIntoView(); }
    }, 60);
  }

  function scheduleDraftSave() {
    clearTimeout(state.draftTimer);
    state.draftTimer = setTimeout(function () { saveDraftNow(); }, 900);
  }

  async function saveDraftNow() {
    if (state.restoring) return;
    var text = $('inputText').value;
    var version = ++state.draftVersion;
    var payload = {
      text: text,
      source: state.settings.source,
      target: state.settings.target,
      engineId: state.settings.engine,
      updatedAt: Date.now(),
      result: state.result && state.result.textFor === text ? state.result : null
    };
    await BT.Store.saveDraft(payload);
    if (version !== state.draftVersion) {
      // A newer draft may have been queued while IndexedDB was writing.
      saveDraftNow();
    }
  }

  async function restoreDraft() {
    var draft = null;
    try { draft = await BT.Store.loadDraft(); } catch (err) { draft = null; }
    if (!draft || !draft.text || $('inputText').value.trim()) return;
    if (draft.updatedAt && Date.now() - draft.updatedAt > 1000 * 60 * 60 * 24 * 30) return;
    state.restoring = true;
    $('inputText').value = draft.text;
    if (draft.source === 'auto' || BT.Engines.language(draft.source).code === draft.source) {
      state.settings.source = draft.source;
    }
    if (draft.target !== 'auto' && BT.Engines.language(draft.target).code === draft.target) {
      state.settings.target = draft.target;
    }
    if (BT.Engines.ENGINES[draft.engineId]) state.settings.engine = draft.engineId;
    persistSettings();
    applySettingsToUI();
    state.restoring = false;
    updateCounts();
    if (draft.result && draft.result.textFor === draft.text) {
      state.result = draft.result;
      state.resultView = 'translated';
      renderResult();
      $('resultCard').classList.remove('hidden');
    }
    toast('已恢复上次的内容');
  }

  function resetSession() {
    state.doc = null;
    state.job = null;
    state.translations = new Map();
    state.failed = new Map();
    state.result = null;
    state.resultView = 'translated';
    $('resultCard').classList.add('hidden');
    $('progressCard').classList.add('hidden');
    $('progressCard').classList.remove('running');
    $('resultBody').replaceChildren();
    setResultView('translated', false);
  }

  function setInputText(text) {
    $('inputText').value = text;
    updateCounts();
    scheduleDraftSave();
  }

  function selectEngine(id) {
    if (state.busy) return;
    if (!BT.Engines.ENGINES[id]) return;
    state.settings.engine = id;
    persistSettings();
    refreshEngineUI();
    updateCounts();
    if (id === 'llm' && !hasApiKey()) {
      openSettings();
      setTimeout(function () { $('llmKey').focus(); }, 320);
    }
  }

  function swapLanguages() {
    if (state.busy) return;
    var source = state.settings.source;
    var target = state.settings.target;
    state.settings.source = target;
    state.settings.target = source === 'auto' ? (target === 'zh-CN' ? 'ja' : 'zh-CN') : source;
    if (state.settings.source === state.settings.target) state.settings.target = 'zh-CN' === state.settings.source ? 'en' : 'zh-CN';
    $('sourceLang').value = state.settings.source;
    $('targetLang').value = state.settings.target;
    state.settings.source = $('sourceLang').value;
    state.settings.target = $('targetLang').value;
    persistSettings();
    updateCtaNote();
    updateCounts();
    $('swapLang').classList.add('spinning');
    setTimeout(function () { $('swapLang').classList.remove('spinning'); }, 240);
  }

  function onSourceChange() {
    state.settings.source = $('sourceLang').value;
    if (state.settings.source !== 'auto' && state.settings.source === state.settings.target) {
      state.settings.target = state.settings.source === 'zh-CN' ? 'ja' : 'zh-CN';
      $('targetLang').value = state.settings.target;
    }
    persistSettings();
    updateCtaNote();
    updateCounts();
    refreshRetryButton();
  }

  function onTargetChange() {
    state.settings.target = $('targetLang').value;
    if (state.settings.target === state.settings.source) {
      state.settings.source = 'auto';
      $('sourceLang').value = 'auto';
    }
    persistSettings();
    updateCtaNote();
    updateCounts();
    refreshRetryButton();
  }

  function currentSignature() {
    return JSON.stringify({
      engine: state.settings.engine,
      source: state.settings.source,
      target: state.settings.target,
      style: state.settings.style,
      chunkChars: state.settings.chunkChars,
      lineMode: state.settings.lineMode,
      base: String(state.settings.llm.baseUrl || '').trim(),
      model: String(state.settings.llm.model || '').trim()
    });
  }

  function refreshRetryButton() {
    var button = $('retryMissing');
    if (!button) return;
    var result = state.result;
    var show = !!(result && result.missing > 0 && !state.busy && state.doc &&
      result.textFor === $('inputText').value && result.signature === currentSignature());
    button.classList.toggle('hidden', !show);
  }

  function rebuildJobForEngine(job, engineId, transport) {
    var meta = BT.Engines.getEngine(engineId);
    job.engine = {
      id: meta.id,
      name: meta.name,
      maxEncodedBytes: meta.maxEncodedBytes,
      maxConcurrency: meta.maxConcurrency
    };
    job.concurrency = concurrencyFor(meta);
    job.transport = transport || null;
    job.cacheKeys = new Map();
    var doc = BT.Chunker.buildDoc(job.text, {
      maxChars: effectiveChunkChars(meta, transport),
      targetChars: targetChunkChars(meta, transport),
      maxEncodedBytes: maxEncodedFor(meta, transport),
      mode: state.settings.lineMode ? 'line' : 'paragraph',
      groupShortParagraphs: true
    });
    job.doc = doc;
    job.total = BT.Chunker.flattenChunks(doc).length;
    state.doc = doc;
    state.translations = new Map();
    state.failed = new Map();
    $('progressTitle').textContent = '正在翻译';
    setProgress(0, job.total, 0);
    return BT.Chunker.flattenChunks(doc);
  }

  function switchJobToMyMemory(job) {
    return rebuildJobForEngine(job, 'mymemory', null);
  }

  async function resolveGoogleTransport(job) {
    var now = Date.now();
    if (state.googleHealth && state.googleHealth.until > now) {
      return state.googleHealth.ok
        ? { ok: true, transport: state.googleHealth.transport }
        : { ok: false, error: state.googleHealth.error };
    }

    $('progressTitle').textContent = '正在连接 Google';
    $('progressDetail').textContent = '检查接口可用性…';
    var controller = new AbortController();
    var onAbort = function () {
      try { controller.abort(); } catch (err) { /* ignore */ }
    };
    state.abort.signal.addEventListener('abort', onAbort, { once: true });
    var timer = setTimeout(onAbort, 5000);
    try {
      var transport = await BT.Engines.probeGoogle({
        source: job.source,
        target: job.target,
        settings: { googleProxy: job.googleProxy },
        signal: controller.signal
      });
      state.googleHealth = {
        ok: true,
        transport: transport,
        until: Date.now() + 5 * 60 * 1000
      };
      setGoogleHealth(state.googleHealth);
      return state.googleHealth;
    } catch (err) {
      if (state.abort.signal.aborted) return { ok: false, canceled: true };
      state.googleHealth = {
        ok: false,
        error: err && err.message ? err.message : 'Google 连接失败',
        until: Date.now() + 10 * 60 * 1000
      };
      setGoogleHealth(state.googleHealth);
      return state.googleHealth;
    } finally {
      clearTimeout(timer);
      state.abort.signal.removeEventListener('abort', onAbort);
    }
  }

  async function startTranslation(mode) {
    if (state.busy) return;
    var text = $('inputText').value;
    if (!text.trim()) {
      toast('请先粘贴或输入日文');
      $('inputText').focus();
      return;
    }
    if (state.settings.source !== 'auto' && state.settings.source === state.settings.target) {
      toast('原文和译文语言不能相同');
      return;
    }
    var engine = engineConfig();
    var retryEngineId = mode === 'retry' && state.result ? state.result.engineId : null;
    if (retryEngineId && BT.Engines.ENGINES[retryEngineId]) {
      engine = BT.Engines.getEngine(retryEngineId);
    }
    var retryTransport = mode === 'retry' && state.result ? state.result.transport : null;
    if (engine.needsKey && !hasApiKey()) {
      toast('AI 引擎需要先填写 API Key');
      openSettings();
      setTimeout(function () { $('llmKey').focus(); }, 320);
      return;
    }

    var doc;
    var chunks;
    var signature = currentSignature();
    if (mode === 'retry') {
      if (!state.doc || !state.result || state.result.signature !== signature ||
        state.result.textFor !== text) {
        toast('设置或原文已改变，请重新翻译');
        return;
      }
      doc = state.doc;
      var all = BT.Chunker.flattenChunks(doc);
      chunks = all.filter(function (chunk) { return !state.translations.has(chunk.id); });
      if (!chunks.length) {
        toast('所有段落都已经译完');
        return;
      }
      state.result = null;
      $('resultCard').classList.add('hidden');
    } else {
      try {
        doc = BT.Chunker.buildDoc(text, {
          maxChars: effectiveChunkChars(engine),
          targetChars: targetChunkChars(engine),
          maxEncodedBytes: engine.maxEncodedBytes,
          mode: state.settings.lineMode ? 'line' : 'paragraph',
          groupShortParagraphs: true
        });
      } catch (err) {
        toast('文本解析失败：' + err.message);
        return;
      }
      if (!doc.paragraphs.length) {
        toast('没有可翻译的文字');
        return;
      }
      state.doc = doc;
      state.translations = new Map();
      state.failed = new Map();
      state.result = null;
      $('resultCard').classList.add('hidden');
      chunks = BT.Chunker.flattenChunks(doc);
    }

    var job = {
      mode: mode,
      doc: doc,
      text: text,
      engine: {
        id: engine.id,
        name: engine.name,
        maxEncodedBytes: engine.maxEncodedBytes,
        maxConcurrency: engine.maxConcurrency
      },
      concurrency: concurrencyFor(engine),
      transport: retryTransport || null,
      fallbackFrom: mode === 'retry' && engine.id === 'mymemory' && state.settings.engine === 'google' ? 'google' : null,
      source: state.settings.source,
      target: state.settings.target,
      style: state.settings.style,
      signature: signature,
      llm: clone(state.settings.llm),
      mymemoryEmail: state.settings.mymemoryEmail,
      googleProxy: state.settings.googleProxy,
      startedAt: Date.now(),
      cacheKeys: new Map(),
      total: BT.Chunker.flattenChunks(doc).length
    };
    state.job = job;
    state.abort = new AbortController();
    setBusy(true);
    startTimer();
    acquireWakeLock();
    $('progressCard').classList.remove('hidden');
    $('progressCard').classList.add('running');
    $('progressTitle').textContent = mode === 'retry' ? '正在补译' : '正在翻译';
    setProgress(0, chunks.length, 0);
    scrollToElement($('progressCard'));

    if (mode !== 'retry' && job.engine.id === 'google' && state.settings.googleAutoFallback) {
      var resolution = await resolveGoogleTransport(job);
      if (resolution.canceled || state.abort.signal.aborted) {
        stopTimer();
        releaseWakeLock();
        state.abort = null;
        setBusy(false);
        $('progressCard').classList.add('hidden');
        $('progressCard').classList.remove('running');
        state.job = null;
        toast('已取消');
        return;
      }
      if (resolution.ok) {
        job.transport = resolution.transport;
        if (job.transport === 'get') chunks = rebuildJobForEngine(job, 'google', 'get');
        $('progressTitle').textContent = '正在翻译';
      } else {
        job.fallbackFrom = 'google';
        chunks = switchJobToMyMemory(job);
        toast('Google 连接失败，已自动改用 MyMemory');
      }
    } else if (job.engine.id === 'google' && state.googleHealth && state.googleHealth.ok) {
      job.transport = state.googleHealth.transport || null;
    }

    var run = null;
    var fatal = null;
    try {
      run = await BT.Pipeline.runJob({
        chunks: chunks,
        concurrency: job.concurrency,
        retries: 2,
        minGapMs: BT.Engines.getEngine(job.engine.id).minGapMs,
        timeoutMs: job.engine.id === 'llm' ? 180000 : (job.engine.id === 'google' ? 25000 : 30000),
        signal: state.abort.signal,
        getCached: async function (chunk) {
          return BT.Store.cacheGet(await cacheKeyFor(job, chunk));
        },
        setCached: async function (chunk, value) {
          return BT.Store.cacheSet(await cacheKeyFor(job, chunk), value);
        },
        translate: async function (chunk, context) {
          return BT.Engines.translate(job.engine.id, chunk.text, {
            source: job.source,
            target: job.target,
            settings: {
              style: job.style,
              llm: job.llm,
              mymemoryEmail: job.mymemoryEmail,
              googleProxy: job.googleProxy,
              googleTransport: job.transport
            },
            signal: context.signal
          });
        },
        onProgress: function (progress) {
          setProgress(progress.done, progress.total, progress.failed);
        }
      });
    } catch (err) {
      fatal = err;
    }

    if (run) {
      run.translations.forEach(function (value, key) { state.translations.set(key, value); });
      state.failed = run.failed;
    }
    if (job.engine.id === 'google') {
      if (run && run.failed && run.failed.size >= 2) {
        setGoogleHealth({ ok: false, until: Date.now() + 10 * 60 * 1000 });
      } else if (run && run.failed && run.failed.size === 0) {
        setGoogleHealth({
          ok: true,
          transport: job.transport,
          until: Date.now() + 5 * 60 * 1000
        });
      }
    }
    stopTimer();
    releaseWakeLock();
    state.abort = null;
    setBusy(false);
    $('progressCard').classList.remove('running');
    $('progressCard').classList.add('hidden');

    if (!run && !state.translations.size) {
      toast(fatal && fatal.message ? fatal.message : '翻译失败，请稍后重试');
      state.job = null;
      return;
    }
    if (run && run.aborted && !state.translations.size) {
      toast('已取消');
      state.job = null;
      return;
    }

    var result = buildResult(job, run ? run.aborted : false, fatal);
    state.result = result;
    state.job = null;
    renderResult();
    $('resultCard').classList.remove('hidden');
    saveDraftNow();
    scrollToElement($('resultCard'));

    if (result.aborted) {
      toast('已取消，完成 ' + formatNumber(result.total - result.missing) + ' / ' + formatNumber(result.total) + ' 批');
    } else if (result.missing > 0) {
      toast('完成 ' + formatNumber(result.total - result.missing) + ' / ' + formatNumber(result.total) + ' 批');
    } else {
      toast('翻译完成 · ' + formatNumber(result.total) + ' 批 · ' + formatClock(result.seconds));
    }
  }

  async function cacheKeyFor(job, chunk) {
    if (job.cacheKeys.has(chunk.text)) return job.cacheKeys.get(chunk.text);
    var keyPromise = BT.Store.cacheKey([
      job.engine.id,
      job.llm.baseUrl,
      job.llm.model,
      job.source,
      job.target,
      job.style,
      chunk.text
    ]);
    job.cacheKeys.set(chunk.text, keyPromise);
    return keyPromise;
  }

  function buildResult(job, aborted, fatal) {
    var allChunks = BT.Chunker.flattenChunks(job.doc);
    var missingChunks = allChunks.filter(function (chunk) { return !state.translations.has(chunk.id); });
    var isSubtitle = job.doc.type === 'srt' || job.doc.type === 'vtt';
    var pairs = [];
    job.doc.paragraphs.forEach(function (paragraph) {
      var translation = BT.Chunker.translateParagraph(paragraph, state.translations, job.target, false);
      var timing = '';
      if (paragraph.cueIndex != null && job.doc.subtitle && job.doc.subtitle.cues[paragraph.cueIndex]) {
        timing = job.doc.subtitle.cues[paragraph.cueIndex].timing.split('-->')[0].trim();
      }
      var grouped = BT.Chunker.splitGroupedTranslation(paragraph, translation);
      if (grouped) {
        grouped.forEach(function (pair, index) {
          pairs.push({
            source: pair.source,
            translation: pair.translation,
            time: index === 0 ? timing : ''
          });
        });
      } else {
        pairs.push({ source: paragraph.source, translation: translation, time: timing });
      }
    });
    var exportText = isSubtitle
      ? BT.Chunker.assembleSubtitle(job.doc, state.translations, job.target)
      : BT.Chunker.assembleText(job.doc, state.translations, job.target, { fallbackSource: true });
    var plainText = isSubtitle
      ? BT.Chunker.assemblePlain(job.doc, state.translations, job.target, { fallbackSource: false })
      : exportText;
    var translatedChars = pairs.reduce(function (sum, pair) {
      return sum + pair.translation.replace(/\s/g, '').length;
    }, 0);
    var firstError = state.failed.values().next().value;
    var errorSample = firstError ? String(firstError.message || firstError).slice(0, 120) : '';
    if (fatal && !errorSample) errorSample = String(fatal.message || fatal).slice(0, 120);
    return {
      textFor: job.text,
      signature: job.signature,
      type: job.doc.type,
      subtitle: isSubtitle,
      pairs: pairs,
      exportText: exportText,
      plainText: plainText,
      stats: { translatedChars: translatedChars },
      total: allChunks.length,
      missing: missingChunks.length,
      aborted: !!aborted,
      seconds: Math.max(1, Math.round((Date.now() - job.startedAt) / 1000)),
      engineName: job.engine.name + (job.fallbackFrom ? ' · Google 降级' : ''),
      engineId: job.engine.id,
      transport: job.transport || null,
      badge: shortLanguage(job.source) + ' → ' + shortLanguage(job.target),
      errorSample: errorSample
    };
  }

  function setResultView(view, rerender) {
    state.resultView = view === 'bilingual' ? 'bilingual' : 'translated';
    document.querySelectorAll('.view-tabs button').forEach(function (button) {
      var active = button.dataset.view === state.resultView;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (rerender !== false && state.result) renderResult();
  }

  function renderResult() {
    var result = state.result;
    if (!result) {
      $('resultCard').classList.add('hidden');
      return;
    }
    var title = result.aborted ? '已暂停' : result.missing ? '部分完成' : '翻译完成';
    $('resultTitle').textContent = title;
    $('resultKicker').textContent = (result.aborted ? 'PAUSED' : result.missing ? 'PARTIAL' : 'DONE') +
      ' · ' + formatClock(result.seconds);
    $('resultBadge').textContent = result.badge;

    var notice = $('resultNotice');
    if (result.missing > 0) {
      notice.classList.remove('hidden');
      var text = result.aborted
        ? '已取消：完成 ' + formatNumber(result.total - result.missing) + ' / ' + formatNumber(result.total) + ' 批。'
        : '有 ' + formatNumber(result.missing) + ' 批未完成。' + (result.errorSample ? ' ' + result.errorSample : '');
      $('noticeText').textContent = text;
    } else {
      notice.classList.add('hidden');
    }
    refreshRetryButton();

    var body = $('resultBody');
    body.replaceChildren();
    if (!result.pairs.length) {
      body.appendChild(node('p', 'paragraph', '没有可显示的译文。'));
    } else if (state.resultView === 'bilingual') {
      result.pairs.forEach(function (pair) {
        var wrapper = node('div', 'pair');
        var source = node('p', 'source');
        if (pair.time) source.appendChild(node('span', 'cue-time', pair.time));
        source.appendChild(document.createTextNode(pair.source));
        var translation = node('p', 'translation' + (pair.translation ? '' : ' empty'),
          pair.translation || '（未翻译）');
        wrapper.appendChild(source);
        wrapper.appendChild(translation);
        body.appendChild(wrapper);
      });
    } else {
      result.pairs.forEach(function (pair) {
        var paragraph = node('p', 'paragraph');
        if (pair.time) paragraph.appendChild(node('span', 'cue-time', pair.time));
        paragraph.appendChild(document.createTextNode(pair.translation || '（未翻译）'));
        if (!pair.translation) paragraph.classList.add('empty');
        body.appendChild(paragraph);
      });
    }

    var batchLabel = formatNumber(result.total) + ' 个翻译批次';
    if (!result.subtitle && result.total < result.pairs.length) batchLabel += '（已合并）';
    var stats = result.subtitle
      ? formatNumber(result.pairs.length) + ' 条字幕 · ' + batchLabel + ' · 译文 ' + formatNumber(result.stats.translatedChars) + ' 字'
      : formatNumber(result.pairs.length) + ' 段原文 · ' + batchLabel + ' · 译文 ' + formatNumber(result.stats.translatedChars) + ' 字';
    if (result.missing) stats += ' · 未完成 ' + formatNumber(result.missing) + ' 批';
    $('resultStats').textContent = stats;
    $('resultEngine').textContent = result.engineName + ' · ' + formatClock(result.seconds);
    setResultView(state.resultView, false);
  }

  function bilingualText(result) {
    return result.pairs.map(function (pair) {
      var time = pair.time ? '[' + pair.time + '] ' : '';
      return time + pair.source + '\n\n' + (pair.translation || '（未翻译）');
    }).join('\n\n---\n\n');
  }

  function currentOutputText() {
    if (!state.result) return '';
    if (state.resultView === 'bilingual') return bilingualText(state.result);
    return state.result.subtitle ? state.result.plainText : state.result.exportText;
  }

  async function copyText(text) {
    if (!text) { toast('没有可复制的内容'); return false; }
    try {
      await navigator.clipboard.writeText(text);
      toast('已复制到剪贴板');
      return true;
    } catch (err) {
      try {
        var area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        var ok = document.execCommand('copy');
        area.remove();
        toast(ok ? '已复制到剪贴板' : '复制失败，请长按选择');
        return ok;
      } catch (fallbackErr) {
        toast('复制失败，请长按选择');
        return false;
      }
    }
  }

  async function shareResult() {
    var text = currentOutputText();
    if (!text) return;
    if (navigator.share) {
      try {
        await navigator.share({ title: '无界译 · 日译中', text: text });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    copyText(text);
  }

  function downloadResult() {
    var result = state.result;
    if (!result) return;
    var stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    var text;
    var extension;
    if (state.resultView === 'bilingual') {
      text = '# 无界译 · ' + result.badge + '\n\n' + bilingualText(result);
      extension = 'md';
    } else if (result.subtitle) {
      text = result.exportText;
      extension = result.type;
    } else {
      text = result.exportText;
      extension = 'txt';
    }
    var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = '无界译-' + stamp + '.' + extension;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    toast('已导出 ' + extension.toUpperCase() + ' 文件');
  }

  function openSettings() {
    if (state.busy || state.settingsOpen) {
      if (state.settingsOpen) return;
      return;
    }
    state.settingsOpen = true;
    state.lastFocus = document.activeElement;
    clearTimeout(state.sheetCloseTimer);
    refreshCacheInfo();
    $('settingsSheet').hidden = false;
    document.body.classList.add('sheet-open');
    requestAnimationFrame(function () {
      $('settingsSheet').classList.add('open');
      setTimeout(function () { $('settingsTitle').focus({ preventScroll: true }); }, 120);
    });
  }

  function closeSettings() {
    if (!state.settingsOpen) return;
    state.settingsOpen = false;
    $('settingsSheet').classList.remove('open');
    document.body.classList.remove('sheet-open');
    clearTimeout(state.sheetCloseTimer);
    state.sheetCloseTimer = setTimeout(function () {
      $('settingsSheet').hidden = true;
      if (!state.busy) refreshEngineUI();
      if (state.lastFocus && state.lastFocus.focus) {
        try { state.lastFocus.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
      }
    }, 250);
  }

  async function refreshCacheInfo() {
    try {
      var count = await BT.Store.cacheCount();
      $('cacheInfo').textContent = count ? formatNumber(count) + ' 条' : '暂无缓存';
    } catch (err) {
      $('cacheInfo').textContent = '统计失败';
    }
  }

  async function testApi() {
    if (!hasApiKey()) {
      setTestResult('请先填写 API Key', 'error');
      return;
    }
    var button = $('testApi');
    button.disabled = true;
    setTestResult('连接中…', '');
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 25000);
    try {
      var result = await BT.Engines.translate('llm', 'こんにちは、世界。', {
        source: 'ja',
        target: state.settings.target === 'ja' ? 'zh-CN' : state.settings.target,
        settings: {
          style: state.settings.style,
          llm: state.settings.llm
        },
        signal: controller.signal
      });
      setTestResult('连接成功 · ' + String(result).slice(0, 36), 'ok');
    } catch (err) {
      setTestResult(err && err.name === 'AbortError' ? '连接超时' : (err.message || '连接失败'), 'error');
    } finally {
      clearTimeout(timer);
      button.disabled = false;
    }
  }

  function setTestResult(message, type) {
    var element = $('testResult');
    element.textContent = message;
    element.className = 'test-result' + (type ? ' ' + type : '');
  }

  function bindEvents() {
    $('inputText').addEventListener('input', function () {
      if (state.busy) return;
      clearTimeout(state.countTimer);
      state.countTimer = setTimeout(function () {
        updateCounts();
        refreshRetryButton();
      }, 120);
      scheduleDraftSave();
    });

    $('pasteBtn').addEventListener('click', async function () {
      if (state.busy) return;
      try {
        var text = await navigator.clipboard.readText();
        if (!text || !text.trim()) { toast('剪贴板里没有文字'); return; }
        var current = $('inputText').value;
        setInputText(current ? current.replace(/\s+$/, '') + '\n\n' + text : text);
        resetSession();
        $('inputText').focus();
        toast('已粘贴');
      } catch (err) {
        toast('无法读取剪贴板，请长按输入框粘贴');
      }
    });

    $('clearBtn').addEventListener('click', function () {
      if (state.busy) return;
      if (!$('inputText').value && !state.result) return;
      if (!window.confirm('清空当前输入和译文？')) return;
      $('inputText').value = '';
      resetSession();
      BT.Store.clearDraft();
      updateCounts();
      toast('已清空');
    });

    $('fileBtn').addEventListener('click', function () { $('fileInput').click(); });
    $('fileInput').addEventListener('change', function () {
      var file = $('fileInput').files && $('fileInput').files[0];
      $('fileInput').value = '';
      if (file) importFile(file);
    });

    $('swapLang').addEventListener('click', swapLanguages);
    $('sourceLang').addEventListener('change', onSourceChange);
    $('targetLang').addEventListener('change', onTargetChange);

    $('translateBtn').addEventListener('click', function () {
      $('inputText').blur();
      startTranslation('new');
    });
    $('cancelBtn').addEventListener('click', function () {
      if (state.abort) {
        state.abort.abort();
        toast('正在取消…');
      }
    });
    $('retryMissing').addEventListener('click', function () { startTranslation('retry'); });

    $('engineChips').addEventListener('click', function (event) {
      var chip = event.target.closest('.engine-chip');
      if (chip) selectEngine(chip.dataset.engine);
    });
    $('engineOptions').addEventListener('click', function (event) {
      var option = event.target.closest('.engine-option');
      if (option) selectEngine(option.dataset.engine);
    });
    $('engineHintBtn').addEventListener('click', function () {
      if (state.engineHintAction === 'disableLineMode') {
        state.settings.lineMode = false;
        $('lineMode').checked = false;
        persistSettings();
        updateCounts();
        toast('已关闭逐行翻译，将按约 4000 字合批');
        return;
      }
      state.settings.engine = 'llm';
      persistSettings();
      refreshEngineUI();
      if (!hasApiKey()) {
        openSettings();
        setTimeout(function () { $('llmKey').focus(); }, 320);
      } else {
        toast('已切换到 AI 大模型');
      }
    });

    $('openSettings').addEventListener('click', openSettings);
    $('settingsSheet').addEventListener('click', function (event) {
      if (event.target.closest('[data-close]')) closeSettings();
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && state.settingsOpen) closeSettings();
    });

    $('viewTabs');
    document.querySelectorAll('.view-tabs button').forEach(function (button) {
      button.addEventListener('click', function () { setResultView(button.dataset.view, true); });
    });
    $('copyBtn').addEventListener('click', function () { copyText(currentOutputText()); });
    $('shareBtn').addEventListener('click', shareResult);
    $('downloadBtn').addEventListener('click', downloadResult);

    $('llmProvider').addEventListener('change', function () {
      state.settings.llm.provider = $('llmProvider').value;
      applyProviderFields(true);
      persistSettings();
      refreshEngineUI();
      renderEngineChips();
    });
    ['llmBase', 'llmModel', 'llmKey'].forEach(function (id) {
      $(id).addEventListener('input', function () {
        if (id === 'llmBase') state.settings.llm.baseUrl = $('llmBase').value.trim();
        if (id === 'llmModel') state.settings.llm.model = $('llmModel').value.trim();
        if (id === 'llmKey') state.settings.llm.apiKey = $('llmKey').value.trim();
        persistSettings();
        if (id === 'llmKey') {
          updateCtaNote();
          renderEngineChips();
        }
        refreshRetryButton();
      });
    });
    $('toggleKey').addEventListener('click', function () {
      var input = $('llmKey');
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      $('toggleKey').textContent = show ? '隐藏' : '显示';
    });
    $('testApi').addEventListener('click', testApi);

    $('mmEmail').addEventListener('input', function () {
      state.settings.mymemoryEmail = $('mmEmail').value.trim();
      persistSettings();
    });
    $('googleProxy').addEventListener('input', function () {
      state.settings.googleProxy = $('googleProxy').value.trim();
      setGoogleHealth(null);
      persistSettings();
    });
    $('googleFallback').addEventListener('change', function () {
      state.settings.googleAutoFallback = $('googleFallback').checked;
      if (state.settings.googleAutoFallback) setGoogleHealth(null);
      persistSettings();
    });
    $('styleSelect').addEventListener('change', function () {
      state.settings.style = $('styleSelect').value;
      persistSettings();
      refreshRetryButton();
    });
    $('concurrency').addEventListener('input', function () {
      state.settings.concurrency = Number($('concurrency').value) || 3;
      $('concurrencyValue').textContent = String(state.settings.concurrency);
      persistSettings();
    });
    $('chunkChars').addEventListener('change', function () {
      var value = Number($('chunkChars').value) || 0;
      value = value ? Math.max(100, Math.min(8000, value)) : 0;
      state.settings.chunkChars = value;
      $('chunkChars').value = value ? String(value) : '';
      persistSettings();
      updateCounts();
      refreshRetryButton();
    });
    $('lineMode').addEventListener('change', function () {
      state.settings.lineMode = $('lineMode').checked;
      persistSettings();
      refreshRetryButton();
    });
    $('themeOptions').addEventListener('click', function (event) {
      var button = event.target.closest('button[data-theme]');
      if (!button) return;
      state.settings.theme = button.dataset.theme;
      applyTheme(state.settings.theme);
      persistSettings();
    });
    $('clearCache').addEventListener('click', async function () {
      if (!window.confirm('清除所有本地翻译缓存？')) return;
      await BT.Store.cacheClear();
      await refreshCacheInfo();
      toast('缓存已清除');
    });
    $('clearDraft').addEventListener('click', async function () {
      if (!window.confirm('清除本地草稿？（当前页面内容不会消失）')) return;
      await BT.Store.clearDraft();
      toast('本地草稿已清除');
    });

    $('dismissInstall').addEventListener('click', function () {
      state.settings.installTipDismissed = true;
      persistSettings();
      $('installTip').classList.add('hidden');
    });

    var composer = $('composer');
    ['dragenter', 'dragover'].forEach(function (type) {
      composer.addEventListener(type, function (event) {
        event.preventDefault();
        if (!state.busy) composer.classList.add('dragging');
      });
    });
    composer.addEventListener('dragleave', function (event) {
      if (!composer.contains(event.relatedTarget)) composer.classList.remove('dragging');
    });
    composer.addEventListener('drop', function (event) {
      event.preventDefault();
      composer.classList.remove('dragging');
      var file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
      if (file) importFile(file);
    });

    window.addEventListener('beforeunload', function (event) {
      if (state.busy) {
        event.preventDefault();
        event.returnValue = '';
      }
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && state.busy && !state.wakeLock) acquireWakeLock();
    });
  }

  async function importFile(file) {
    if (state.busy) return;
    if (file.size > 8 * 1024 * 1024) {
      toast('文件超过 8 MB，建议拆分后再导入');
      return;
    }
    try {
      var text = await readFileText(file);
      if (!text || !text.trim()) {
        toast('这个文件里没有可读取的文字');
        return;
      }
      $('inputText').value = text;
      resetSession();
      updateCounts();
      scheduleDraftSave();
      var type = BT.Chunker.detectDocType(text);
      toast('已导入 ' + file.name + (type === 'srt' || type === 'vtt' ? ' · 识别为字幕' : ''));
    } catch (err) {
      toast('读取文件失败，请确认是纯文本文件');
    }
  }

  async function readFileText(file) {
    if (file.arrayBuffer) {
      var buffer = await file.arrayBuffer();
      var bytes = new Uint8Array(buffer);
      var utf8 = new TextDecoder('utf-8').decode(bytes);
      var bad = (utf8.match(/\uFFFD/g) || []).length;
      if (bad > 0) {
        try {
          var sjis = new TextDecoder('shift_jis').decode(bytes);
          var badSjis = (sjis.match(/\uFFFD/g) || []).length;
          if (badSjis < bad) return sjis;
        } catch (err) { /* TextDecoder may not support shift_jis */ }
      }
      return utf8;
    }
    if (file.text) return file.text();
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(reader.error); };
      reader.readAsText(file, 'utf-8');
    });
  }

  function setupInstallTip() {
    if (state.settings.installTipDismissed || !isIOS() || isStandalone()) return;
    $('installTip').classList.remove('hidden');
  }

  function registerServiceWorker() {
    if (window.__BT_SINGLE_FILE__) return;
    var secure = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!secure || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('./sw.js').catch(function () {
      /* offline shell is optional */
    });
  }

  async function init() {
    state.settings = normalizeSettings(BT.Store.loadSettings());
    restoreGoogleHealth();
    applyTheme(state.settings.theme);
    populateLanguageSelects();
    populateProviders();
    populateStyles();
    renderEngineChips();
    renderEngineOptions();
    applySettingsToUI();
    bindEvents();
    updateCounts();
    setupInstallTip();
    registerServiceWorker();
    await restoreDraft();
  }

  init();
})();
