/* Signature pad for the Sign PDF page.
   Draw mode: strokes are kept as point lists (CSS px), redrawn on resize, and exported
   as a tightly-cropped transparent PNG at 3x for a crisp result in the PDF.
   Type mode: the name input is enabled and sent as signature_text. */
(function () {
  var box = document.getElementById('sig');
  if (!box) return;
  var canvas = document.getElementById('sig-canvas');
  var ctx = canvas.getContext('2d');
  var input = box.querySelector('.sig-type input');
  var PEN = '#0b1f66', WIDTH = 2.6;
  var strokes = [], current = null;

  function setMode(mode) {
    box.dataset.mode = mode;
    box.querySelector('.sig-draw').hidden = mode !== 'draw';
    box.querySelector('.sig-type').hidden = mode !== 'type';
    input.disabled = mode !== 'type';
    box.querySelectorAll('.sig-tabs button').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
    });
    if (mode === 'type') input.focus(); else resize();
  }
  box.querySelectorAll('.sig-tabs button').forEach(function (b) {
    b.addEventListener('click', function () { setMode(b.dataset.mode); });
  });

  function paint(c, list, scale, dx, dy, weight) {
    c.lineCap = 'round'; c.lineJoin = 'round'; c.strokeStyle = PEN; c.fillStyle = PEN;
    c.lineWidth = WIDTH * scale * (weight || 1);
    list.forEach(function (pts) {
      var P = function (p) { return [(p[0] - dx) * scale, (p[1] - dy) * scale]; };
      if (pts.length === 1) {
        var q = P(pts[0]); c.beginPath(); c.arc(q[0], q[1], c.lineWidth / 2, 0, Math.PI * 2); c.fill(); return;
      }
      c.beginPath();
      var a = P(pts[0]); c.moveTo(a[0], a[1]);
      for (var i = 1; i < pts.length - 1; i++) {   // smooth: curve through midpoints
        var p = P(pts[i]), n = P(pts[i + 1]);
        c.quadraticCurveTo(p[0], p[1], (p[0] + n[0]) / 2, (p[1] + n[1]) / 2);
      }
      var z = P(pts[pts.length - 1]); c.lineTo(z[0], z[1]);
      c.stroke();
    });
  }
  function redraw() {
    var dpr = window.devicePixelRatio || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    paint(ctx, strokes, dpr, 0, 0);
    box.classList.toggle('has-ink', strokes.length > 0);
  }
  function resize() {
    var r = canvas.getBoundingClientRect(); if (!r.width) return;
    var dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(r.width * dpr); canvas.height = Math.round(r.height * dpr);
    redraw();
  }
  window.addEventListener('resize', resize);

  function pos(e) { var r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  canvas.addEventListener('pointerdown', function (e) {
    e.preventDefault(); canvas.setPointerCapture(e.pointerId);
    current = [pos(e)]; strokes.push(current); redraw();
    var st = document.getElementById('tool-status');
    if (st && st.classList.contains('error')) { st.textContent = ''; st.className = 'tool-status'; }
  });
  canvas.addEventListener('pointermove', function (e) {
    if (!current) return;
    var p = pos(e), last = current[current.length - 1];
    if (Math.abs(p[0] - last[0]) + Math.abs(p[1] - last[1]) < 1.5) return;
    current.push(p); redraw();
  });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (ev) {
    canvas.addEventListener(ev, function () { current = null; });
  });
  document.getElementById('sig-clear').addEventListener('click', function () { strokes = []; redraw(); });

  function cropped() {
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    strokes.forEach(function (pts) { pts.forEach(function (p) {
      minX = Math.min(minX, p[0]); minY = Math.min(minY, p[1]);
      maxX = Math.max(maxX, p[0]); maxY = Math.max(maxY, p[1]);
    }); });
    var pad = WIDTH * 4, scale = 3;
    minX -= pad; minY -= pad; maxX += pad; maxY += pad;
    var out = document.createElement('canvas');
    out.width = Math.ceil((maxX - minX) * scale); out.height = Math.ceil((maxY - minY) * scale);
    paint(out.getContext('2d'), strokes, scale, minX, minY, 1.8);
    return out;
  }
  function toBlob() {
    var bin = atob(cropped().toDataURL('image/png').split(',')[1]);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: 'image/png' });
  }

  /* ── Where to sign: the PDF page is shown here (PDF.js, in the browser; the file is
     not uploaded for this). Each signature is a box the user drags, resizes from the
     corner handle or removes; tapping an empty spot moves the selected box of that page
     there, or adds one if the page has none, and "add" puts another one on the page.
     Boxes are sent as `placements` (page, x, y, w, h as page fractions). Geometry
     mirrors the server (app/routers/edit.py _draw_signature): default box 25% of the
     page wide and 50pt (drawn) / 40pt (typed) tall, typed name and date scale with the
     box, 10pt from the edges (20pt for the date at the bottom). The page / position
     selects stay as the fallback when the preview can't load, and mirror the first box. */
  var place = document.getElementById('sig-place');
  var pageSel = document.getElementById('opt-page');
  var posSel = document.getElementById('opt-position');
  var dateSel = document.getElementById('opt-add_date');
  var pv = null;   // {pdf, count, n, dims: {page: [w, h] in points}, items: [{id, n, x, y, s}], active}
  var lib = null, renderTask = null, token = 0, moved = false, seq = 0;
  var stage, pcan, info, prevB, nextB, addB, summary, num, ofTxt, strip, observer;
  var MIN_S = 0.4, MAX_S = 2.6;

  function rows(show) {
    [pageSel, posSel].forEach(function (el) { if (el && el.parentNode) el.parentNode.hidden = !show; });
  }
  function custom(sel, value) {
    if (!sel) return;
    var o = sel.querySelector('option[data-custom]');
    if (!o) { o = document.createElement('option'); o.setAttribute('data-custom', ''); sel.appendChild(o); }
    o.value = value; o.textContent = value; sel.value = value;
  }
  function resetSelects() {
    [pageSel, posSel].forEach(function (sel) {
      if (!sel) return;
      var o = sel.querySelector('option[data-custom]'); if (o) o.remove();
      for (var i = 0; i < sel.options.length; i++) if (sel.options[i].defaultSelected) sel.selectedIndex = i;
    });
  }
  function baseH() { return box.dataset.mode === 'draw' ? 50 : 40; }
  function dims(it) { return pv.dims[it.n] || [612, 792]; }
  function wF(it) { return 0.25 * it.s; }
  function hF(it) { return baseH() * it.s / dims(it)[1]; }
  function clamp(it) {
    var d = dims(it);
    it.s = Math.min(Math.max(it.s, MIN_S), MAX_S, (1 - 20 / d[0]) / 0.25, (1 - 30 / d[1]) * d[1] / (baseH() + 20));
    it.x = Math.min(Math.max(it.x, 10 / d[0]), 1 - wF(it) - 10 / d[0]);
    it.y = Math.min(Math.max(it.y, 10 / d[1]), 1 - hF(it) - 20 * it.s / d[1]);
  }
  function onPage() { return pv.items.filter(function (it) { return it.n === pv.n; }); }
  function byId(id) { for (var i = 0; i < pv.items.length; i++) if (pv.items[i].id === id) return pv.items[i]; return null; }

  function ink() {
    if (box.dataset.mode === 'draw' && strokes.length) return { img: cropped().toDataURL('image/png') };
    if (box.dataset.mode === 'type' && input.value.trim()) return { text: input.value.trim() };
    return {};
  }
  // draw every box of the current page (cheap: a handful of elements)
  function paintBoxes() {
    if (!stage) return;
    stage.querySelectorAll('.sp-item').forEach(function (el) { el.remove(); });
    if (!pv || !pv.dims[pv.n]) return;
    var k = ink(), W = stage.clientWidth, d = pv.dims[pv.n], px = W / d[0];
    var showDate = dateSel && dateSel.value === 'true';
    var dd = new Date();
    var today = ('0' + dd.getDate()).slice(-2) + '/' + ('0' + (dd.getMonth() + 1)).slice(-2) + '/' + dd.getFullYear();
    onPage().forEach(function (it) {
      clamp(it);
      var el = document.createElement('div');
      el.className = 'sp-item' + (it.id === pv.active ? ' active' : '');
      el.dataset.id = it.id;
      el.style.left = (it.x * 100) + '%'; el.style.top = (it.y * 100) + '%';
      el.style.width = (wF(it) * 100) + '%'; el.style.height = (hF(it) * 100) + '%';
      var b = document.createElement('div');
      b.className = 'sp-box' + (k.img ? ' ink' : '') + (k.text ? ' typed' : '');
      b.tabIndex = 0; b.setAttribute('role', 'button'); b.setAttribute('aria-label', place.dataset.label);
      if (k.img) b.style.backgroundImage = 'url(' + k.img + ')';
      else { b.textContent = k.text || place.dataset.here; if (k.text) b.style.fontSize = (18 * it.s * px) + 'px'; }
      el.appendChild(b);
      if (showDate) {
        var dt = document.createElement('span'); dt.className = 'sp-date'; dt.textContent = today;
        dt.style.fontSize = (8 * it.s * px) + 'px'; dt.style.left = (6 * it.s * px) + 'px'; dt.style.top = 'calc(100% + ' + (4 * it.s * px) + 'px)';
        el.appendChild(dt);
      }
      var h = document.createElement('span'); h.className = 'sp-handle'; h.title = place.dataset.resize; el.appendChild(h);
      if (pv.items.length > 1) {
        var x = document.createElement('button'); x.type = 'button'; x.className = 'sp-del'; x.textContent = '×';
        x.setAttribute('aria-label', place.dataset.remove); el.appendChild(x);
      }
      stage.appendChild(el);
    });
    var pages = [];
    pv.items.forEach(function (it) { if (pages.indexOf(it.n) < 0) pages.push(it.n); });
    pages.sort(function (a, b) { return a - b; });
    summary.textContent = (pv.items.length === 1 ? place.dataset.countOne : place.dataset.countMany)
      .replace('{k}', pv.items.length).replace('{pages}', pages.join(', '));
    markThumbs(false);
    var first = pv.items[0];
    custom(pageSel, String(first.n));
    custom(posSel, first.x.toFixed(4) + '|' + first.y.toFixed(4));
  }
  function content() { if (pv) paintBoxes(); }

  function add(n, cx, cy) {
    var it = { id: ++seq, n: n, x: 0, y: 0, s: 1 };
    pv.items.push(it); pv.active = it.id;
    it.x = cx - wF(it) / 2; it.y = cy - hF(it) / 2;
    return it;
  }
  function placed() {
    if (moved) return; moved = true;
    if (window.gtag) gtag('event', 'sign_placed', { tool: 'sign-pdf' });
  }

  function build() {
    place.innerHTML = '';
    var head = document.createElement('div'); head.className = 'sp-head';
    var lbl = document.createElement('span'); lbl.className = 'sig-label'; lbl.textContent = place.dataset.label;
    var nav = document.createElement('div'); nav.className = 'sp-nav';
    var rtl = document.documentElement.dir === 'rtl';   // "next" points the way the text reads
    prevB = document.createElement('button'); prevB.type = 'button'; prevB.textContent = rtl ? '›' : '‹'; prevB.setAttribute('aria-label', place.dataset.prev);
    nextB = document.createElement('button'); nextB.type = 'button'; nextB.textContent = rtl ? '‹' : '›'; nextB.setAttribute('aria-label', place.dataset.next);
    // "Page [ 3 ] of 24": the number is an input, so a long document can be jumped
    info = document.createElement('span'); info.className = 'sp-info';
    var tpl = place.dataset.page.split('{n}');
    var before = document.createElement('span'); before.textContent = tpl[0];
    num = document.createElement('input'); num.type = 'number'; num.min = '1'; num.className = 'sp-num';
    num.inputMode = 'numeric'; num.setAttribute('aria-label', place.dataset.label + ': ' + tpl[0].trim());
    ofTxt = document.createElement('span'); ofTxt.dataset.tpl = tpl[1] || '';
    info.appendChild(before); info.appendChild(num); info.appendChild(ofTxt);
    nav.appendChild(prevB); nav.appendChild(info); nav.appendChild(nextB);
    function jump() {
      if (!pv) return;
      var n = parseInt(num.value, 10);
      if (n >= 1 && n <= pv.count && n !== pv.n) show(n); else num.value = pv.n;
    }
    num.addEventListener('change', jump);
    num.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); jump(); } });
    head.appendChild(lbl); head.appendChild(nav);
    var hint = document.createElement('p'); hint.className = 'hint'; hint.textContent = place.dataset.hint;
    stage = document.createElement('div'); stage.className = 'sp-stage';
    pcan = document.createElement('canvas'); stage.appendChild(pcan);
    var foot = document.createElement('div'); foot.className = 'sp-foot';
    addB = document.createElement('button'); addB.type = 'button'; addB.className = 'link-btn sp-add'; addB.textContent = place.dataset.add;
    summary = document.createElement('span'); summary.className = 'sp-summary'; summary.setAttribute('aria-live', 'polite');
    foot.appendChild(addB); foot.appendChild(summary);
    strip = document.createElement('div'); strip.className = 'sp-thumbs';
    place.appendChild(head); place.appendChild(hint); place.appendChild(stage); place.appendChild(foot); place.appendChild(strip);
    strip.addEventListener('click', function (e) {
      var t = e.target.closest && e.target.closest('.sp-thumb');
      if (t && pv) show(+t.dataset.n);
    });

    prevB.addEventListener('click', function () { if (pv && pv.n > 1) show(pv.n - 1); });
    nextB.addEventListener('click', function () { if (pv && pv.n < pv.count) show(pv.n + 1); });
    addB.addEventListener('click', function () {
      if (!pv || !pv.dims[pv.n]) return;
      var here = onPage(), last = here[here.length - 1];
      // next to the last box on this page, or in the middle of the page
      add(pv.n, last ? last.x + wF(last) / 2 + 0.05 : 0.5, last ? last.y + hF(last) / 2 + 0.08 : 0.5);
      paintBoxes(); placed();
    });

    function at(e) { var r = stage.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; }
    stage.addEventListener('click', function (e) {
      if (!pv || !pv.dims[pv.n] || e.target !== pcan) return;
      var p = at(e), here = onPage();
      var it = byId(pv.active);
      if (!it || it.n !== pv.n) it = here[here.length - 1];
      if (it) { it.x = p[0] - wF(it) / 2; it.y = p[1] - hF(it) / 2; pv.active = it.id; }
      else add(pv.n, p[0], p[1]);
      paintBoxes(); placed();
    });
    var op = null;   // {it, mode: 'move'|'size', dx, dy, el}
    stage.addEventListener('pointerdown', function (e) {
      var el = e.target.closest && e.target.closest('.sp-item');
      if (!el || e.target.classList.contains('sp-del')) return;
      var it = byId(+el.dataset.id); if (!it) return;
      e.preventDefault(); stage.setPointerCapture(e.pointerId);
      pv.active = it.id;
      stage.querySelectorAll('.sp-item').forEach(function (x) { x.classList.toggle('active', x === el); });
      var p = at(e);
      op = { it: it, mode: e.target.classList.contains('sp-handle') ? 'size' : 'move', dx: p[0] - it.x, dy: p[1] - it.y, el: el };
    });
    stage.addEventListener('pointermove', function (e) {
      if (!op) return;
      var p = at(e), it = op.it;
      if (op.mode === 'move') { it.x = p[0] - op.dx; it.y = p[1] - op.dy; }
      else it.s = (p[0] - it.x) / 0.25;
      clamp(it);
      if (op.mode === 'move') { op.el.style.left = (it.x * 100) + '%'; op.el.style.top = (it.y * 100) + '%'; }
      else paintBoxes();
      if (op.mode === 'size') op.el = stage.querySelector('.sp-item[data-id="' + it.id + '"]');
    });
    ['pointerup', 'pointercancel'].forEach(function (ev) {
      stage.addEventListener(ev, function () { if (op) { op = null; paintBoxes(); placed(); } });
    });
    stage.addEventListener('click', function (e) {
      if (!e.target.classList.contains('sp-del')) return;
      var el = e.target.closest('.sp-item'); if (!el || pv.items.length < 2) return;
      pv.items = pv.items.filter(function (it) { return it.id !== +el.dataset.id; });
      pv.active = null; paintBoxes();
    });
    stage.addEventListener('keydown', function (e) {
      var el = e.target.closest && e.target.closest('.sp-item'); if (!el) return;
      var it = byId(+el.dataset.id); if (!it) return;
      var k = { ArrowLeft: [-0.01, 0], ArrowRight: [0.01, 0], ArrowUp: [0, -0.01], ArrowDown: [0, 0.01] }[e.key];
      if (k) { it.x += k[0]; it.y += k[1]; }
      else if (e.key === '+' || e.key === '=') it.s *= 1.1;
      else if (e.key === '-') it.s /= 1.1;
      else if ((e.key === 'Delete' || e.key === 'Backspace') && pv.items.length > 1) pv.items = pv.items.filter(function (x) { return x !== it; });
      else return;
      e.preventDefault(); pv.active = it.id; paintBoxes(); placed();
      var again = stage.querySelector('.sp-item[data-id="' + it.id + '"] .sp-box'); if (again) again.focus();
    });
  }

  /* Page strip under the preview: one small button per page, rendered only when it
     scrolls into view (a 100-page file doesn't render 100 pages up front). A badge
     shows how many signatures a page has. */
  function thumbs() {
    if (pv.count < 2) return;
    strip.hidden = false;
    var my = token, frag = document.createDocumentFragment();
    for (var n = 1; n <= pv.count; n++) {
      var b = document.createElement('button'); b.type = 'button'; b.className = 'sp-thumb'; b.dataset.n = n;
      b.setAttribute('aria-label', place.dataset.page.replace('{n}', n).replace('{m}', pv.count));
      var c = document.createElement('canvas'); c.width = 1; c.height = 1;
      var t = document.createElement('span'); t.className = 'sp-tn'; t.textContent = n;
      var g = document.createElement('span'); g.className = 'sp-badge'; g.hidden = true;
      b.appendChild(c); b.appendChild(t); b.appendChild(g); frag.appendChild(b);
    }
    strip.appendChild(frag);
    function draw(b) {
      var n = +b.dataset.n, c = b.querySelector('canvas');
      pv.pdf.getPage(n).then(function (page) {
        if (my !== token && !pv) return;
        var base = page.getViewport({ scale: 1 }), dpr = Math.min(window.devicePixelRatio || 1, 2);
        var vp = page.getViewport({ scale: 56 / base.width * dpr });
        c.width = Math.round(vp.width); c.height = Math.round(vp.height);
        return page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      }).catch(function () {});
    }
    if ('IntersectionObserver' in window) {
      observer = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (en.isIntersecting && !en.target.dataset.drawn) { en.target.dataset.drawn = '1'; draw(en.target); observer.unobserve(en.target); }
        });
      }, { root: strip, rootMargin: '0px 200px' });
      strip.querySelectorAll('.sp-thumb').forEach(function (b) { observer.observe(b); });
    }
  }
  function markThumbs(scroll) {
    if (!strip || strip.hidden || !pv) return;
    var per = {};
    pv.items.forEach(function (it) { per[it.n] = (per[it.n] || 0) + 1; });
    strip.querySelectorAll('.sp-thumb').forEach(function (b) {
      var n = +b.dataset.n, g = b.querySelector('.sp-badge');
      b.classList.toggle('current', n === pv.n);
      if (n === pv.n) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
      g.hidden = !per[n]; g.textContent = per[n] || '';
      if (scroll && n === pv.n) {
        // keep the current page in view without scrolling the whole window
        // (a long jump goes straight there: scrolling smoothly past every page would
        // also render every page on the way)
        var left = b.offsetLeft - (strip.clientWidth - b.offsetWidth) / 2;
        strip.scrollTo({ left: left, behavior: Math.abs(left - strip.scrollLeft) > 3 * strip.clientWidth ? 'auto' : 'smooth' });
      }
    });
  }

  function show(n) {
    var my = ++token;
    pv.n = n;
    num.value = n; num.max = pv.count;
    ofTxt.textContent = ofTxt.dataset.tpl.replace('{m}', pv.count);
    prevB.disabled = n <= 1; nextB.disabled = n >= pv.count;
    markThumbs(true);
    return pv.pdf.getPage(n).then(function (page) {
      if (my !== token) return;
      var base = page.getViewport({ scale: 1 });
      pv.dims[n] = [base.width, base.height];
      var cssW = stage.clientWidth || 320, dpr = Math.min(window.devicePixelRatio || 1, 2);
      var vp = page.getViewport({ scale: cssW / base.width * dpr });
      pcan.width = Math.round(vp.width); pcan.height = Math.round(vp.height);
      stage.style.aspectRatio = base.width + ' / ' + base.height;
      if (renderTask) { try { renderTask.cancel(); } catch (e) {} }
      renderTask = page.render({ canvasContext: pcan.getContext('2d'), viewport: vp });
      paintBoxes();
      return renderTask.promise.catch(function () {});
    });
  }

  function loadLib() {
    if (!lib) {
      // import() through Function so an old browser that can't parse it only loses
      // the preview (the selects still work), not the whole signature pad
      var imp = new Function('u', 'return import(u)');
      lib = imp('/assets/vendor/pdfjs/pdf.min.mjs').then(function (m) {
        m.GlobalWorkerOptions.workerSrc = '/assets/vendor/pdfjs/pdf.worker.min.mjs';
        return m;
      });
    }
    return lib;
  }

  function open(file) {
    var my = ++token;
    pv = null; moved = false;
    if (!file || !/\.pdf$/i.test(file.name)) { place.hidden = true; rows(true); resetSelects(); return; }
    place.hidden = false;
    if (!stage) build();
    stage.querySelectorAll('.sp-item').forEach(function (el) { el.remove(); });
    summary.textContent = '';
    num.value = ''; ofTxt.textContent = place.dataset.loading;
    strip.innerHTML = ''; strip.hidden = true;
    if (observer) { observer.disconnect(); observer = null; }
    Promise.all([loadLib(), file.arrayBuffer()]).then(function (r) {
      return r[0].getDocument({ data: new Uint8Array(r[1]), isEvalSupported: false,
        standardFontDataUrl: '/assets/vendor/pdfjs/standard_fonts/' }).promise;
    }).then(function (pdf) {
      if (my !== token) return;
      var start = pageSel ? parseInt(pageSel.value, 10) : -1;
      start = start === -1 || !(start >= 1) ? pdf.numPages : Math.min(start, pdf.numPages);
      var xy = (posSel ? posSel.value : '0.7|0.85').split('|').map(parseFloat);
      pv = { pdf: pdf, count: pdf.numPages, n: start, dims: {}, items: [{ id: ++seq, n: start, x: xy[0], y: xy[1], s: 1 }], active: null };
      pv.active = pv.items[0].id;
      rows(false);
      thumbs();
      return show(start);
    }).catch(function () {
      if (my !== token) return;
      pv = null; place.hidden = true; rows(true); resetSelects();
    });
  }

  if (place) {
    var lastFile = null;
    // the pad, the typed name and the date option all change what the boxes show
    canvas.addEventListener('pointerup', content);
    document.getElementById('sig-clear').addEventListener('click', content);
    box.querySelectorAll('.sig-tabs button').forEach(function (b) { b.addEventListener('click', content); });
    input.addEventListener('input', content);
    if (dateSel) dateSel.addEventListener('change', content);
    window.addEventListener('resize', function () { if (pv && pv.dims[pv.n]) show(pv.n); });
  }

  window.TOOL_HOOKS = {
    validate: function () {
      if (box.dataset.mode === 'draw' && !strokes.length) return box.dataset.needDraw;
      if (box.dataset.mode === 'type' && !input.value.trim()) { input.focus(); return box.dataset.needText; }
      return '';
    },
    append: function (fd) {
      if (box.dataset.mode === 'draw') fd.append('signature_image', toBlob(), 'signature.png');
      if (pv && pv.items.length) {
        fd.append('placements', JSON.stringify(pv.items.map(function (it) {
          clamp(it);
          return { page: it.n, x: +it.x.toFixed(4), y: +it.y.toFixed(4), w: +wF(it).toFixed(4), h: +hF(it).toFixed(4) };
        })));
        if (window.gtag) gtag('event', 'sign_boxes', { tool: 'sign-pdf', count: pv.items.length });
      }
    },
    files: function (list) {
      if (!place) return;
      var f = list[0] || null;
      if (f === lastFile) return;
      lastFile = f;
      open(f);
    }
  };
  resize();
})();
