// Market Scan — мгновенная оценка предметов по фото.
// Режимы: LIVE (непрерывный поток с камеры) и ФОТО (1–3 кадра).
(function () {
  'use strict';

  // На Netlify прокси рядом (/api/scan); на зеркале GitHub Pages — функция на Netlify (CORS открыт).
  const NETLIFY_API = 'https://astra-market-scan.netlify.app/api/scan';
  const DEFAULT_ENDPOINT = /github\.io$/i.test(location.hostname) ? NETLIFY_API : '/api/scan';
  const state = {
    mode: 'live',
    running: false,
    stream: null,
    track: null,
    busy: false,
    lastSent: 0,
    cooldownMs: 900,
    cooldownDefault: 900,
    model: 'gemma-4-26b',
    endpoint: DEFAULT_ENDPOINT,
    history: loadJSON('ms_history', []),
    photos: [],
    lastFrame: null,
    lastSig: null,
    lastCardAt: 0,
    reqSeq: 0,
    failStreak: 0,
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    video: $('video'), photo: $('photoPreview'), frame: $('frame'),
    hint: $('stageHint'), status: $('status'), statusText: $('statusText'),
    liveDot: $('liveDot'), modeLabel: $('modeLabel'), torch: $('torchBtn'),
    card: $('card'), cName: $('cName'), cSub: $('cSub'), cConf: $('cConf'),
    cPrice: $('cPrice'), cQuick: $('cQuick'), cAuth: $('cAuth'), cCat: $('cCat'),
    cEra: $('cEra'), cCondition: $('cCondition'), cNote: $('cNote'), cSigns: $('cSigns'),
    btnDeep: $('btnDeep'), btnAgain: $('btnAgain'),
    btnLife: $('btnLife'), btnPhoto: $('btnPhoto'), btnShoot: $('btnShoot'),
    fileInput: $('fileInput'), fileGallery: $('fileInputGallery'),
    thumbs: $('thumbs'), sheet: $('sheet'), sheetTitle: $('sheetTitle'),
    sheetBody: $('sheetBody'), sheetClose: $('sheetClose'),
    btnHistory: $('btnHistory'), btnSettings: $('btnSettings'), toast: $('toast'),
  };

  function loadJSON(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } }
  function saveJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }

  function toast(msg, ms = 2200) {
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.toast.classList.add('hidden'), ms);
  }

  function setStatus(kind, text) {
    el.status.className = 'status ' + kind;
    el.statusText.textContent = text;
  }

  // ---------- Камера ----------
  async function startCamera() {
    if (state.stream) return true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('Камера недоступна. Нужен HTTPS и разрешение.');
      setStatus('err', 'Нет камеры');
      return false;
    }
    try {
      state.stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 1280 } },
      });
      state.track = state.stream.getVideoTracks()[0];
      el.video.srcObject = state.stream;
      await el.video.play().catch(() => {});
      el.video.classList.remove('hidden');
      el.photo.classList.add('hidden');
      el.liveDot.classList.remove('off');
      el.modeLabel.textContent = 'Market scan';
      if (state.track && state.track.getCapabilities && state.track.getCapabilities().torch) {
        el.torch.classList.remove('hidden');
      } else {
        el.torch.classList.add('hidden');
      }
      return true;
    } catch (e) {
      const name = (e && e.name) || '';
      let msg = 'Нет доступа к камере';
      if (name === 'NotAllowedError') msg = 'Разрешите камеру в настройках браузера';
      else if (name === 'NotFoundError') msg = 'Камера не найдена';
      else if (name === 'NotReadableError') msg = 'Камера занята другим приложением';
      setStatus('err', msg);
      toast(msg, 3200);
      return false;
    }
  }

  function stopCamera() {
    if (state.stream) {
      state.stream.getTracks().forEach((t) => t.stop());
      state.stream = null; state.track = null;
    }
    el.video.classList.add('hidden');
    el.torch.classList.add('hidden');
    el.liveDot.classList.add('off');
  }

  async function toggleTorch() {
    if (!state.track) return;
    const cur = state.track.getSettings ? state.track.getSettings() : {};
    try {
      await state.track.applyConstraints({ advanced: [{ torch: !cur.torch }] });
      el.torch.classList.toggle('on');
    } catch { toast('Вспышка недоступна'); }
  }

  // ---------- Кадры ----------
  function captureFrame(maxSide = 512, quality = 0.62) {
    const v = el.video;
    if (!v.videoWidth) return null;
    const s = Math.min(1, maxSide / Math.max(v.videoWidth, v.videoHeight));
    const w = Math.max(1, Math.round(v.videoWidth * s));
    const h = Math.max(1, Math.round(v.videoHeight * s));
    const c = captureFrame._c || (captureFrame._c = document.createElement('canvas'));
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(v, 0, 0, w, h);
    const dataUrl = c.toDataURL('image/jpeg', quality);
    // подпись кадра 16x16 (для пропуска одинаковых кадров)
    const sc = captureFrame._s || (captureFrame._s = document.createElement('canvas'));
    sc.width = 16; sc.height = 16;
    const sctx = sc.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(c, 0, 0, 16, 16);
    const px = sctx.getImageData(0, 0, 16, 16).data;
    const sig = new Uint8Array(256);
    for (let i = 0, j = 0; i < px.length; i += 4, j++) sig[j] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
    return { dataUrl, base64: dataUrl.split(',')[1], sig };
  }

  function sameScene(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
    return diff / a.length < 4.5; // средняя разница яркости < 4.5/255 — та же сцена
  }

  // ---------- Запрос к прокси ----------
  // Сеть бывает рваной (школьный Wi-Fi до Netlify): 1 попытка = не дольше timeoutMs, всего до 3 попыток.
  function fetchWithTimeout(url, opts, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    return fetch(url, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(timer));
  }

  async function scanRequest(images, opts = {}) {
    const body = JSON.stringify({
      images: images.map((b64) => ({ data: b64 })),
      model: opts.model || state.model,
      mode: opts.mode || state.mode,
    });
    const fast = (opts.model || state.model) !== 'deepseek-v4-flash';
    const perTry = fast ? 8000 : 16000;
    const attempts = opts.attempts || 3;
    const t0 = performance.now();
    let lastErr = null;
    for (let a = 0; a < attempts; a++) {
      if (a > 0) await new Promise((r) => setTimeout(r, 250));
      let res;
      try {
        res = await fetchWithTimeout(state.endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }, perTry);
      } catch (e) {
        lastErr = new Error(e.name === 'AbortError' ? 'Нет ответа от сервера' : 'Нет связи с сервером');
        continue;
      }
      const txt = await res.text().catch(() => '');
      let j;
      try { j = JSON.parse(txt); } catch { lastErr = new Error('Сервер вернул не JSON: ' + txt.slice(0, 60)); continue; }
      if (res.status >= 500) { lastErr = new Error(j.message || ('HTTP ' + res.status)); continue; }
      if (!res.ok || j.error) throw new Error(j.message || j.error || ('HTTP ' + res.status));
      j._ms = Math.round(performance.now() - t0);
      return j;
    }
    throw lastErr || new Error('Сеть недоступна');
  }

  // ---------- Карточка ----------
  function fmtPrice(low, high) {
    if (!low && !high) return '—';
    low = Number(low) || 0; high = Number(high) || 0;
    if (high < low) { const t = low; low = high; high = t; }
    const f = (n) => n >= 1000 ? '$' + (n / 1000).toFixed(n % 1000 ? 1 : 0) + 'k' : '$' + Math.round(n);
    if (!high || Math.abs(high - low) < 1) return f(low);
    return f(low) + '–' + f(high).replace('$', '');
  }

  function renderCard(r) {
    el.card.classList.remove('hidden');
    el.cName.textContent = r.name || r.category || 'Предмет';
    const sub = [r.brand, r.origin, r.era].filter(Boolean).join(' · ');
    el.cSub.textContent = sub || '—';
    const conf = Math.round((Number(r.confidence) || 0) * 100);
    el.cConf.textContent = 'уверенность ' + conf + '%';
    el.cPrice.textContent = fmtPrice(r.price_usd_low, r.price_usd_high);
    const low = Number(r.price_usd_low) || 0, high = Number(r.price_usd_high) || 0;
    const quick = Number(r.quick_sale_usd) || Math.round(low + (high - low) * 0.35);
    el.cQuick.textContent = low || high ? '~$' + quick : '—';
    const auth = (r.authenticity || 'unknown').toLowerCase();
    el.cAuth.textContent = auth === 'original' ? 'Оригинал' : auth === 'replica' ? 'Копия / реплика' : 'Подлинность ?';
    el.cAuth.className = 'badge' + (auth === 'original' ? '' : auth === 'replica' ? ' bad' : ' warn');
    el.cCat.textContent = r.category || '—';
    el.cCat.className = 'badge soft';
    el.cEra.textContent = r.era || '—';
    el.cEra.className = 'badge soft';
    el.cCondition.textContent = r.condition ? 'Состояние: ' + r.condition : '';
    el.cNote.textContent = r.note || '';
    el.cSigns.innerHTML = '';
    (Array.isArray(r.signs) ? r.signs : []).slice(0, 6).forEach((s) => {
      const li = document.createElement('li'); li.textContent = s; el.cSigns.appendChild(li);
    });
  }

  function addHistory(r, thumb) {
    const item = {
      t: Date.now(), name: r.name || r.category || 'Предмет', brand: r.brand || '',
      low: r.price_usd_low, high: r.price_usd_high, thumb: thumb || '',
    };
    state.history.unshift(item);
    if (state.history.length > 40) state.history.length = 40;
    saveJSON('ms_history', state.history);
  }

  // ---------- LIVE ----------
  async function liveTick() {
    if (!state.running || state.mode !== 'live') return;
    if (state.busy) { setTimeout(liveTick, 100); return; }
    const now = performance.now();
    if (now - state.lastSent < state.cooldownMs) { setTimeout(liveTick, 50); return; }
    const frame = captureFrame(512, 0.62);
    if (!frame) { setTimeout(liveTick, 250); return; }
    // если сцена не поменялась — не гоняем запрос впустую
    if (state.lastSig && sameScene(frame.sig, state.lastSig) && state.lastCardAt && (now - state.lastCardAt < 9000)) {
      setTimeout(liveTick, 220); return;
    }
    state.lastSig = frame.sig;
    state.lastFrame = frame.base64;
    state.busy = true;
    state.lastSent = now;
    const seq = ++state.reqSeq;
    el.frame.classList.add('scanning');
    setStatus('busy', 'Смотрю…');
    try {
      const r = await scanRequest([frame.base64], { mode: 'live' });
      if (seq !== state.reqSeq) return;
      if (r.is_item === false || !r.name) {
        setStatus('idle', 'Наведите на предмет');
        el.card.classList.add('hidden');
      } else {
        renderCard(r);
        state.lastCardAt = Date.now();
        setStatus('ok', 'Готово · ' + r._ms + ' мс');
        el.hint.classList.add('hidden');
        addHistory(r, frame.dataUrl);
      }
      state.failStreak = 0;
    } catch (e) {
      if (seq !== state.reqSeq) return;
      state.failStreak++;
      setStatus('err', String(e.message || e).slice(0, 48));
      if (state.failStreak > 2) state.cooldownMs = Math.min(4000, state.cooldownMs + 500);
    } finally {
      state.busy = false;
      el.frame.classList.remove('scanning');
      if (state.running && state.mode === 'live') setTimeout(liveTick, 50);
    }
  }

  function startLive() {
    if (state.running) return;
    state.running = true;
    state.cooldownMs = state.cooldownDefault;
    state.lastSent = 0;
    state.lastSig = null;
    state.lastCardAt = 0;
    el.frame.classList.remove('hidden');
    el.btnShoot.style.display = 'flex';
    liveTick();
  }

  function stopLive() {
    state.running = false;
    state.reqSeq++;
    el.frame.classList.remove('scanning');
    el.btnShoot.style.display = 'none';
  }

  // ---------- «Снять»: в LIVE — мгновенный анализ текущего кадра ----------
  async function shootNow() {
    if (state.busy) return;
    const frame = captureFrame(640, 0.72);
    if (!frame) { toast('Кадр ещё не готов'); return; }
    state.busy = true;
    const seq = ++state.reqSeq;
    el.frame.classList.add('scanning');
    setStatus('busy', 'Смотрю кадр…');
    try {
      const r = await scanRequest([frame.base64], { mode: 'live' });
      if (seq !== state.reqSeq) return;
      if (r.is_item === false || !r.name) { setStatus('idle', 'Не понял, что это'); }
      else {
        renderCard(r);
        state.lastCardAt = Date.now();
        setStatus('ok', 'Готово · ' + r._ms + ' мс');
        addHistory(r, frame.dataUrl);
      }
    } catch (e) {
      setStatus('err', String(e.message || e).slice(0, 48));
      toast(e.message || 'Ошибка');
    } finally {
      state.busy = false;
      el.frame.classList.remove('scanning');
    }
  }

  // ---------- ФОТО ----------
  function addPhotoFile(file) {
    if (!file) return;
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const maxSide = 640;
      const s = Math.min(1, maxSide / Math.max(img.width, img.height));
      const w = Math.round(img.width * s), h = Math.round(img.height * s);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      const dataUrl = c.toDataURL('image/jpeg', 0.72);
      URL.revokeObjectURL(url);
      state.photos.push({ dataUrl, base64: dataUrl.split(',')[1] });
      if (state.photos.length > 3) state.photos.shift();
      renderThumbs();
      if (state.photos.length === 1) showPhoto(state.photos[0].dataUrl);
      if (state.photos.length >= 1) setTimeout(() => analyzePhotos(false), 150);
    };
    img.onerror = () => { toast('Не удалось открыть фото'); URL.revokeObjectURL(url); };
    img.src = url;
  }

  function showPhoto(dataUrl) {
    el.photo.src = dataUrl;
    el.photo.classList.remove('hidden');
    el.video.classList.add('hidden');
    el.frame.classList.add('hidden');
    el.liveDot.classList.add('off');
    el.hint.classList.add('hidden');
  }

  function renderThumbs() {
    el.thumbs.classList.toggle('hidden', state.photos.length === 0);
    el.thumbs.innerHTML = '';
    state.photos.forEach((p, i) => {
      const d = document.createElement('div'); d.className = 'thumb';
      d.innerHTML = '<img src="' + p.dataUrl + '"><button title="Убрать">✕</button>';
      d.querySelector('button').onclick = (ev) => {
        ev.stopPropagation();
        state.photos.splice(i, 1);
        renderThumbs();
        if (!state.photos.length) { el.photo.classList.add('hidden'); el.photo.removeAttribute('src'); }
      };
      d.onclick = () => showPhoto(p.dataUrl);
      el.thumbs.appendChild(d);
    });
  }

  async function analyzePhotos(deep) {
    if (!state.photos.length) return;
    if (state.busy) { clearTimeout(analyzePhotos._t); analyzePhotos._t = setTimeout(() => analyzePhotos(deep), 350); return; }
    state.busy = true;
    const seq = ++state.reqSeq;
    setStatus('busy', (deep ? 'Точный анализ' : 'Смотрю') + (state.photos.length > 1 ? ' · ' + state.photos.length + ' фото…' : '…'));
    try {
      const r = await scanRequest(state.photos.map((p) => p.base64), { mode: 'photo', model: deep ? 'deepseek-v4-flash' : state.model });
      if (seq !== state.reqSeq) return;
      renderCard(r);
      setStatus('ok', 'Готово · ' + r._ms + ' мс');
      addHistory(r, state.photos[0].dataUrl);
      state.failStreak = 0;
    } catch (e) {
      if (seq !== state.reqSeq) return;
      setStatus('err', String(e.message || e).slice(0, 48));
      toast(e.message || 'Ошибка');
    } finally {
      state.busy = false;
      state.reqSeq++;
    }
  }

  // ---------- Режимы ----------
  async function setMode(mode) {
    if (state.mode === mode) return;
    state.mode = mode;
    el.btnLife.classList.toggle('active', mode === 'live');
    el.btnPhoto.classList.toggle('active', mode === 'photo');
    if (mode === 'live') {
      el.thumbs.classList.add('hidden');
      state.photos = [];
      el.photo.classList.add('hidden');
      el.photo.removeAttribute('src');
      const ok = await startCamera();
      if (ok) {
        el.frame.classList.remove('hidden');
        el.hint.classList.remove('hidden');
        startLive();
      }
    } else {
      stopLive();
      state.photos = [];
      renderThumbs();
      el.btnShoot.style.display = 'none';
      el.frame.classList.add('hidden');
      el.photo.removeAttribute('src');
      el.photo.classList.add('hidden');
      el.hint.classList.add('hidden');
      el.liveDot.classList.add('off');
      setStatus('idle', 'Выберите 1–3 фото');
      el.fileInput.click();
    }
  }

  // ---------- Лист (история / настройки) ----------
  function openSheet(title, html) {
    el.sheetTitle.textContent = title;
    el.sheetBody.innerHTML = html;
    el.sheet.classList.remove('hidden');
  }
  function closeSheet() { el.sheet.classList.add('hidden'); }

  function showHistory() {
    if (!state.history.length) { openSheet('История', '<p style="color:#93a39d">Пока пусто — оценки появятся здесь.</p>'); return; }
    let h = '';
    state.history.forEach((it) => {
      const d = new Date(it.t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
      const price = fmtPrice(it.low, it.high);
      h += '<div class="hist-item">' +
        (it.thumb ? '<img src="' + it.thumb + '" alt="">' : '<div style="width:48px;height:48px;border-radius:9px;background:#000;flex:0 0 auto"></div>') +
        '<div class="hi-t"><b>' + esc(it.name) + (it.brand ? ' · ' + esc(it.brand) : '') + '</b><span>' + d + '</span></div>' +
        '<div class="hi-p">' + price + '</div></div>';
    });
    openSheet('История', h);
  }

  function showSettings() {
    const models = [
      ['gemma-4-26b', 'Быстрый'],
      ['qwen3.6-35b-a3b', 'Точный'],
      ['deepseek-v4-flash', 'Глубокий'],
    ];
    let h = '<div class="set-row"><div><b>Модель</b><small>скорость / точность</small></div><div class="seg" id="segModel">' +
      models.map((m) => '<button data-m="' + m[0] + '" class="' + (state.model === m[0] ? 'on' : '') + '">' + m[1] + '</button>').join('') +
      '</div></div>';
    h += '<div class="set-row"><div><b>Интервал LIVE</b><small>пауза между сканами</small></div><div class="seg" id="segCool">' +
      [[600, '0.6с'], [900, '0.9с'], [1500, '1.5с']].map((m) => '<button data-c="' + m[0] + '" class="' + (state.cooldownDefault === m[0] ? 'on' : '') + '">' + m[1] + '</button>').join('') +
      '</div></div>';
    h += '<div class="set-row" style="display:block"><div><b>Адрес сервера</b><small>по умолчанию /api/scan</small></div>' +
      '<input id="inEndpoint" value="' + esc(state.endpoint) + '" style="width:100%;margin-top:8px;padding:9px 10px;border-radius:10px;border:1px solid rgba(255,255,255,.12);background:#0b0f0e;color:#f2f7f4;font:13px monospace">' +
      '<button id="btnSaveEndpoint" class="btn" style="margin-top:8px;width:100%">Сохранить адрес</button></div>';
    h += '<div class="kv">Оценка приблизительная: цена зависит от состояния механизма, подлинности и рынка. Проверяйте перед покупкой.</div>';
    openSheet('Настройки', h);
    el.sheetBody.querySelectorAll('#segModel button').forEach((b) => b.onclick = () => {
      state.model = b.dataset.m; saveJSON('ms_model', state.model);
      el.sheetBody.querySelectorAll('#segModel button').forEach((x) => x.classList.toggle('on', x === b));
    });
    el.sheetBody.querySelectorAll('#segCool button').forEach((b) => b.onclick = () => {
      state.cooldownMs = state.cooldownDefault = Number(b.dataset.c);
      saveJSON('ms_cooldown', state.cooldownDefault);
      el.sheetBody.querySelectorAll('#segCool button').forEach((x) => x.classList.toggle('on', x === b));
    });
    el.sheetBody.querySelector('#btnSaveEndpoint').onclick = () => {
      const v = el.sheetBody.querySelector('#inEndpoint').value.trim();
      state.endpoint = v || DEFAULT_ENDPOINT; saveJSON('ms_endpoint', state.endpoint);
      toast('Адрес сохранён'); closeSheet();
    };
  }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  // ---------- События ----------
  el.btnLife.onclick = () => setMode('live');
  el.btnPhoto.onclick = () => {
    if (state.mode === 'photo') el.fileInput.click();
    else setMode('photo');
  };
  el.btnShoot.onclick = () => {
    if (state.mode === 'live') shootNow();
    else el.fileInput.click();
  };
  el.btnAgain.onclick = () => {
    el.card.classList.add('hidden');
    if (state.mode === 'photo') {
      state.photos = []; renderThumbs(); el.photo.classList.add('hidden'); el.fileInput.click();
    } else {
      state.lastSent = 0; state.lastSig = null; state.lastCardAt = 0;
    }
  };
  el.btnDeep.onclick = async () => {
    if (state.mode === 'photo') {
      if (!state.photos.length) return;
      await analyzePhotos(true);
    } else {
      if (!state.lastFrame) { toast('Пока нечего уточнять'); return; }
      if (state.busy) return;
      state.busy = true;
      const seq = ++state.reqSeq;
      setStatus('busy', 'Точный анализ…');
      try {
        const r = await scanRequest([state.lastFrame], { mode: 'live', model: 'deepseek-v4-flash' });
        if (seq !== state.reqSeq) return;
        if (r.is_item !== false && r.name) { renderCard(r); setStatus('ok', 'Готово · ' + r._ms + ' мс'); }
      } catch (e) { setStatus('err', String(e.message || e).slice(0, 48)); }
      finally { state.busy = false; }
    }
  };
  el.torch.onclick = toggleTorch;
  el.btnHistory.onclick = showHistory;
  el.btnSettings.onclick = showSettings;
  el.sheetClose.onclick = closeSheet;
  el.sheet.onclick = (e) => { if (e.target === el.sheet) closeSheet(); };

  const onFiles = (ev) => {
    const files = Array.from(ev.target.files || []);
    ev.target.value = '';
    files.slice(0, 3).forEach(addPhotoFile);
  };
  el.fileInput.onchange = onFiles;
  el.fileGallery.onchange = onFiles;

  // ---------- Старт ----------
  state.model = loadJSON('ms_model', 'gemma-4-26b');
  state.cooldownMs = state.cooldownDefault = loadJSON('ms_cooldown', 900);
  state.endpoint = loadJSON('ms_endpoint', DEFAULT_ENDPOINT);

  (async function init() {
    const ok = await startCamera();
    if (ok) startLive();
    else { el.btnShoot.style.display = 'none'; el.frame.classList.add('hidden'); }
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  })();
})();
