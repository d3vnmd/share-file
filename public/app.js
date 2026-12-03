(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const card = $('#card');
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  let config = {
    maxTotalBytes: 20 * 1024 ** 3,
    maxFiles: 2000,
    chunkSize: 8 * 1024 * 1024,
    expiryOptions: [24, 72, 168, 336],
    defaultExpiry: 168,
  };

  /* ================================================================ utils */

  function fmtBytes(b) {
    if (b < 1024) return b + ' B';
    const u = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    do { b /= 1024; i++; } while (b >= 1024 && i < u.length - 1);
    const n = b >= 100 ? b.toFixed(0) : b >= 10 ? b.toFixed(1) : b.toFixed(2);
    return n.replace(/\.?0+$/, '') + ' ' + u[i];
  }

  function fmtDuration(sec) {
    if (!isFinite(sec) || sec < 0) return '—';
    sec = Math.ceil(sec);
    if (sec < 60) return sec + ' сек';
    const m = Math.floor(sec / 60);
    if (m < 60) return m + ' мин ' + (sec % 60 ? (sec % 60) + 'с' : '');
    const h = Math.floor(m / 60);
    return h + ' цаг ' + (m % 60) + ' мин';
  }

  function fmtLeft(ts) {
    const ms = ts - Date.now();
    if (ms <= 0) return 'дууссан';
    const h = Math.floor(ms / 3600e3);
    const d = Math.floor(h / 24);
    if (d >= 1) return d + ' өдөр' + (h % 24 ? ' ' + (h % 24) + ' цаг' : '');
    if (h >= 1) return h + ' цаг';
    return Math.max(1, Math.floor(ms / 60e3)) + ' минут';
  }

  const expiryLabel = (h) => (h % 24 === 0 ? h / 24 + ' өдөр' : h + ' цаг');

  const CATS = {
    img: 'jpg jpeg png gif webp heic heif bmp svg tif tiff avif raw cr2 nef psd ai',
    vid: 'mp4 mov avi mkv webm m4v wmv flv 3gp mts',
    aud: 'mp3 wav flac aac ogg m4a wma opus',
    zip: 'zip rar 7z tar gz tgz bz2 xz iso dmg',
    doc: 'pdf doc docx xls xlsx ppt pptx txt rtf odt ods odp csv md pages key numbers hwp',
    code: 'js ts jsx tsx json html css py java c cpp h cs go rs php rb sh xml yml yaml sql apk exe msi',
  };
  const extMap = {};
  for (const [cat, list] of Object.entries(CATS)) for (const e of list.split(' ')) extMap[e] = cat;

  function extOf(name) {
    const base = name.split('/').pop();
    const i = base.lastIndexOf('.');
    return i > 0 ? base.slice(i + 1).toLowerCase().slice(0, 4) : '';
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function svgIcon(d) {
    const ns = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(ns, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    s.appendChild(p);
    return s;
  }

  function fileRow(name, size, action) {
    const li = el('li', 'file');
    const ext = extOf(name);
    const badge = el('span', 'ext', ext || '•');
    badge.dataset.cat = extMap[ext] || 'other';
    const meta = el('div', 'fmeta');
    const n = el('div', 'fname', name.split('/').pop());
    n.title = name;
    meta.append(n, el('div', 'fsize', fmtBytes(size) + (name.includes('/') ? ' · ' + name.slice(0, name.lastIndexOf('/')) : '')));
    li.append(badge, meta);
    if (action) li.append(action);
    return li;
  }

  let toastTimer;
  function toast(msg, type = '') {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast show ' + type;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.className = 'toast ' + type), 3200);
  }

  async function api(method, url, body, headers = {}) {
    const opts = { method, headers: { ...headers } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const r = await fetch(url, opts);
    let data = null;
    try { data = await r.json(); } catch { /* empty */ }
    if (!r.ok) throw Object.assign(new Error((data && data.error) || 'Алдаа гарлаа (' + r.status + ')'), { status: r.status });
    return data;
  }

  /* ======================================================= card morphing */

  // Smoothly animate card height around any DOM change (one element, compositor-friendly).
  let morphTimer;
  function morph(change) {
    if (reduceMotion) return change();
    const from = card.getBoundingClientRect().height;
    card.style.height = '';
    change();
    const to = card.getBoundingClientRect().height;
    if (Math.abs(from - to) < 2) return;
    card.style.height = from + 'px';
    card.getBoundingClientRect(); // commit
    card.style.height = to + 'px';
    clearTimeout(morphTimer);
    morphTimer = setTimeout(() => (card.style.height = ''), 480);
  }

  let currentView = null;
  function show(name) {
    const next = card.querySelector(`[data-view="${name}"]`);
    if (next === currentView) return;
    morph(() => {
      if (currentView) currentView.classList.remove('active');
      next.classList.add('active');
      currentView = next;
    });
  }

  /* ========================================================= file picking */

  const picked = []; // { file, path, key }
  const pickedKeys = new Set();
  const fileList = $('#fileList');
  const MAX_ROWS = 150;

  function totalSize() {
    let s = 0;
    for (const p of picked) s += p.file.size;
    return s;
  }

  function addFiles(items) {
    let added = 0;
    let skipped = 0;
    let total = totalSize();
    for (const { file, path } of items) {
      const key = path + '|' + file.size + '|' + file.lastModified;
      if (pickedKeys.has(key)) continue;
      if (picked.length >= config.maxFiles || total + file.size > config.maxTotalBytes) { skipped++; continue; }
      pickedKeys.add(key);
      picked.push({ file, path, key });
      total += file.size;
      added++;
    }
    if (skipped) toast(`Хязгаар хэтэрсэн тул ${skipped} файл нэмэгдсэнгүй (${fmtBytes(config.maxTotalBytes)}, ${config.maxFiles} файл)`, 'err');
    if (added) renderPicked(added);
  }

  function removePicked(item, li) {
    const i = picked.indexOf(item);
    if (i < 0) return;
    picked.splice(i, 1);
    pickedKeys.delete(item.key);
    const finish = () => morph(() => { li.remove(); renderPicked(0); });
    if (reduceMotion) return finish();
    li.classList.add('out');
    li.addEventListener('animationend', finish, { once: true });
  }

  function renderPicked(newCount) {
    const view = card.querySelector('[data-view="pick"]');
    morph(() => {
      view.classList.toggle('has-files', picked.length > 0);
      $('#sendBtn').disabled = picked.length === 0;
      $('#fileSummary').innerHTML = '';
      $('#fileSummary').append(el('b', null, picked.length + ' файл'), document.createTextNode(' · ' + fmtBytes(totalSize())));
      $('.dz-title', view).textContent = picked.length ? 'Өөр файл нэмэх' : 'Файлаа энд чирж оруул';

      // Incremental rendering: only append new rows (keeps big lists fast).
      const frag = document.createDocumentFragment();
      const existing = fileList.querySelectorAll('.file:not(.out)').length;
      const rendered = Math.min(picked.length, MAX_ROWS);
      if (newCount === 0 || existing > rendered) {
        fileList.textContent = '';
        for (let i = 0; i < rendered; i++) frag.append(rowFor(picked[i], -1));
      } else {
        fileList.querySelector('.more-files')?.remove();
        let k = 0;
        for (let i = existing; i < rendered; i++) frag.append(rowFor(picked[i], k++));
      }
      if (picked.length > MAX_ROWS) frag.append(el('li', 'more-files', `+ ${picked.length - MAX_ROWS} файл`));
      fileList.append(frag);
      if (newCount > 0) fileList.scrollTop = fileList.scrollHeight;
    });
  }

  function rowFor(item, staggerIndex) {
    const x = el('button', 'x');
    x.type = 'button';
    x.setAttribute('aria-label', 'Хасах');
    x.append(svgIcon('M6 6l12 12M18 6 6 18'));
    const li = fileRow(item.path, item.file.size, x);
    if (staggerIndex < 0) li.style.animation = 'none';
    else li.style.animationDelay = Math.min(staggerIndex, 12) * 30 + 'ms';
    x.addEventListener('click', (e) => { e.preventDefault(); removePicked(item, li); });
    return li;
  }

  async function filesFromDataTransfer(dt) {
    const items = dt.items ? [...dt.items].filter((i) => i.kind === 'file') : [];
    const entries = items.map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null));
    if (!entries.length || entries.some((e) => !e)) return [...dt.files].map((file) => ({ file, path: file.name }));
    const out = [];
    const readAll = (reader) => new Promise((res, rej) => reader.readEntries(res, rej));
    async function walk(entry, prefix) {
      if (entry.isFile) {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        out.push({ file, path: prefix + file.name });
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        let batch;
        do {
          batch = await readAll(reader);
          for (const e of batch) await walk(e, prefix + entry.name + '/');
        } while (batch.length);
      }
    }
    for (const e of entries) await walk(e, '');
    return out;
  }

  /* drag & drop (whole window) */
  let dragDepth = 0;
  const overlay = $('#dropOverlay');
  const canDrop = () => currentView && currentView.dataset.view === 'pick';
  const hasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');

  addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (!canDrop()) return;
    if (dragDepth++ === 0) { overlay.classList.add('show'); $('#dropzone').classList.add('over'); }
  });
  addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = canDrop() ? 'copy' : 'none';
  });
  addEventListener('dragleave', (e) => {
    if (!hasFiles(e) || !canDrop()) return;
    if (--dragDepth <= 0) endDrag();
  });
  addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    endDrag();
    if (!canDrop()) return;
    try { addFiles(await filesFromDataTransfer(e.dataTransfer)); } catch { toast('Файлыг уншиж чадсангүй', 'err'); }
  });
  function endDrag() {
    dragDepth = 0;
    overlay.classList.remove('show');
    $('#dropzone').classList.remove('over');
  }

  $('#fileInput').addEventListener('change', (e) => {
    addFiles([...e.target.files].map((file) => ({ file, path: file.name })));
    e.target.value = '';
  });
  $('#dirInput').addEventListener('change', (e) => {
    addFiles([...e.target.files].map((file) => ({ file, path: file.webkitRelativePath || file.name })));
    e.target.value = '';
  });
  $('#addDirBtn').addEventListener('click', () => $('#dirInput').click());
  $('#clearBtn').addEventListener('click', () => {
    picked.length = 0;
    pickedKeys.clear();
    renderPicked(0);
  });
  $('#dropzone').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#fileInput').click(); }
  });
  addEventListener('paste', (e) => {
    if (!canDrop() || !e.clipboardData || !e.clipboardData.files.length) return;
    if (e.target.closest && e.target.closest('input, textarea')) return;
    addFiles([...e.clipboardData.files].map((file) => ({ file, path: file.name || 'paste-' + Date.now() })));
  });

  /* ================================================================ options */

  let expiry = config.defaultExpiry;
  function renderExpiry() {
    const seg = $('#expiry');
    seg.querySelectorAll('button').forEach((b) => b.remove());
    seg.style.setProperty('--n', config.expiryOptions.length);
    config.expiryOptions.forEach((h, i) => {
      const b = el('button', null, expiryLabel(h));
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.addEventListener('click', () => selectExpiry(h));
      b.dataset.i = i;
      seg.append(b);
    });
    selectExpiry(config.expiryOptions.includes(expiry) ? expiry : config.defaultExpiry);
  }
  function selectExpiry(h) {
    expiry = h;
    const seg = $('#expiry');
    const idx = config.expiryOptions.indexOf(h);
    seg.querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-checked', String(i === idx)));
    $('.seg-pill', seg).style.transform = `translate3d(${idx * 100}%,0,0)`;
  }

  $('#moreToggle').addEventListener('click', function () {
    const open = this.getAttribute('aria-expanded') !== 'true';
    this.setAttribute('aria-expanded', String(open));
    $('#more').classList.toggle('open', open);
    if (open) setTimeout(() => $('#title').focus({ preventScroll: true }), 250);
  });

  $('#pwEye').addEventListener('click', function () {
    const i = $('#password');
    i.type = i.type === 'password' ? 'text' : 'password';
    this.classList.toggle('on', i.type === 'text');
  });

  /* ================================================================ upload */

  const C = 2 * Math.PI * 52;
  const ringFg = $('#ringFg');
  let up = null; // active upload state

  function concurrency() {
    try {
      const nav = performance.getEntriesByType('navigation')[0];
      if (nav && /^h[23]/.test(nav.nextHopProtocol)) return 8;
    } catch { /* ignore */ }
    return 6; // HTTP/1.1 per-host connection limit
  }

  async function startUpload() {
    if (!picked.length || up) return;
    const files = picked.slice();
    const total = files.reduce((a, p) => a + p.file.size, 0);

    up = {
      total, done: 0, active: new Set(), xhrs: new Set(), cancelled: false,
      shown: 0, target: 0, lastT: 0, lastPct: -1, raf: 0,
      samples: [], speed: 0, wake: null, id: null, key: null, failed: false,
    };
    const U = up;
    resetRing();
    $('#upTitle').textContent = 'Бэлтгэж байна…';
    $('#upFile').textContent = files.length === 1 ? files[0].path : files.length + ' файл · ' + fmtBytes(total);
    $('#spd').textContent = '—';
    $('#eta').textContent = '—';
    $('#sent').textContent = '0 / ' + fmtBytes(total);
    show('upload');
    startRing();
    try { U.wake = await navigator.wakeLock?.request('screen'); } catch { /* not allowed */ }

    try {
      const init = await api('POST', '/api/transfers', {
        files: files.map((p) => ({ name: p.path, size: p.file.size, type: p.file.type })),
        expiresIn: expiry,
        password: $('#password').value,
        title: $('#title').value,
        message: $('#message').value,
      });
      if (U.cancelled) return;
      U.id = init.id;
      U.key = init.key;
      $('#upTitle').textContent = 'Илгээж байна…';
      await sendChunks(files, init);
      if (U.cancelled) return;
      $('#upTitle').textContent = 'Дуусгаж байна…';
      const res = await api('POST', `/api/transfers/${init.id}/complete`, {}, { 'X-Upload-Key': init.key });
      U.target = 1;
      await new Promise((r) => setTimeout(r, reduceMotion ? 0 : 450));
      finishUpload(files, total, init, res.expires);
    } catch (err) {
      if (U.cancelled) return;
      stopUpload();
      if (U.id) api('DELETE', `/api/transfers/${U.id}`, undefined, { 'X-Upload-Key': U.key }).catch(() => {});
      toast(err.message || 'Илгээж чадсангүй', 'err');
      show('pick');
    }
  }

  function sendChunks(files, { id, key, chunkSize }) {
    const U = up;
    const tasks = [];
    files.forEach((p, fi) => {
      const n = Math.ceil(p.file.size / chunkSize);
      for (let ci = 0; ci < n; ci++) {
        const start = ci * chunkSize;
        tasks.push({ fi, ci, start, end: Math.min(p.file.size, start + chunkSize), loaded: 0, tries: 0 });
      }
    });
    const limit = concurrency();
    const retryQ = [];
    let next = 0;
    let waiting = 0;
    let lastFile = -1;

    return new Promise((resolve, reject) => {
      const pump = () => {
        if (U.cancelled || U.failed) return;
        while (U.xhrs.size < limit && (retryQ.length || next < tasks.length)) run(retryQ.length ? retryQ.shift() : tasks[next++]);
        if (!U.xhrs.size && !waiting && !retryQ.length && next >= tasks.length) resolve();
      };
      const retry = (t, why) => {
        U.active.delete(t);
        t.loaded = 0;
        if (++t.tries > 6) return fail(new Error(why || 'Сүлжээний алдаа. Дахин оролдоно уу.'));
        waiting++;
        setTimeout(() => { waiting--; retryQ.push(t); pump(); }, Math.min(10000, 400 * 2 ** t.tries) + Math.random() * 300);
      };
      const fail = (e) => {
        if (U.cancelled || U.failed) return;
        U.failed = true;
        for (const x of U.xhrs) { try { x.abort(); } catch { /* ignore */ } }
        U.xhrs.clear();
        reject(e);
      };
      const run = (t) => {
        const xhr = new XMLHttpRequest();
        U.xhrs.add(xhr);
        U.active.add(t);
        if (t.fi !== lastFile) { lastFile = t.fi; $('#upFile').textContent = files[t.fi].path; }
        xhr.open('PUT', `/api/transfers/${id}/files/${t.fi}/chunks/${t.ci}`);
        xhr.setRequestHeader('X-Upload-Key', key);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.upload.onprogress = (e) => { t.loaded = e.loaded; };
        xhr.onload = () => {
          U.xhrs.delete(xhr);
          if (xhr.status >= 200 && xhr.status < 300) {
            U.active.delete(t);
            U.done += t.end - t.start;
            t.loaded = 0;
            pump();
          } else if (xhr.status >= 400 && xhr.status < 500 && xhr.status !== 408 && xhr.status !== 429) {
            let msg;
            try { msg = JSON.parse(xhr.responseText).error; } catch { /* ignore */ }
            fail(new Error(msg || 'Upload амжилтгүй (' + xhr.status + ')'));
          } else {
            retry(t);
          }
        };
        xhr.onerror = xhr.ontimeout = () => { U.xhrs.delete(xhr); if (!U.cancelled && !U.failed) retry(t); };
        xhr.send(files[t.fi].file.slice(t.start, t.end));
      };
      pump();
    });
  }

  function abortAll() {
    if (!up) return;
    for (const x of up.xhrs) { try { x.abort(); } catch { /* ignore */ } }
    up.xhrs.clear();
  }

  function stopUpload() {
    if (!up) return;
    cancelAnimationFrame(up.raf);
    try { up.wake?.release(); } catch { /* ignore */ }
    abortAll();
    up = null;
    document.title = baseTitle;
  }

  $('#cancelBtn').addEventListener('click', () => {
    if (!up) return;
    const { id, key } = up;
    up.cancelled = true;
    stopUpload();
    if (id) api('DELETE', `/api/transfers/${id}`, undefined, { 'X-Upload-Key': key }).catch(() => {});
    toast('Цуцлагдлаа');
    show('pick');
  });

  addEventListener('beforeunload', (e) => {
    if (up && !up.cancelled) { e.preventDefault(); e.returnValue = ''; }
  });

  /* progress ring: rAF loop with exponential smoothing for buttery motion */
  function resetRing() {
    ringFg.style.strokeDashoffset = C;
    $('#pct').textContent = '0';
  }
  function progressBytes() {
    let b = up.done;
    for (const t of up.active) b += Math.min(t.loaded, t.end - t.start);
    return b;
  }
  function startRing() {
    let lastSample = 0;
    const tick = (now) => {
      if (!up) return;
      const dt = up.lastT ? Math.min(now - up.lastT, 100) : 16;
      up.lastT = now;
      if (up.target < 1) {
        const bytes = progressBytes();
        up.target = up.total ? Math.min(0.999, bytes / up.total) : 0.999;
        if (now - lastSample > 450) {
          lastSample = now;
          sampleSpeed(now, bytes);
        }
      }
      up.shown += (up.target - up.shown) * (1 - Math.exp(-dt / 160));
      if (Math.abs(up.target - up.shown) < 0.0002) up.shown = up.target;
      ringFg.style.strokeDashoffset = C * (1 - up.shown);
      const pct = Math.floor(up.shown * 100);
      if (pct !== up.lastPct) {
        up.lastPct = pct;
        $('#pct').textContent = pct;
        document.title = pct + '% · ' + baseTitle;
      }
      up.raf = requestAnimationFrame(tick);
    };
    up.raf = requestAnimationFrame(tick);
  }
  function sampleSpeed(now, bytes) {
    const s = up.samples;
    s.push([now, bytes]);
    while (s.length > 2 && now - s[0][0] > 6000) s.shift(); // ~6s sliding window
    if (s.length >= 2) {
      const [t0, b0] = s[0];
      const inst = ((bytes - b0) / (now - t0)) * 1000;
      up.speed = up.speed ? up.speed * 0.6 + inst * 0.4 : inst;
      $('#spd').textContent = up.speed > 0 ? fmtBytes(up.speed) + '/с' : '—';
      $('#eta').textContent = up.speed > 0 ? fmtDuration((up.total - bytes) / up.speed) : '—';
    }
    $('#sent').textContent = fmtBytes(bytes) + ' / ' + fmtBytes(up.total);
  }

  /* ================================================================== done */

  function finishUpload(files, total, init, expires) {
    stopUpload();
    const link = location.origin + '/t/' + init.id;
    $('#linkOut').value = link;
    $('#openBtn').href = link;
    $('#doneInfo').textContent = `${files.length} файл · ${fmtBytes(total)} · ${fmtLeft(expires)} хадгалагдана`;
    $('#copyBtn').classList.remove('copied');
    $('#copyBtn span').textContent = 'Хуулах';
    $('#shareBtn').hidden = !navigator.share;
    $('.row2').style.gridTemplateColumns = navigator.share ? '' : '1fr';

    saveRecent({
      id: init.id, key: init.key,
      title: $('#title').value.trim() || (files.length === 1 ? files[0].path.split('/').pop() : files.length + ' файл'),
      size: total, expires,
    });

    // reset form for next time
    picked.length = 0;
    pickedKeys.clear();
    ['#title', '#message', '#password'].forEach((s) => ($(s).value = ''));
    renderPicked(0);

    show('done');
    replay($('#check'));
    burst();
  }

  function replay(node) {
    node.querySelectorAll('*').forEach((n) => { n.style.animation = 'none'; });
    node.style.animation = 'none';
    node.getBoundingClientRect();
    node.querySelectorAll('*').forEach((n) => { n.style.animation = ''; });
    node.style.animation = '';
  }

  function burst() {
    if (reduceMotion) return;
    const b = $('#burst');
    b.textContent = '';
    const colors = ['#8b5cf6', '#22d3ee', '#34d399', '#f472b6', '#fbbf24', '#a78bfa'];
    for (let i = 0; i < 18; i++) {
      const a = (i / 18) * Math.PI * 2 + Math.random() * 0.3;
      const r = 60 + Math.random() * 50;
      const p = el('i');
      p.style.cssText = `--x:${Math.cos(a) * r}px;--y:${Math.sin(a) * r}px;--r:${Math.random() * 360}deg;--d:${300 + Math.random() * 120}ms;--c:${colors[i % colors.length]}`;
      b.append(p);
    }
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = el('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.append(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { /* ignore */ }
      ta.remove();
      return ok;
    }
  }

  $('#copyBtn').addEventListener('click', async function () {
    const ok = await copyText($('#linkOut').value);
    if (!ok) { $('#linkOut').select(); return toast('Хуулж чадсангүй — гараар хуулна уу', 'err'); }
    this.classList.add('copied');
    $('span', this).textContent = 'Хуулагдлаа ✓';
    clearTimeout(this._t);
    this._t = setTimeout(() => { this.classList.remove('copied'); $('span', this).textContent = 'Хуулах'; }, 2200);
  });
  $('#linkOut').addEventListener('focus', function () { this.select(); });
  $('#shareBtn').addEventListener('click', () => {
    navigator.share?.({ title: 'Ilgee', text: 'Танд файл илгээлээ', url: $('#linkOut').value }).catch(() => {});
  });
  $('#againBtn').addEventListener('click', () => show('pick'));

  /* ================================================================ recent */

  const RKEY = 'ilgee.recent';
  const loadRecent = () => {
    try { return JSON.parse(localStorage.getItem(RKEY) || '[]').filter((r) => r.expires > Date.now()); } catch { return []; }
  };
  function saveRecent(item) {
    const list = [item, ...loadRecent().filter((r) => r.id !== item.id)].slice(0, 8);
    try { localStorage.setItem(RKEY, JSON.stringify(list)); } catch { /* ignore */ }
    renderRecent();
  }
  function renderRecent() {
    const list = loadRecent().slice(0, 5);
    const box = $('#recent');
    const ul = $('#recentList');
    ul.textContent = '';
    box.hidden = !list.length;
    list.forEach((r, i) => {
      const li = el('li');
      li.style.animationDelay = i * 40 + 'ms';
      const a = el('a', null, r.title);
      a.href = '/t/' + r.id;
      a.target = '_blank';
      a.rel = 'noopener';
      const meta = el('span', 'rmeta', fmtBytes(r.size) + ' · ' + fmtLeft(r.expires));
      const copy = el('button', 'link-btn', 'Хуулах');
      copy.type = 'button';
      copy.addEventListener('click', async () => toast((await copyText(location.origin + '/t/' + r.id)) ? 'Холбоос хуулагдлаа' : 'Хуулж чадсангүй', 'ok'));
      const del = el('button', 'link-btn danger', 'Устгах');
      del.type = 'button';
      del.addEventListener('click', async () => {
        if (!confirm('Энэ илгээмжийг устгах уу? Холбоос ажиллахаа болино.')) return;
        try { await api('DELETE', '/api/transfers/' + r.id, undefined, { 'X-Upload-Key': r.key }); } catch (e) { if (e.status !== 404) return toast(e.message, 'err'); }
        try { localStorage.setItem(RKEY, JSON.stringify(loadRecent().filter((x) => x.id !== r.id))); } catch { /* ignore */ }
        morph(renderRecent);
        toast('Устгагдлаа', 'ok');
      });
      li.append(a, meta, copy, del);
      ul.append(li);
    });
  }

  /* ============================================================== download */

  let dlTimer;
  async function openTransfer(id) {
    show('loading');
    const tokenKey = 'ilgee.k.' + id;
    const token = sessionStorage.getItem(tokenKey) || '';
    let d;
    try {
      d = await api('GET', '/api/transfers/' + id, undefined, token ? { 'X-Access-Token': token } : {});
    } catch (e) {
      return show(e.status === 404 ? 'notfound' : 'notfound');
    }
    if (d.locked) {
      sessionStorage.removeItem(tokenKey);
      $('#lockForm').onsubmit = async (e) => {
        e.preventDefault();
        const btn = $('#lockForm button');
        btn.disabled = true;
        try {
          const r = await api('POST', `/api/transfers/${id}/unlock`, { password: $('#lockPw').value });
          sessionStorage.setItem(tokenKey, r.token);
          $('#lockPw').value = '';
          openTransfer(id);
        } catch (err) {
          const f = $('#lockForm');
          f.classList.remove('shake');
          f.getBoundingClientRect();
          f.classList.add('shake');
          toast(err.message, 'err');
          $('#lockPw').select();
        } finally {
          btn.disabled = false;
        }
      };
      show('lock');
      setTimeout(() => $('#lockPw').focus({ preventScroll: true }), 300);
      return;
    }
    renderDownload(d, token);
  }

  function renderDownload(d, token) {
    const q = token ? '?k=' + encodeURIComponent(token) : '';
    $('#dlTitle').textContent = d.title || 'Танд файл ирлээ';
    $('#dlMeta').textContent = `${d.files.length} файл · ${fmtBytes(d.totalSize)}`;
    const msg = $('#dlMsg');
    msg.hidden = !d.message;
    msg.textContent = d.message || '';

    const ul = $('#dlList');
    ul.textContent = '';
    const frag = document.createDocumentFragment();
    d.files.slice(0, 500).forEach((f, i) => {
      const a = el('a', 'dl-btn');
      a.href = `/dl/${d.id}/${i}${q}`;
      a.setAttribute('download', '');
      a.setAttribute('aria-label', 'Татах');
      a.append(svgIcon('M12 4v12M6 10l6 6 6-6M5 20h14'));
      const li = fileRow(f.name, f.size, a);
      li.style.animationDelay = Math.min(i, 12) * 35 + 'ms';
      frag.append(li);
    });
    if (d.files.length > 500) frag.append(el('li', 'more-files', `+ ${d.files.length - 500} файл (zip-ээр татна уу)`));
    ul.append(frag);

    const all = $('#dlAll');
    if (d.files.length === 1) {
      all.href = `/dl/${d.id}/0${q}`;
      $('#dlAllTxt').textContent = 'Татах · ' + fmtBytes(d.totalSize);
    } else {
      all.href = `/dl/${d.id}/zip${q}`;
      $('#dlAllTxt').textContent = 'Бүгдийг татах (.zip) · ' + fmtBytes(d.totalSize);
    }
    const updateExp = () => {
      const left = d.expires - Date.now();
      if (left <= 0) { clearInterval(dlTimer); return show('notfound'); }
      $('#dlExp').textContent = 'Үлдсэн хугацаа: ' + fmtLeft(d.expires) + (d.downloads ? ` · ${d.downloads} удаа татсан` : '');
    };
    clearInterval(dlTimer);
    updateExp();
    dlTimer = setInterval(updateExp, 30000);
    show('dl');
  }

  /* ================================================================ router */

  const baseTitle = document.title;
  function route() {
    const m = location.pathname.match(/^\/t\/([A-Za-z0-9]+)\/?$/);
    document.body.classList.toggle('route-dl', !!m);
    clearInterval(dlTimer);
    if (m) openTransfer(m[1]);
    else show('pick');
  }
  addEventListener('popstate', route);
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[data-link]');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    if (up) return toast('Илгээлт явагдаж байна', 'err');
    if (location.pathname !== a.getAttribute('href')) history.pushState(null, '', a.getAttribute('href'));
    route();
  });

  /* ================================================================== boot */

  $('#sendBtn').addEventListener('click', startUpload);
  $('#year').textContent = new Date().getFullYear();
  renderExpiry();
  renderRecent();
  route();

  fetch('/api/config')
    .then((r) => r.json())
    .then((c) => {
      config = { ...config, ...c };
      $('#limitText').textContent = fmtBytes(config.maxTotalBytes) + ' хүртэл';
      renderExpiry();
    })
    .catch(() => {});
})();
