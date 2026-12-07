/* PDFPro tool runner — shared by every tool page.
   Page provides window.TOOL = {endpoint, field, multi, accept, result, maxMB, minFiles, t:{...strings}}
   API contract (Bar-azul/PdfPro):
     single file result  -> {filename, download_url, size_bytes, ...}
     split               -> {parts:[{filename, download_url}], total_parts}
     ocr (txt)           -> {text, avg_confidence, ...}; ocr (pdf/docx) -> {filename, download_url}
     errors              -> {detail: "..."} with 4xx/5xx, 429 when rate-limited */
(function () {
  var cfg = window.TOOL;
  if (!cfg) return;
  var t = cfg.t;
  var API = (window.PDFPro && window.PDFPro.API) || 'https://pdfproweb.onrender.com';
  var $ = function (id) { return document.getElementById(id); };

  var input = $('tool-input'), zone = $('tool-dropzone'), list = $('tool-files'),
      runBtn = $('tool-run'), resetBtn = $('tool-reset'), status = $('tool-status'),
      bar = $('tool-progress'), result = $('tool-result'), downloads = $('tool-downloads'),
      preview = $('tool-preview'), resultTitle = $('tool-result-title');

  var files = [];
  var busy = false;

  function fmtSize(b) {
    if (b < 1024 * 1024) return Math.max(1, Math.round(b / 1024)) + ' KB';
    return (b / 1024 / 1024).toFixed(1) + ' MB';
  }
  function extOk(f) {
    if (!cfg.accept) return true;
    var name = f.name.toLowerCase();
    return cfg.accept.split(',').some(function (a) {
      a = a.trim().toLowerCase();
      if (/^[a-z]+\/\*$/.test(a)) return f.type.indexOf(a.slice(0, -1)) === 0;  // image/*, audio/*...
      if (a.indexOf('/') > 0) return f.type === a;
      return name.endsWith(a);
    });
  }
  // Analytics funnel: file_selected → tool_run → tool_done | tool_error → file_download
  function track(name, params) {
    if (!window.gtag) return;
    var p = { tool: cfg.slug }; for (var k in params || {}) p[k] = params[k];
    gtag('event', name, p);
  }

  function setStatus(msg, kind) {
    status.textContent = msg || '';
    status.className = 'tool-status' + (kind ? ' ' + kind : '');
  }

  // ── File list. Tools that take several files (merge, images to PDF) show cards with
  // a thumbnail that can be dragged, or moved with the arrows, to set the order.
  var thumbUrls = new WeakMap();
  function isImage(f) { return /^image\//.test(f.type) || /\.(jpe?g|png|webp|gif|bmp)$/i.test(f.name); }
  function thumb(f, holder, meta) {
    if (isImage(f)) {
      var u = thumbUrls.get(f);
      if (!u) { u = URL.createObjectURL(f); thumbUrls.set(f, u); }
      var img = document.createElement('img'); img.src = u; img.alt = ''; holder.appendChild(img);
    } else if (/\.pdf$/i.test(f.name) && window.PDFThumbs) {
      window.PDFThumbs.cover(f, 64).then(function (c) {
        var img = document.createElement('img'); img.src = c.url; img.alt = ''; holder.appendChild(img);
        if (meta) meta.textContent += ' · ' + t.pages_n.replace('{n}', c.pages);
      }).catch(function () {});
    }
  }
  function move(from, to) {
    if (to < 0 || to >= files.length || from === to) return;
    var f = files.splice(from, 1)[0]; files.splice(to, 0, f);
    track('files_reordered', {});
    render();
  }
  function render() {
    list.innerHTML = '';
    var cards = cfg.multi && cfg.reorder;
    list.classList.toggle('cards', !!cards);
    files.forEach(function (f, i) {
      var li = document.createElement('li');
      if (cards) {
        li.dataset.i = i;
        var grip = document.createElement('span'); grip.className = 'fgrip'; grip.textContent = '⠿';
        grip.title = t.drag; grip.setAttribute('aria-hidden', 'true');
        var pos = document.createElement('span'); pos.className = 'fpos'; pos.textContent = i + 1;
        var th = document.createElement('span'); th.className = 'fthumb';
        li.appendChild(grip); li.appendChild(pos); li.appendChild(th);
      }
      var info = document.createElement('span'); info.className = 'finfo';
      var name = document.createElement('span'); name.className = 'fname'; name.textContent = f.name;
      var size = document.createElement('span'); size.className = 'fsize'; size.textContent = fmtSize(f.size);
      info.appendChild(name); info.appendChild(size);
      li.appendChild(info);
      if (cards) {
        thumb(f, li.querySelector('.fthumb'), size);
        var up = document.createElement('button'); up.type = 'button'; up.className = 'fmove'; up.textContent = '↑';
        up.disabled = i === 0; up.setAttribute('aria-label', t.move_up + ': ' + f.name);
        up.onclick = function () { move(i, i - 1); };
        var down = document.createElement('button'); down.type = 'button'; down.className = 'fmove'; down.textContent = '↓';
        down.disabled = i === files.length - 1; down.setAttribute('aria-label', t.move_down + ': ' + f.name);
        down.onclick = function () { move(i, i + 1); };
        li.appendChild(up); li.appendChild(down);
      } else if (cfg.multi && i > 0) {
        var up1 = document.createElement('button'); up1.type = 'button'; up1.textContent = t.move_up;
        up1.setAttribute('aria-label', t.move_up + ': ' + f.name);
        up1.onclick = function () { move(i, i - 1); };
        li.appendChild(up1);
      }
      var rm = document.createElement('button'); rm.type = 'button'; rm.textContent = t.remove;
      rm.setAttribute('aria-label', t.remove + ': ' + f.name);
      rm.onclick = function () { files.splice(i, 1); render(); };
      li.appendChild(rm);
      list.appendChild(li);
    });
    if (cards) {
      var hint = $('tool-order-hint');
      if (!hint) {
        hint = document.createElement('p'); hint.id = 'tool-order-hint'; hint.className = 'hint';
        hint.textContent = t.order_hint; list.parentNode.insertBefore(hint, list);
      }
      hint.hidden = files.length < 2;
    }
    if (window.TOOL_HOOKS && window.TOOL_HOOKS.files) window.TOOL_HOOKS.files(files);
    document.dispatchEvent(new CustomEvent('pdfpro:files', { detail: files.slice() }));
    var need = cfg.minFiles || 1;
    runBtn.disabled = busy || files.length < need;
    if (!busy && files.length > 0 && files.length < need) setStatus(t.need_more);
    else if (!busy && !status.classList.contains('error')) setStatus('');
  }

  // drag a card by its grip (mouse or finger); the list reorders live, the files
  // array is updated on release
  (function () {
    var drag = null;
    list.addEventListener('pointerdown', function (e) {
      var grip = e.target.closest && e.target.closest('.fgrip');
      if (!grip || busy) return;
      var li = grip.closest('li');
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      drag = { li: li, grip: grip };
      li.classList.add('dragging');
    });
    list.addEventListener('pointermove', function (e) {
      if (!drag) return;
      var items = Array.prototype.filter.call(list.children, function (x) { return x !== drag.li; });
      var before = null;
      for (var k = 0; k < items.length; k++) {
        var r = items[k].getBoundingClientRect();
        if (e.clientY < r.top + r.height / 2) { before = items[k]; break; }
      }
      if (before !== drag.li.nextSibling) list.insertBefore(drag.li, before);
    });
    function end() {
      if (!drag) return;
      var order = Array.prototype.map.call(list.children, function (x) { return +x.dataset.i; });
      drag.li.classList.remove('dragging'); drag = null;
      var changed = order.some(function (v, k) { return v !== k; });
      if (changed) { files = order.map(function (k) { return files[k]; }); track('files_reordered', {}); }
      render();
    }
    list.addEventListener('pointerup', end);
    list.addEventListener('pointercancel', end);
  })();

  function addFiles(fileList) {
    setStatus('');
    var incoming = Array.prototype.slice.call(fileList);
    for (var i = 0; i < incoming.length; i++) {
      var f = incoming[i];
      var ext = (f.name.split('.').pop() || '').toLowerCase().slice(0, 8);
      if (!extOk(f)) { setStatus(t.bad_type.replace('{name}', f.name), 'error'); track('file_rejected', { reason: 'type', file_type: ext }); continue; }
      if (f.size > cfg.maxMB * 1024 * 1024) { setStatus(t.too_big.replace('{name}', f.name).replace('{max}', cfg.maxMB), 'error'); track('file_rejected', { reason: 'size', file_type: ext }); offerWaitlist('file_size'); continue; }
      if (cfg.multi) files.push(f); else files = [f];
      track('file_selected', { file_type: ext });
    }
    result.classList.remove('show');
    render();
  }

  input.addEventListener('change', function () { addFiles(input.files); input.value = ''; });
  ['dragenter', 'dragover'].forEach(function (ev) {
    zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.add('drag'); });
  });
  ['dragleave', 'drop'].forEach(function (ev) {
    zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.remove('drag'); });
  });
  zone.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files); });

  // file(s) shared to the installed app (see /sw.js and the share page)
  if (/[?&]shared=1/.test(location.search) && window.PDFProShared) {
    window.PDFProShared.load().then(function (list) {
      if (list.length) { addFiles(list); track('share_open', { files: list.length }); }
      try { history.replaceState(null, '', location.pathname); } catch (e) {}
    });
  }

  function saveBlob(blob, filename) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 30000);
  }
  // a long file name is shortened in the middle on the button (the saved file keeps
  // its full name): on a phone it pushed the button out of the result box
  function shortName(name) {
    if (name.length <= 34) return name;
    return name.slice(0, 16) + '…' + name.slice(-16);
  }
  function downloadButton(url, filename, label) {
    var b = document.createElement('button');
    b.type = 'button'; b.className = 'cta'; b.textContent = label || (t.download + ' ' + shortName(filename));
    b.title = filename;
    b.onclick = function () {
      b.disabled = true;
      fetch(API + url).then(function (r) {
        if (!r.ok) throw new Error(t.expired);
        return r.blob();
      }).then(function (blob) {
        saveBlob(blob, filename);
        if (window.gtag) gtag('event', 'file_download', { tool: cfg.slug });
      }).catch(function (e) { setStatus(e.message, 'error'); })
        .then(function () { b.disabled = false; });
    };
    return b;
  }

  function showResult(data) {
    downloads.innerHTML = ''; preview.hidden = true; preview.textContent = '';
    resultTitle.textContent = t.done;
    if (cfg.result === 'text' && typeof data.text === 'string') {
      var txt = data.text;
      var b = document.createElement('button'); b.type = 'button'; b.className = 'cta'; b.textContent = t.download_txt;
      b.onclick = function () { saveBlob(new Blob([txt], { type: 'text/plain;charset=utf-8' }), 'ocr_result.txt'); track('file_download'); };
      downloads.appendChild(b);
      if (txt.trim()) { preview.hidden = false; preview.textContent = txt.slice(0, 1500) + (txt.length > 1500 ? '…' : ''); }
      else { resultTitle.textContent = t.no_text; }
    } else if (data.parts || data.files) {
      var items = data.parts || data.files;
      resultTitle.textContent = t.done_parts.replace('{n}', items.length);
      items.forEach(function (it) { downloads.appendChild(downloadButton(it.download_url, it.filename)); });
    } else if (data.download_url) {
      downloads.appendChild(downloadButton(data.download_url, data.filename || 'result'));
      if (data.redacted_count !== undefined) {
        var rn = document.createElement('p'); rn.className = 'tool-note';
        rn.textContent = t.redacted_n.replace('{n}', data.redacted_count);
        downloads.appendChild(rn);
      }
      if (data.saved_percentage !== undefined) {
        var n = document.createElement('p'); n.className = 'tool-note';
        n.textContent = data.saved_percentage > 0
          ? t.saved.replace('{p}', data.saved_percentage)
          : t.saved_none;
        downloads.appendChild(n);
      }
    } else {
      throw new Error(t.generic_error);
    }
    var note = document.createElement('p'); note.className = 'tool-note'; note.textContent = t.deleted_note;
    downloads.appendChild(note);
    downloads.appendChild(shareBox());
    result.classList.add('show');
    resetBtn.hidden = false;
  }

  // ── hourly limit: count down to the reset the server reports ──────────────
  var LIMIT_KEY = 'pdfpro_limit_' + cfg.slug, limitTimer = null;
  function limitText(sec) {
    var m = Math.floor(sec / 60), s = sec % 60;
    return t.rate_limited_in.replace('{t}', m + ':' + (s < 10 ? '0' : '') + s);
  }
  function startCountdown(until) {
    clearInterval(limitTimer);
    function tick() {
      var left = Math.ceil((until - Date.now()) / 1000);
      if (left <= 0) {
        clearLimit();
        if (!busy) setStatus(t.rate_limit_over, 'ok');
        return;
      }
      if (busy) return;
      setStatus(limitText(left), 'error');
    }
    tick();
    limitTimer = setInterval(tick, 1000);
  }
  // the server let a request through, so this visitor isn't limited any more
  function clearLimit() {
    clearInterval(limitTimer); limitTimer = null;
    try { localStorage.removeItem(LIMIT_KEY); } catch (e) {}
  }
  try {
    var savedUntil = +localStorage.getItem(LIMIT_KEY);
    if (savedUntil > Date.now()) setTimeout(function () { startCountdown(savedUntil); }, 0);
  } catch (e) {}

  // after a successful run: invite people to pass the tool on (WhatsApp is how
  // most Israeli users share links; the native share sheet covers the rest)
  function shareBox() {
    var url = location.origin + location.pathname;
    var text = t.share_text.replace('{name}', cfg.name || document.title.split(' | ')[0]) + ' ' + url;
    var box = document.createElement('div'); box.className = 'share-box';
    var label = document.createElement('span'); label.textContent = t.share_prompt;
    var wa = document.createElement('a'); wa.className = 'share-btn share-wa';
    wa.href = 'https://wa.me/?text=' + encodeURIComponent(text);
    wa.target = '_blank'; wa.rel = 'noopener'; wa.textContent = 'WhatsApp';
    wa.addEventListener('click', function () { if (window.gtag) gtag('event', 'share', { method: 'whatsapp', tool: cfg.slug }); });
    var more = document.createElement('button'); more.type = 'button'; more.className = 'share-btn';
    more.textContent = navigator.share ? t.share_more : t.share_copy;
    more.addEventListener('click', function () {
      if (navigator.share) {
        navigator.share({ title: document.title, url: url }).catch(function () {});
        if (window.gtag) gtag('event', 'share', { method: 'native', tool: cfg.slug });
        return;
      }
      var done = function () { more.textContent = t.share_copied; };
      if (navigator.clipboard) navigator.clipboard.writeText(url).then(done, function () {});
      if (window.gtag) gtag('event', 'share', { method: 'copy', tool: cfg.slug });
    });
    box.appendChild(label); box.appendChild(wa); box.appendChild(more);
    return box;
  }

  // invite people who hit a limit to an "extended plan" waitlist (demand test, no payments)
  var WL_KEY = 'pdfpro_waitlist';
  function offerWaitlist(reason) {
    var wl = cfg.waitlist;
    if (!wl || document.getElementById('wl-box')) return;
    try { if (localStorage.getItem(WL_KEY)) return; } catch (e) {}
    var box = document.createElement('form'); box.id = 'wl-box'; box.className = 'wl-box'; box.noValidate = true;
    var p = document.createElement('p'); p.textContent = t.wl_text;
    var input = document.createElement('input'); input.type = 'email'; input.required = true;
    input.placeholder = t.wl_placeholder; input.autocomplete = 'email'; input.dir = 'ltr';
    input.setAttribute('aria-label', t.wl_placeholder);
    var btn = document.createElement('button'); btn.type = 'submit'; btn.className = 'share-btn'; btn.textContent = t.wl_button;
    var msg = document.createElement('p'); msg.className = 'wl-msg'; msg.setAttribute('role', 'status');
    box.appendChild(p); box.appendChild(input); box.appendChild(btn); box.appendChild(msg);
    box.addEventListener('submit', function (e) {
      e.preventDefault();
      var email = input.value.trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { msg.textContent = t.wl_bad_email; input.focus(); return; }
      var fd = new URLSearchParams();
      fd.append(wl.email, email); fd.append(wl.tool, cfg.slug); fd.append(wl.reason, reason); fd.append(wl.lang, cfg.lang || '');
      btn.disabled = true;
      fetch(wl.action, { method: 'POST', mode: 'no-cors', body: fd }).catch(function () {}).then(function () {
        try { localStorage.setItem(WL_KEY, '1'); } catch (e) {}
        box.innerHTML = ''; var ok = document.createElement('p'); ok.textContent = t.wl_thanks; box.appendChild(ok);
        track('waitlist_signup', { reason: reason });
      });
    });
    var anchor = document.getElementById('tool-status');
    anchor.parentNode.insertBefore(box, anchor.nextSibling);
    track('waitlist_shown', { reason: reason });
  }

  function errorFrom(resp) {
    if (cfg.errors && cfg.errors[resp.status]) return Promise.resolve(cfg.errors[resp.status]);
    if (resp.status === 429) {
      return resp.json().then(function (j) {
        var sec = j && +j.retry_after;
        track('limit_reached', { reason: 'hourly' });
        if (!(sec > 0)) return t.rate_limited;
        var until = Date.now() + sec * 1000;
        try { localStorage.setItem(LIMIT_KEY, String(until)); } catch (e) {}
        setTimeout(function () { startCountdown(until); }, 0);
        return limitText(sec);
      }).catch(function () { return t.rate_limited; });
    }
    return resp.json().then(function (j) {
      var d = j && j.detail;
      if (j && j.code && t.err && t.err[j.code]) return t.err[j.code];
      if (Array.isArray(d)) d = d.map(function (x) { return x.msg; }).join(', ');
      return d || (t.generic_error + ' (' + resp.status + ')');
    }).catch(function () { return t.generic_error + ' (' + resp.status + ')'; });
  }

  function validateOptions() {
    var hooks = window.TOOL_HOOKS || {};
    if (hooks.validate) { var h = hooks.validate(); if (h) return h; }
    var fields = document.querySelectorAll('#tool-options input:not([disabled])');
    for (var i = 0; i < fields.length; i++) {
      var el = fields[i];
      if (el.dataset.required && !el.value.trim()) { el.focus(); return el.dataset.required; }
      if (el.dataset.minlength && el.value.length < +el.dataset.minlength) { el.focus(); return t.pw_short.replace('{n}', el.dataset.minlength); }
      if (el.dataset.confirm && el.value !== $(el.dataset.confirm).value) { el.focus(); return t.pw_mismatch; }
    }
    return '';
  }

  runBtn.addEventListener('click', function () {
    if (busy || !files.length) return;
    var invalid = validateOptions();
    if (invalid) { setStatus(invalid, 'error'); return; }
    busy = true; render();
    result.classList.remove('show');
    setProgress(0, t.p_upload.replace('{p}', 0));

    // If the server is still waking up, tell the user instead of looking stuck.
    var slowTimer = setTimeout(function () { setStatus(t.waking, 'busy'); }, 6000);

    var fd = new FormData();
    files.forEach(function (f) { fd.append(cfg.field, f); });
    var query = new URLSearchParams();
    document.querySelectorAll('#tool-options [name]').forEach(function (el) {
      if (el.value === '' || el.disabled) return;
      // one select can fill several API fields, e.g. position "0.6|0.85" -> x, y
      var names = el.dataset.fields ? el.dataset.fields.split(',') : [el.name];
      var values = el.dataset.fields ? el.value.split('|') : [el.value];
      names.forEach(function (n, k) {
        if (el.dataset.query) query.append(n, values[k]); else fd.append(n, values[k]);
      });
    });
    var qs = query.toString();
    if (window.TOOL_HOOKS && window.TOOL_HOOKS.append) window.TOOL_HOOKS.append(fd);

    if (window.gtag) gtag('event', 'tool_run', { tool: cfg.slug });

    // Real progress: upload bytes from the browser, then the server's own count
    // (pages read, images compressed, files merged...) polled by job id.
    var job = newJobId();
    var url = API + cfg.endpoint + '?' + (qs ? qs + '&' : '') + 'job_id=' + job;
    var xhr = new XMLHttpRequest();
    var poller = null, finished = false;
    xhr.open('POST', url);
    xhr.timeout = (cfg.timeoutSec || 180) * 1000;
    xhr.responseType = 'text';

    xhr.upload.onprogress = function (e) {
      if (!e.lengthComputable) return;
      var p = Math.round(100 * e.loaded / e.total);
      clearTimeout(slowTimer);
      setProgress(p, t.p_upload.replace('{p}', p));
    };
    xhr.upload.onload = function () {
      setProgress(null, t.p_processing);
      pollProgress(job);
      poller = setInterval(function () { pollProgress(job); }, 700);
    };

    function done(err, data) {
      if (finished) return;
      finished = true;
      clearInterval(poller); clearTimeout(slowTimer);
      if (err) { setStatus(err, 'error'); hideProgress(); busy = false; render(); track('tool_error', { reason: errReason });
        var lim = /429|audio_too_long|too_many_files|file_too_large|daily_quota/.exec(errReason);
        if (lim) offerWaitlist(lim[0] === '429' ? 'hourly' : lim[0]);
        return; }
      track('tool_done');
      setProgress(100, t.p_finishing);
      setTimeout(function () {
        hideProgress(); setStatus('');
        busy = false; render();
        try { showResult(data); } catch (e) { setStatus(e.message, 'error'); }
      }, 300);
    }
    function respObj() {
      return { status: xhr.status, json: function () {
        return new Promise(function (res, rej) { try { res(JSON.parse(xhr.responseText)); } catch (e) { rej(e); } });
      } };
    }
    var errReason = '';
    xhr.onload = function () {
      if (xhr.status !== 429) clearLimit();
      errReason = 'http_' + xhr.status;
      if (xhr.status >= 200 && xhr.status < 300) {
        var data; try { data = JSON.parse(xhr.responseText); } catch (e) { return done(t.generic_error); }
        done(null, data);
      } else {
        try { var c = JSON.parse(xhr.responseText).code; if (c) errReason += ':' + String(c).slice(0, 30); } catch (e) {}
        errorFrom(respObj()).then(function (m) { done(m); });
      }
    };
    xhr.onerror = function () { errReason = 'network'; done(t.network); };
    xhr.ontimeout = function () { errReason = 'timeout'; done(t.timeout); };
    xhr.send(fd);
  });

  function newJobId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '');
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }
  function setProgress(percent, label) {
    bar.classList.add('show');
    var fill = bar.firstElementChild;
    if (percent === null) {
      bar.classList.add('indeterminate'); fill.style.width = '';
      bar.removeAttribute('aria-valuenow');
    } else {
      bar.classList.remove('indeterminate'); fill.style.width = percent + '%';
      bar.setAttribute('aria-valuenow', percent);
    }
    if (label) setStatus(label, 'busy');
  }
  function hideProgress() {
    bar.classList.remove('show', 'indeterminate');
    bar.firstElementChild.style.width = '0';
  }
  function pollProgress(job) {
    fetch(API + '/api/progress/' + job).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (p) {
        if (!p || !busy) return;
        var key = 'p_' + p.stage;
        var label = t[key] || t.p_processing;
        if (p.total > 0) {
          var n = Math.min(p.total, Math.floor(p.done) + 1);
          label = label.replace('{n}', n).replace('{total}', p.total);
          setProgress(Math.max(2, Math.min(99, p.percent)), label);
        } else {
          setProgress(null, label.replace('{n}', '').replace('{total}', ''));
        }
      }).catch(function () { /* polling is best-effort */ });
  }

  resetBtn.addEventListener('click', function () {
    files = []; result.classList.remove('show'); resetBtn.hidden = true; setStatus(''); render();
    document.querySelectorAll('#tool-options input[type=password]').forEach(function (el) { el.value = ''; });
    zone.focus();
  });

  render();
})();
