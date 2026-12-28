/* Fill & Sign PDF editor.
   The PDF is shown page by page (PDF.js, in the browser). Two kinds of input:
   - the form's own fields (if it has any) become real inputs on top of the page;
     only the ones the user changes are sent, as `fields` {name: value}
   - boxes the user places with the toolbar: text, ✓, ✗, date (a text box), signature.
     Sent as `items` [{type, page, x, y, w, h, text, size}] in fractions of the page
     as seen; text size in points. The server (app/routers/edit.py /fill) draws them
     in the same place, with the same font (assets/fonts/fill-*.woff2 = FillSans).
   The signature is drawn or typed in a small dialog and sent once as signature_image. */
(function () {
  var host = document.getElementById('fill');
  if (!host) return;
  var S = host.dataset;
  var rtl = document.documentElement.dir === 'rtl';
  var FONT = 'FillSans, "Noto Sans Hebrew", Arial, sans-serif';

  var pv = null;      // {pdf, count, n, dims: {n: [w, h]}, fields: {n: [...]}, items: [], active}
  var vals = {};      // form field values the user changed
  var detVals = {};   // values typed into places found on a flat form (see detect())
  var showDet = true;
  var API = (window.PDFPro && window.PDFPro.API) || 'https://pdfproweb.onrender.com';
  var dirty = {};
  var tool = 'text', seq = 0, token = 0, lib = null, renderTask = null, zoom = 1, lastFile = null;
  var sigImg = null;  // data URL of the signature, once made
  var el = {};

  // ── helpers
  function mk(tag, cls, txt) { var e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }
  function dims(n) { return pv.dims[n] || [612, 792]; }
  function byId(id) { for (var i = 0; i < pv.items.length; i++) if (pv.items[i].id === id) return pv.items[i]; return null; }
  function pxPerPt() { return el.stage.clientWidth / dims(pv.n)[0]; }
  var mctx = document.createElement('canvas').getContext('2d');
  function textW(text, size) { mctx.font = size + 'px ' + FONT; return mctx.measureText(text || '').width; }
  function today() {
    try { return new Intl.DateTimeFormat(rtl ? 'he-IL' : undefined, { day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date()).replace(/\./g, '/'); }
    catch (e) { var d = new Date(); return ('0' + d.getDate()).slice(-2) + '/' + ('0' + (d.getMonth() + 1)).slice(-2) + '/' + d.getFullYear(); }
  }
  function track(name, extra) { if (window.gtag) gtag('event', name, Object.assign({ tool: 'fill-pdf' }, extra || {})); }

  // a text box keeps its start edge (right in Hebrew, left in English) where the user tapped
  function fitText(it) {
    var d = dims(it.n);
    var wPt = Math.max(textW(it.text || S.placeholder, it.size) + it.size * 0.6, it.size * 3);
    var w = Math.min(wPt / d[0], 0.98);
    if (it.anchor === 'r') it.x = it.ax - w; else it.x = it.ax;
    it.w = w; it.h = it.size * 1.35 / d[1];
    clamp(it);
  }
  function clamp(it) {
    it.x = Math.min(Math.max(it.x, 0), 1 - it.w);
    it.y = Math.min(Math.max(it.y, 0), 1 - it.h);
    if (it.type === 'text') it.ax = it.anchor === 'r' ? it.x + it.w : it.x;
  }

  // ── build the editor once
  function build() {
    host.innerHTML = '';
    var bar = mk('div', 'fl-bar'); bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', S.label);
    var IC = {
      text: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
      check: '<polyline points="4,12.5 9.5,18 20,6"/>',
      cross: '<path d="M6 6l12 12M18 6L6 18"/>',
      date: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
      sig: '<path d="M3 17c3-1 4-9 7-9s-1 9 2 9 3-4 5-4 2 3 4 3"/><path d="M3 21h18"/>',
      undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-3"/>'
    };
    function svg(k) { return '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + IC[k] + '</svg>'; }
    [['text', S.tText], ['check', S.tCheck], ['cross', S.tCross], ['date', S.tDate], ['sig', S.tSig]].forEach(function (t) {
      var b = mk('button', 'fl-tool'); b.type = 'button'; b.dataset.tool = t[0];
      var i = mk('span', 'fl-ic'); i.innerHTML = svg(t[0]);
      b.appendChild(i); b.appendChild(mk('span', 'fl-tl', t[1]));
      bar.appendChild(b);
    });
    el.undo = mk('button', 'fl-tool fl-undo'); el.undo.type = 'button'; el.undo.disabled = true;
    el.undo.setAttribute('aria-label', S.undo);
    var ui = mk('span', 'fl-ic'); ui.innerHTML = svg('undo'); el.undo.appendChild(ui); el.undo.appendChild(mk('span', 'fl-tl', S.undo));
    bar.appendChild(el.undo);
    el.undo.addEventListener('click', undo);
    el.bar = bar;
    el.hint = mk('p', 'hint fl-hint');
    el.fieldsNote = mk('p', 'fl-note'); el.fieldsNote.hidden = true;
    var nav = mk('div', 'sp-nav fl-nav');
    el.prev = mk('button', null, rtl ? '›' : '‹'); el.prev.type = 'button'; el.prev.setAttribute('aria-label', S.prev);
    el.next = mk('button', null, rtl ? '‹' : '›'); el.next.type = 'button'; el.next.setAttribute('aria-label', S.next);
    el.info = mk('span', 'sp-info');
    var zoomBox = mk('span', 'fl-zoom');
    el.zout = mk('button', null, '−'); el.zout.type = 'button'; el.zout.setAttribute('aria-label', S.zoomOut);
    el.zin = mk('button', null, '+'); el.zin.type = 'button'; el.zin.setAttribute('aria-label', S.zoomIn);
    zoomBox.appendChild(el.zout); zoomBox.appendChild(el.zin);
    nav.appendChild(el.prev); nav.appendChild(el.info); nav.appendChild(el.next); nav.appendChild(zoomBox);
    el.wrap = mk('div', 'fl-wrap');
    el.stage = mk('div', 'sp-stage fl-stage');
    el.canvas = mk('canvas'); el.layer = mk('div', 'fl-layer');
    el.stage.appendChild(el.canvas); el.stage.appendChild(el.layer);
    el.wrap.appendChild(el.stage);
    el.summary = mk('p', 'sp-summary fl-summary'); el.summary.setAttribute('aria-live', 'polite');
    el.strip = mk('div', 'sp-thumbs'); el.strip.hidden = true;
    [bar, el.hint, el.fieldsNote, nav, el.wrap, el.summary, el.strip].forEach(function (x) { host.appendChild(x); });

    bar.addEventListener('click', function (e) {
      var b = e.target.closest('.fl-tool'); if (!b || !b.dataset.tool) return;
      if (b.dataset.tool === 'sig' && !sigImg) { openPad(function () { setTool('sig'); }); return; }
      setTool(b.dataset.tool);
    });
    el.prev.addEventListener('click', function () { if (pv && pv.n > 1) show(pv.n - 1); });
    el.next.addEventListener('click', function () { if (pv && pv.n < pv.count) show(pv.n + 1); });
    el.zin.addEventListener('click', function () { setZoom(zoom * 1.4); });
    el.zout.addEventListener('click', function () { setZoom(zoom / 1.4); });
    el.strip.addEventListener('click', function (e) { var t = e.target.closest('.sp-thumb'); if (t && pv) show(+t.dataset.n); });
    stageEvents();
    pinchEvents();
    host.addEventListener('focusin', function (e) { if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName) && e.target.closest('.fl-stage')) document.body.classList.add('fl-typing'); });
    host.addEventListener('focusout', function () { setTimeout(function () { var a = document.activeElement; if (!(a && a.closest && a.closest('.fl-stage') && /INPUT|TEXTAREA|SELECT/.test(a.tagName))) document.body.classList.remove('fl-typing'); }, 80); });
    setTool('text');
  }

  var seenKey = 'pdfpro-fill-seen';
  function seen() { try { return localStorage.getItem(seenKey) === '1'; } catch (e) { return false; } }
  function markSeen() { el.hint.hidden = true; try { localStorage.setItem(seenKey, '1'); } catch (e) {} }
  function setTool(t) {
    tool = t;
    el.bar.querySelectorAll('.fl-tool').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.tool === t)); });
    el.hint.textContent = { text: S.hText, check: S.hMark, cross: S.hMark, date: S.hDate, sig: S.hSig }[t];
    if (seen()) el.hint.hidden = true;
  }
  // two-finger pinch on the page: the stage widens live, keeping the point between the
  // fingers in place, and the page is redrawn sharp when the fingers lift. One finger
  // still scrolls natively.
  var pinch = null, pinchedAt = 0;
  function pinchDist(t) { return Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY); }
  function liveZoom(z, mx, my) {
    var r = el.stage.getBoundingClientRect(), fx = (mx - r.left) / r.width, fy = (my - r.top) / r.height;
    zoom = Math.min(Math.max(z, 1), 8);
    el.stage.style.width = (zoom * 100) + '%'; el.stage.style.maxWidth = zoom > 1 ? 'none' : '';
    var r2 = el.stage.getBoundingClientRect();
    el.wrap.scrollLeft += r2.left + fx * r2.width - mx;
    window.scrollBy(0, r2.top + fy * r2.height - my);
  }
  function pinchEvents() {
    el.wrap.addEventListener('touchstart', function (e) {
      if (e.touches.length !== 2 || !pv) return;
      var t = e.touches;
      pinch = { d0: pinchDist(t), z0: zoom };
    }, { passive: true });
    el.wrap.addEventListener('touchmove', function (e) {
      if (!pinch || e.touches.length !== 2) return;
      e.preventDefault();
      var t = e.touches;
      liveZoom(pinch.z0 * pinchDist(t) / pinch.d0, (t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2);
    }, { passive: false });
    el.wrap.addEventListener('touchend', function (e) {
      if (!pinch || e.touches.length > 1) return;
      pinch = null; pinchedAt = Date.now();
      if (pv) show(pv.n);
    });
  }
  function setZoom(z) {
    zoom = Math.min(Math.max(z, 1), 8);
    el.stage.style.width = (zoom * 100) + '%';
    el.stage.style.maxWidth = zoom > 1 ? 'none' : '';
    if (pv) show(pv.n);
  }

  // ── undo: a copy of the boxes before each change
  var hist = [];
  function snap() {
    if (!pv) return;
    hist.push(JSON.stringify(pv.items)); if (hist.length > 60) hist.shift();
    if (el.undo) el.undo.disabled = false;
  }
  function undo() {
    if (!pv || !hist.length) return;
    pv.items = JSON.parse(hist.pop()); pv.active = null; editing = null;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    el.undo.disabled = !hist.length;
    var onPage = pv.items.filter(function (it) { return it.n === pv.n; }).length;
    paint();
    if (!onPage && pv.items.length) show(pv.items[pv.items.length - 1].n);
  }
  document.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z') && pv && !host.hidden &&
        !(document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName))) { e.preventDefault(); undo(); }
  });

  // ── items on the page
  function add(type, fx, fy) {
    snap(); markSeen();
    var d = dims(pv.n), it = { id: ++seq, type: type, n: pv.n };
    if (type === 'text' || type === 'date') {
      it.type = 'text'; it.size = 11; it.text = type === 'date' ? today() : '';
      it.anchor = rtl ? 'r' : 'l'; it.ax = fx;
      it.y = fy - it.size * 0.7 / d[1];
      fitText(it);
    } else if (type === 'check' || type === 'cross') {
      var s = 12; it.w = s / d[0]; it.h = s / d[1]; it.x = fx - it.w / 2; it.y = fy - it.h / 2; clamp(it);
    } else if (type === 'sig') {
      it.w = 0.25; it.h = it.w * d[0] * (sigImg.h / sigImg.w) / d[1]; it.x = fx - it.w / 2; it.y = fy - it.h / 2; clamp(it);
    }
    pv.items.push(it); pv.active = it.id;
    track('fill_item', { kind: type });
    return it;
  }
  function remove(id) { snap(); pv.items = pv.items.filter(function (x) { return x.id !== id; }); if (pv.active === id) pv.active = null; if (editing === id) editing = null; }

  function paint() {
    if (!pv || !pv.dims[pv.n]) return;
    el.layer.querySelectorAll('.fl-item').forEach(function (x) { x.remove(); });
    var px = pxPerPt();
    pv.items.filter(function (it) { return it.n === pv.n; }).forEach(function (it) {
      var box = mk('div', 'fl-item fl-' + it.type + (it.id === pv.active ? ' active' : '') + (it.id === editing ? ' editing' : ''));
      box.dataset.id = it.id;
      box.style.left = (it.x * 100) + '%'; box.style.top = (it.y * 100) + '%';
      box.style.width = (it.w * 100) + '%'; box.style.height = (it.h * 100) + '%';
      if (it.type === 'text') {
        var inp = mk('input', 'fl-input'); inp.type = 'text'; inp.dir = 'auto'; inp.value = it.text;
        inp.placeholder = S.placeholder; inp.setAttribute('aria-label', S.tText);
        inp.style.fontSize = (it.size * px) + 'px'; inp.style.fontFamily = FONT;
        box.appendChild(inp);
        var grip = mk('span', 'fl-grip', '⠿'); grip.title = S.move; grip.setAttribute('aria-hidden', 'true'); box.appendChild(grip);
      } else if (it.type === 'sig') {
        var img = mk('img'); img.src = sigImg.url; img.alt = S.tSig; img.draggable = false; box.appendChild(img);
      } else {
        // drawn as SVG, the same strokes the server draws, so it shows on every phone
        var m = mk('span', 'fl-mark');
        m.innerHTML = it.type === 'check'
          ? '<svg viewBox="0 0 100 100" aria-hidden="true"><polyline points="12,52 40,80 90,18" fill="none" stroke="#111" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/></svg>'
          : '<svg viewBox="0 0 100 100" aria-hidden="true"><path d="M16 16 84 84M16 84 84 16" fill="none" stroke="#111" stroke-width="12" stroke-linecap="round"/></svg>';
        box.appendChild(m);
      }
      var h = mk('span', 'fl-size'); h.title = S.resize; box.appendChild(h);
      var x = mk('button', 'fl-del', '×'); x.type = 'button'; x.setAttribute('aria-label', S.remove); box.appendChild(x);
      el.layer.appendChild(box);
    });
    summary();
  }
  function summary() {
    var k = pv.items.filter(function (it) { return it.type !== 'text' || it.text.trim(); }).length;
    var f = Object.keys(dirty).length + detFilled();
    var parts = [];
    if (k) parts.push(S.countItems.replace('{k}', k));
    if (f) parts.push(S.countFields.replace('{k}', f));
    el.summary.textContent = parts.join(' · ');
    if (!el.strip.hidden) {
      var per = {};
      pv.items.forEach(function (it) { per[it.n] = (per[it.n] || 0) + 1; });
      el.strip.querySelectorAll('.sp-thumb').forEach(function (b) {
        var n = +b.dataset.n, g = b.querySelector('.sp-badge');
        b.classList.toggle('current', n === pv.n);
        g.hidden = !per[n]; g.textContent = per[n] || '';
      });
    }
  }

  // ── the form's own fields, as inputs over the page
  function paintFields(list) {
    el.layer.querySelectorAll('.fl-field').forEach(function (x) { x.remove(); });
    var px = pxPerPt();
    (list || []).forEach(function (f) {
      var w;
      if (f.kind === 'text') {
        w = mk(f.multi ? 'textarea' : 'input', 'fl-field fl-ftext');
        if (!f.multi) w.type = 'text';
        w.dir = 'auto';
        w.value = f.name in vals ? vals[f.name] : (f.value || '');
        w.style.fontSize = Math.max(7, Math.min(f.h * dims(pv.n)[1] * 0.68, 13) * px) + 'px';
        w.addEventListener('input', function () { vals[f.name] = w.value; dirty[f.name] = 1; summary(); syncSame(f.name, w); });
      } else if (f.kind === 'check') {
        w = mk('input', 'fl-field fl-fcheck'); w.type = 'checkbox';
        w.checked = f.name in vals ? !!vals[f.name] : !!f.checked;
        w.addEventListener('change', function () { vals[f.name] = w.checked; dirty[f.name] = 1; summary(); });
      } else if (f.kind === 'radio') {
        w = mk('input', 'fl-field fl-fcheck'); w.type = 'radio'; w.name = 'fl-r-' + f.name;
        w.checked = f.name in vals ? vals[f.name] === f.on : !!f.checked;
        w.addEventListener('change', function () { if (w.checked) { vals[f.name] = f.on; dirty[f.name] = 1; summary(); } });
      } else if (f.kind === 'choice') {
        w = mk('select', 'fl-field fl-fchoice');
        var o0 = mk('option', null, ''); o0.value = ''; w.appendChild(o0);
        f.options.forEach(function (o) { var op = mk('option', null, o.d); op.value = o.v; w.appendChild(op); });
        w.value = f.name in vals ? vals[f.name] : (f.value || '');
        w.style.fontSize = Math.max(7, Math.min(f.h * dims(pv.n)[1] * 0.6, 12) * px) + 'px';
        w.addEventListener('change', function () { vals[f.name] = w.value; dirty[f.name] = 1; summary(); });
      } else return;
      w.dataset.field = f.name;
      w.setAttribute('aria-label', f.label || f.name);
      w.style.left = (f.x * 100) + '%'; w.style.top = (f.y * 100) + '%';
      w.style.width = (f.w * 100) + '%'; w.style.height = (f.h * 100) + '%';
      el.layer.appendChild(w);
    });
  }
  // places found on a flat form: inputs and tick boxes like real fields, dashed
  function paintDet() {
    el.layer.querySelectorAll('.fl-det').forEach(function (x) { x.remove(); });
    var list = showDet && pv.det[pv.n]; if (!list) return;
    var px = pxPerPt(), d = dims(pv.n);
    list.forEach(function (f) {
      var w;
      if (f.kind === 'check') {
        w = mk('input', 'fl-field fl-fcheck fl-det'); w.type = 'checkbox'; w.checked = !!detVals[f.id];
        w.addEventListener('change', function () { detVals[f.id] = w.checked; summary(); });
      } else {
        w = mk('input', 'fl-field fl-ftext fl-det'); w.type = 'text'; w.value = detVals[f.id] || '';
        var size = detSize(f, d);
        w.style.fontSize = (size * px) + 'px';
        if (f.comb) {
          // one character per printed box
          var cellPx = (f.comb[1] - f.comb[0]) * el.stage.clientWidth, digit = textW('0', size) * px;
          w.dir = 'ltr'; w.inputMode = 'numeric'; w.maxLength = f.comb.length - 1;
          w.style.letterSpacing = Math.max(0, cellPx - digit) + 'px';
          w.style.paddingLeft = ((f.comb[0] - f.x) * el.stage.clientWidth + (cellPx - digit) / 2) + 'px';
          w.style.paddingRight = '0'; w.style.textAlign = 'left';
        } else w.dir = 'auto';
        w.addEventListener('input', function () { detVals[f.id] = w.value; markSeen(); summary(); });
      }
      w.dataset.det = f.id;
      w.setAttribute('aria-label', f.kind === 'check' ? S.tCheck : S.tText);
      w.style.left = (f.x * 100) + '%'; w.style.top = (f.y * 100) + '%';
      w.style.width = (f.w * 100) + '%'; w.style.height = (f.h * 100) + '%';
      el.layer.appendChild(w);
    });
  }
  function detSize(f, d) { return Math.min(Math.max(f.h * d[1] * 0.72, 6), 12); }
  function detFilled() { return Object.keys(detVals).filter(function (k) { var v = detVals[k]; return v === true || (typeof v === 'string' && v.trim()); }).length; }

  // a flat form (no real fields): ask the server where the blanks, lines and tick boxes are
  function detect() {
    var my = token, file = pv && pv.file; if (!file) return;
    el.fieldsNote.textContent = S.detecting; el.fieldsNote.hidden = false;
    var fd = new FormData(); fd.append('file', file);
    fetch(API + '/api/edit/detect-fields', { method: 'POST', body: fd }).then(function (r) { return r.ok ? r.json() : null; }).then(function (res) {
      if (!res || !pv || my !== token) { el.fieldsNote.hidden = true; return; }
      var total = 0, seq2 = 0, need = [];
      (res.pages || []).forEach(function (p) {
        if (!p.fields || !p.fields.length) return;
        pv.det[p.page] = p.fields.map(function (f) { f.id = 'd' + (++seq2); return f; });
        total += p.fields.length;
        if (!pv.dims[p.page]) need.push(p.page);
      });
      if (!total) { el.fieldsNote.hidden = true; return; }
      // page sizes for pages not shown yet, so text sizes can be worked out on submit
      return Promise.all(need.map(function (n) { return pv.pdf.getPage(n).then(function (pg) { var v = pg.getViewport({ scale: 1 }); pv.dims[n] = pv.dims[n] || [v.width, v.height]; }); })).then(function () {
        if (!pv || my !== token) return;
        el.fieldsNote.innerHTML = '';
        el.fieldsNote.appendChild(document.createTextNode(S.detected.replace('{k}', total) + ' '));
        var t = mk('button', 'link-btn', S.hideDet); t.type = 'button';
        t.addEventListener('click', function () { showDet = !showDet; t.textContent = showDet ? S.hideDet : S.showDet; paintDet(); });
        el.fieldsNote.appendChild(t);
        el.hint.hidden = true;
        paintDet();
        track('fill_detected', { count: total });
      });
    }).catch(function () { if (my === token) el.fieldsNote.hidden = true; });
  }
  // what was typed into the found places becomes ordinary boxes for the server
  function detItems() {
    var out = [];
    Object.keys(pv.det).forEach(function (n) {
      n = +n; var d = dims(n), W = d[0], H = d[1];
      pv.det[n].forEach(function (f) {
        var v = detVals[f.id];
        if (f.kind === 'check') {
          if (v === true) out.push({ type: 'check', page: n, x: f.x, y: f.y, w: f.w, h: f.h });
          return;
        }
        if (typeof v !== 'string' || !v.trim()) return;
        var size = detSize(f, d), pad = size * 0.15;
        var y = f.y + (f.h - size * 1.35 / H) / 2;
        var hh = size * 1.35 / H;
        if (f.comb) {
          v.replace(/\s+/g, '').split('').slice(0, f.comb.length - 1).forEach(function (ch, i) {
            var cx = (f.comb[i] + f.comb[i + 1]) / 2 * W, cw = textW(ch, size);
            out.push({ type: 'text', page: n, text: ch, size: size, x: (cx - cw / 2 - pad) / W, y: y, w: (cw + size * 0.6) / W, h: hh });
          });
          return;
        }
        var t = v.trim(), wPt = textW(t, size) + size * 0.6;
        var rtlText = /^[^A-Za-z\u00C0-\u024F\u0590-\u05FF]*[\u0590-\u05FF]/.test(t);
        var x0 = rtlText ? ((f.x + f.w) * W - 2 + pad - wPt) : (f.x * W + 2 - pad);
        out.push({ type: 'text', page: n, text: t, size: size, x: Math.max(0, x0 / W), y: y, w: Math.min(wPt / W, 1), h: hh });
      });
    });
    return out;
  }

  function syncSame(name, src) {
    el.layer.querySelectorAll('.fl-ftext').forEach(function (x) { if (x !== src && x.dataset.field === name) x.value = src.value; });
  }
  function readFields(page, n) {
    return page.getAnnotations({ intent: 'display' }).then(function (anns) {
      var vp = page.getViewport({ scale: 1 }), out = [];
      anns.forEach(function (a) {
        if (a.subtype !== 'Widget' || !a.fieldName || a.readOnly || a.hidden) return;
        var r = vp.convertToViewportRectangle(a.rect);
        var x0 = Math.min(r[0], r[2]), y0 = Math.min(r[1], r[3]), x1 = Math.max(r[0], r[2]), y1 = Math.max(r[1], r[3]);
        var f = { name: a.fieldName, label: a.alternativeText || '', x: x0 / vp.width, y: y0 / vp.height, w: (x1 - x0) / vp.width, h: (y1 - y0) / vp.height };
        if (a.fieldType === 'Tx') { f.kind = 'text'; f.multi = !!a.multiLine; f.value = typeof a.fieldValue === 'string' ? a.fieldValue : ''; }
        else if (a.fieldType === 'Btn' && a.checkBox) { f.kind = 'check'; f.checked = a.fieldValue && a.fieldValue !== 'Off'; }
        else if (a.fieldType === 'Btn' && a.radioButton) { f.kind = 'radio'; f.on = a.buttonValue; f.checked = a.fieldValue === a.buttonValue; }
        else if (a.fieldType === 'Ch') { f.kind = 'choice'; f.value = Array.isArray(a.fieldValue) ? (a.fieldValue[0] || '') : (a.fieldValue || ''); f.options = (a.options || []).map(function (o) { return { v: o.exportValue, d: o.displayValue }; }); }
        else return;
        out.push(f);
      });
      pv.fields[n] = out;
      return out;
    }).catch(function () { pv.fields[n] = []; return []; });
  }

  // ── pointer. Tap empty paper: add a box (the previous one stays where it is).
  // Drag a box: move it. Drag its corner: resize. Tap a text box: type in it (the
  // keyboard opens only then, so on a phone the box can be placed first).
  var editing = null;   // id of the text box being typed in
  function snapBefore(o) { if (!o.snapped) { o.snapped = true; snap(); } }
  function stageEvents() {
    function at(e) { var r = el.stage.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; }
    var op = null, downAt = null, wasTyping = false, justDragged = false, ptype = 'mouse';
    el.stage.addEventListener('pointerdown', function (e) {
      if (!pv) return;
      ptype = e.pointerType || 'mouse';
      wasTyping = !!(document.activeElement && document.activeElement.classList.contains('fl-input'));
      var box = e.target.closest('.fl-item');
      if (!box) { downAt = [e.clientX, e.clientY]; return; }
      downAt = null;
      if (e.target.classList.contains('fl-del')) return;
      var it = byId(+box.dataset.id); if (!it) return;
      var grip = e.target.classList.contains('fl-grip'), size = e.target.classList.contains('fl-size');
      if (editing === it.id && !grip && !size) return;   // typing: the input handles it
      e.preventDefault();
      var p = at(e);
      op = { it: it, box: box, mode: size ? 'size' : 'move', started: size || grip, id: e.pointerId, sx: e.clientX, sy: e.clientY,
             dx: p[0] - it.x, dy: p[1] - it.y, x0: it.x, y0: it.y, w0: it.w, h0: it.h, s0: it.size, p0: p };
      if (op.started) { snapBefore(op); el.stage.setPointerCapture(e.pointerId); }
      if (pv.active !== it.id) { pv.active = it.id; el.layer.querySelectorAll('.fl-item').forEach(function (x) { x.classList.toggle('active', x === box); }); }
    });
    el.stage.addEventListener('pointermove', function (e) {
      if (!op) return;
      if (!op.started) {
        if (Math.abs(e.clientX - op.sx) + Math.abs(e.clientY - op.sy) < 6) return;
        op.started = true; snapBefore(op); el.stage.setPointerCapture(op.id);
      }
      var p = at(e), it = op.it;
      if (op.mode === 'move') {
        it.x = p[0] - op.dx; it.y = p[1] - op.dy; clamp(it);
        op.box.style.left = (it.x * 100) + '%'; op.box.style.top = (it.y * 100) + '%';
        return;
      }
      if (it.type === 'text') {
        // grows and shrinks with the finger's movement from where it started, so it never jumps
        var k = Math.max(0.3, (op.h0 + (p[1] - op.p0[1])) / op.h0);
        it.size = Math.min(Math.max(op.s0 * k, 4), 150); it.y = op.y0; fitText(it);
      } else {
        var dxp = p[0] - op.p0[0];
        var nw = Math.max(op.w0 * 0.3, op.w0 + (rtl ? -dxp : dxp));
        it.w = Math.min(nw, 1); it.h = op.h0 * (it.w / op.w0);
        if (rtl) it.x = op.x0 + op.w0 - it.w;
        clamp(it);
      }
      paint(); op.box = el.layer.querySelector('.fl-item[data-id="' + it.id + '"]');
    });
    ['pointerup', 'pointercancel'].forEach(function (ev) {
      el.stage.addEventListener(ev, function () {
        if (op && op.started) { justDragged = true; op = null; paint(); }
        else if (ev === 'pointercancel') op = null;
      });
    });
    el.stage.addEventListener('click', function (e) {
      if (!pv) return;
      var t = e.target;
      if (t.classList.contains('fl-del')) { var gone = +t.closest('.fl-item').dataset.id; remove(gone); if (editing === gone) editing = null; op = null; paint(); return; }
      if (justDragged) { justDragged = false; op = null; return; }
      if (Date.now() - pinchedAt < 400) { downAt = null; op = null; return; }
      var box = t.closest('.fl-item');
      if (box || op) {
        var it = op ? op.it : byId(+box.dataset.id); op = null;
        if (!it) return;
        pv.active = it.id;
        if (it.type === 'text' && editing !== it.id) { editing = it.id; paint(); focusText(it); }
        else if (it.type !== 'text') paint();
        return;
      }
      if (t.closest('.fl-field')) {
        // a found place tapped with the date or signature tool gets the date / the signature
        if (t.classList.contains('fl-det') && t.classList.contains('fl-ftext') && tool === 'date') {
          t.value = today(); detVals[t.dataset.det] = t.value; summary(); return;
        }
        if (!(t.classList.contains('fl-det') && tool === 'sig')) return;
      }
      var start = downAt; downAt = null;
      if (!start || Math.abs(e.clientX - start[0]) + Math.abs(e.clientY - start[1]) > 10) return;   // a scroll or a pan
      if (editing !== null || wasTyping) {
        // the keyboard was open: this tap just closes it
        editing = null; pv.active = null;
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        paint(); return;
      }
      var p = at(e);
      if (tool === 'sig' && !sigImg) { openPad(function () { add('sig', p[0], p[1]); paint(); }); return; }
      var n = add(tool, p[0], p[1]);
      // with a mouse you type straight away; on a touch screen you place the box first
      if (n.type === 'text' && ptype === 'mouse') { editing = n.id; paint(); focusText(n); }
      else paint();
    });
    el.layer.addEventListener('input', function (e) {
      if (!e.target.classList.contains('fl-input')) return;
      var box = e.target.closest('.fl-item'), it = byId(+box.dataset.id); if (!it) return;
      it.text = e.target.value; fitText(it);
      box.style.left = (it.x * 100) + '%'; box.style.width = (it.w * 100) + '%';
      summary();
    });
    el.layer.addEventListener('keydown', function (e) {
      var box = e.target.closest('.fl-item'); if (!box) return;
      var it = byId(+box.dataset.id); if (!it) return;
      if (e.target.classList.contains('fl-input')) {
        if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); editing = null; e.target.blur(); paint(); }
        return;
      }
      var k = { ArrowLeft: [-0.005, 0], ArrowRight: [0.005, 0], ArrowUp: [0, -0.005], ArrowDown: [0, 0.005] }[e.key];
      if (k) { it.x += k[0]; it.y += k[1]; clamp(it); e.preventDefault(); paint(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { remove(it.id); e.preventDefault(); paint(); }
    });
    el.layer.addEventListener('focusout', function (e) {
      if (!e.target.classList.contains('fl-input')) return;
      setTimeout(function () {
        var a = document.activeElement;
        if (editing !== null && !(a && a.classList && a.classList.contains('fl-input'))) { editing = null; paint(); }
      }, 120);
    });
  }
  function focusText(it) {
    var i = el.layer.querySelector('.fl-item[data-id="' + it.id + '"] .fl-input');
    if (!i) return;
    i.focus();
    try { var L = i.value.length; i.setSelectionRange(L, L); } catch (e) {}
  }

  // ── pages
  function show(n) {
    var my = ++token;
    pv.n = n;
    el.info.textContent = S.page.replace('{n}', n).replace('{m}', pv.count);
    el.prev.disabled = n <= 1; el.next.disabled = n >= pv.count;
    return pv.pdf.getPage(n).then(function (page) {
      if (my !== token) return;
      var base = page.getViewport({ scale: 1 });
      pv.dims[n] = [base.width, base.height];
      el.stage.style.aspectRatio = base.width + ' / ' + base.height;
      var cssW = el.stage.clientWidth || 320, dpr = Math.min(window.devicePixelRatio || 1, 2);
      // phones can't draw a canvas past ~16 million pixels: at high zoom draw a little
      // softer rather than not at all
      var sc = Math.min(cssW / base.width * dpr, Math.sqrt(12e6 / (base.width * base.height)));
      var vp = page.getViewport({ scale: sc });
      el.canvas.width = Math.round(vp.width); el.canvas.height = Math.round(vp.height);
      if (renderTask) { try { renderTask.cancel(); } catch (e) {} }
      // forms are drawn by our own inputs, so the canvas leaves them out
      renderTask = page.render({ canvasContext: el.canvas.getContext('2d'), viewport: vp, annotationMode: lib.v.AnnotationMode.ENABLE_FORMS });
      var f = pv.fields[n] ? Promise.resolve(pv.fields[n]) : readFields(page, n);
      return f.then(function (list) {
        if (my !== token) return;
        paintFields(list); paintDet(); paint();
        return renderTask.promise.catch(function () {});
      });
    });
  }
  function thumbs() {
    if (pv.count < 2) return;
    el.strip.hidden = false; el.strip.innerHTML = '';
    var frag = document.createDocumentFragment();
    for (var n = 1; n <= pv.count; n++) {
      var b = mk('button', 'sp-thumb'); b.type = 'button'; b.dataset.n = n;
      b.setAttribute('aria-label', S.page.replace('{n}', n).replace('{m}', pv.count));
      var c = mk('canvas'); c.width = 1; c.height = 1;
      b.appendChild(c); b.appendChild(mk('span', 'sp-tn', n));
      var g = mk('span', 'sp-badge'); g.hidden = true; b.appendChild(g);
      frag.appendChild(b);
    }
    el.strip.appendChild(frag);
    var pdf = pv.pdf;
    var io = 'IntersectionObserver' in window ? new IntersectionObserver(function (en) {
      en.forEach(function (x) {
        if (!x.isIntersecting) return; io.unobserve(x.target);
        var c = x.target.querySelector('canvas');
        pdf.getPage(+x.target.dataset.n).then(function (page) {
          var b0 = page.getViewport({ scale: 1 }), vp = page.getViewport({ scale: 56 / b0.width * Math.min(window.devicePixelRatio || 1, 2) });
          c.width = Math.round(vp.width); c.height = Math.round(vp.height);
          return page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
        }).catch(function () {});
      });
    }, { root: el.strip, rootMargin: '0px 200px' }) : null;
    if (io) el.strip.querySelectorAll('.sp-thumb').forEach(function (b) { io.observe(b); });
  }
  function loadLib() {
    if (!lib) {
      var imp = new Function('u', 'return import(u)');
      lib = imp('/assets/vendor/pdfjs/pdf.min.mjs').then(function (m) {
        m.GlobalWorkerOptions.workerSrc = '/assets/vendor/pdfjs/pdf.worker.min.mjs';
        return { v: m };
      });
    }
    return lib;
  }
  function open(file) {
    var my = ++token;
    pv = null; vals = {}; dirty = {}; editing = null; detVals = {}; showDet = true; hist = [];
    if (el.undo) el.undo.disabled = true;
    var zone = document.getElementById('tool-dropzone');
    if (!file || !/\.pdf$/i.test(file.name)) { host.hidden = true; if (zone) zone.hidden = false; document.body.classList.remove('fl-on'); return; }
    host.hidden = false;
    // the editor takes the place of the drop zone; the file row's Remove brings it back
    if (zone) zone.hidden = true;
    document.body.classList.add('fl-on');
    if (!el.stage) build();
    el.layer.innerHTML = ''; el.summary.textContent = ''; el.info.textContent = S.loading; el.fieldsNote.hidden = true;
    var fontReady = document.fonts && document.fonts.load ? Promise.all([document.fonts.load('12px FillSans', 'אבג'), document.fonts.load('12px FillSans', 'abc')]).catch(function () {}) : Promise.resolve();
    Promise.all([loadLib(), file.arrayBuffer(), fontReady]).then(function (r) {
      lib = Promise.resolve(r[0]); var L = r[0];
      return L.v.getDocument({ data: new Uint8Array(r[1]), isEvalSupported: false, standardFontDataUrl: '/assets/vendor/pdfjs/standard_fonts/' }).promise.then(function (pdf) { return [L, pdf]; });
    }).then(function (x) {
      if (my !== token) return;
      lib = x[0];
      pv = { pdf: x[1], count: x[1].numPages, n: 1, dims: {}, fields: {}, items: [], active: null, det: {}, file: file };
      thumbs();
      if (el.wrap.clientWidth < 520) { zoom = Math.min(2.2, 1.25 * 595 / el.wrap.clientWidth); el.stage.style.width = (zoom * 100) + '%'; el.stage.style.maxWidth = 'none'; }
      lastW = el.wrap.clientWidth;
      return show(1).then(function () {
        // on a phone, bring the form up under the site header
        if (window.innerWidth < 600) {
          var top = host.getBoundingClientRect().top + window.scrollY - 64;
          window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
        }
        return countFields();
      });
    }).catch(function () { if (my === token) host.hidden = true; });
  }
  // how many fields the whole file has (shown once; long files are checked in the background)
  function countFields() {
    var total = 0, chain = Promise.resolve(), max = Math.min(pv.count, 40), pdf = pv.pdf;
    for (var n = 1; n <= max; n++) (function (n) {
      chain = chain.then(function () {
        if (pv && pv.fields[n]) { total += pv.fields[n].length; return; }
        return pdf.getPage(n).then(function (page) { return pv ? readFields(page, n) : []; }).then(function (l) { total += (l || []).length; });
      });
    })(n);
    return chain.then(function () {
      if (!pv) return;
      if (total) { el.fieldsNote.textContent = S.fieldsFound.replace('{k}', total); el.fieldsNote.hidden = false; el.hint.hidden = true; track('fill_fields', { count: total }); }
      else detect();
    });
  }

  // ── signature dialog
  function openPad(done) {
    var dlg = mk('div', 'fl-dlg'); dlg.setAttribute('role', 'dialog'); dlg.setAttribute('aria-modal', 'true'); dlg.setAttribute('aria-label', S.sigTitle);
    var card = mk('div', 'fl-dlg-card');
    var tabs = mk('div', 'sig-tabs'), tDraw = mk('button', null, S.draw), tType = mk('button', null, S.type);
    tDraw.type = tType.type = 'button';
    tabs.appendChild(tDraw); tabs.appendChild(tType);
    var head = mk('div', 'sig-head'); head.appendChild(mk('span', 'sig-label', S.sigTitle)); head.appendChild(tabs);
    var pad = mk('canvas', 'fl-pad'); pad.setAttribute('aria-label', S.pad);
    var clear = mk('button', 'link-btn', S.clear); clear.type = 'button';
    var drawBox = mk('div', 'fl-drawbox'); drawBox.appendChild(pad); drawBox.appendChild(clear);
    var typeBox = mk('div', 'fl-typebox'); typeBox.hidden = true;
    var name = mk('input'); name.type = 'text'; name.dir = 'auto'; name.placeholder = S.namePh; name.setAttribute('aria-label', S.nameLabel);
    typeBox.appendChild(name);
    var msg = mk('p', 'fl-err'); msg.setAttribute('role', 'alert');
    var acts = mk('div', 'fl-acts'), ok = mk('button', 'cta', S.save), no = mk('button', 'link-btn', S.cancel);
    ok.type = no.type = 'button'; acts.appendChild(ok); acts.appendChild(no);
    [head, drawBox, typeBox, msg, acts].forEach(function (x) { card.appendChild(x); });
    dlg.appendChild(card); document.body.appendChild(dlg);
    var mode = 'draw', strokes = [], cur = null, ctx = pad.getContext('2d');
    function setMode(m) { mode = m; drawBox.hidden = m !== 'draw'; typeBox.hidden = m !== 'type'; tDraw.setAttribute('aria-pressed', String(m === 'draw')); tType.setAttribute('aria-pressed', String(m === 'type')); if (m === 'type') name.focus(); else size(); }
    function size() { var r = pad.getBoundingClientRect(), d = window.devicePixelRatio || 1; pad.width = r.width * d; pad.height = r.height * d; redraw(); }
    function redraw() {
      var d = window.devicePixelRatio || 1; ctx.setTransform(d, 0, 0, d, 0, 0); ctx.clearRect(0, 0, pad.width, pad.height);
      ctx.strokeStyle = '#0b1f66'; ctx.lineWidth = 2.6; ctx.lineCap = ctx.lineJoin = 'round';
      strokes.forEach(function (s) { ctx.beginPath(); s.forEach(function (p, i) { if (i) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]); }); if (s.length === 1) ctx.lineTo(s[0][0] + 0.1, s[0][1]); ctx.stroke(); });
    }
    function pos(e) { var r = pad.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
    pad.addEventListener('pointerdown', function (e) { e.preventDefault(); pad.setPointerCapture(e.pointerId); cur = [pos(e)]; strokes.push(cur); redraw(); });
    pad.addEventListener('pointermove', function (e) { if (cur) { cur.push(pos(e)); redraw(); } });
    ['pointerup', 'pointercancel'].forEach(function (ev) { pad.addEventListener(ev, function () { cur = null; }); });
    clear.addEventListener('click', function () { strokes = []; redraw(); });
    tDraw.addEventListener('click', function () { setMode('draw'); });
    tType.addEventListener('click', function () { setMode('type'); });
    function close() { dlg.remove(); document.removeEventListener('keydown', esc); }
    function esc(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', esc);
    no.addEventListener('click', close);
    dlg.addEventListener('click', function (e) { if (e.target === dlg) close(); });
    ok.addEventListener('click', function () {
      var out = document.createElement('canvas'), c = out.getContext('2d');
      if (mode === 'draw') {
        if (!strokes.length) { msg.textContent = S.needDraw; return; }
        var a = [1e9, 1e9, -1e9, -1e9];
        strokes.forEach(function (s) { s.forEach(function (p) { a[0] = Math.min(a[0], p[0]); a[1] = Math.min(a[1], p[1]); a[2] = Math.max(a[2], p[0]); a[3] = Math.max(a[3], p[1]); }); });
        var pad2 = 8, k = 3; out.width = (a[2] - a[0] + pad2 * 2) * k; out.height = (a[3] - a[1] + pad2 * 2) * k;
        c.scale(k, k); c.translate(pad2 - a[0], pad2 - a[1]);
        c.strokeStyle = '#0b1f66'; c.lineWidth = 3.2; c.lineCap = c.lineJoin = 'round';
        strokes.forEach(function (s) { c.beginPath(); s.forEach(function (p, i) { if (i) c.lineTo(p[0], p[1]); else c.moveTo(p[0], p[1]); }); if (s.length === 1) c.lineTo(s[0][0] + 0.1, s[0][1]); c.stroke(); });
      } else {
        var t = name.value.trim(); if (!t) { msg.textContent = S.needText; name.focus(); return; }
        var f = 'italic 64px "Segoe Script", "Brush Script MT", ' + FONT;
        c.font = f; var w = c.measureText(t).width;
        out.width = Math.ceil(w + 40); out.height = 110; c.font = f; c.fillStyle = '#0b1f66'; c.textBaseline = 'middle'; c.direction = 'auto';
        c.fillText(t, 20, 55);
      }
      sigImg = { url: out.toDataURL('image/png'), w: out.width, h: out.height };
      track('fill_signature', { mode: mode });
      close(); if (done) done();
      if (pv) paint();
    });
    setMode('draw');
  }
  function sigBlob() {
    var bin = atob(sigImg.url.split(',')[1]), u = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return new Blob([u], { type: 'image/png' });
  }

  // redraw only when the width changes: on phones the keyboard opening shrinks the
  // height, and a redraw then would rebuild the focused box and close the keyboard
  var lastW = 0;
  window.addEventListener('resize', function () {
    if (!pv || !pv.dims[pv.n] || !el.wrap) return;
    var w = el.wrap.clientWidth;
    if (w === lastW || editing !== null) return;
    lastW = w; show(pv.n);
  });

  window.TOOL_HOOKS = {
    validate: function () {
      if (!pv) return '';
      var any = pv.items.some(function (it) { return it.type !== 'text' || it.text.trim(); }) || Object.keys(dirty).length || detFilled();
      return any ? '' : S.needAny;
    },
    append: function (fd) {
      if (!pv) return;
      var items = pv.items.filter(function (it) { return it.type !== 'text' || it.text.trim(); }).map(function (it) {
        var o = { type: it.type, page: it.n, x: +it.x.toFixed(5), y: +it.y.toFixed(5), w: +it.w.toFixed(5), h: +it.h.toFixed(5) };
        if (it.type === 'text') { o.text = it.text; o.size = +it.size.toFixed(2); }
        return o;
      }).concat(detItems().map(function (o) {
        ['x', 'y', 'w', 'h'].forEach(function (k) { o[k] = Math.min(Math.max(+o[k].toFixed(5), 0), 1); });
        if (o.w < 0.003) o.w = 0.003; if (o.h < 0.003) o.h = 0.003;
        if (o.size) o.size = +o.size.toFixed(2);
        return o;
      }));
      var fields = {};
      Object.keys(dirty).forEach(function (k) { fields[k] = vals[k]; });
      fd.set('items', JSON.stringify(items));
      fd.set('fields', JSON.stringify(fields));
      if (items.some(function (it) { return it.type === 'sig'; }) && sigImg) fd.append('signature_image', sigBlob(), 'signature.png');
      track('fill_submit', { items: items.length, fields: Object.keys(fields).length });
    },
    files: function (list) {
      var f = list[0] || null;
      if (f === lastFile) return;
      lastFile = f; open(f);
    }
  };
})();
