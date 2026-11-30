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
     not uploaded for this) and the user taps or drags the signature box to the spot.
     The result goes into the page / position selects, which stay as the fallback when
     the preview can't load (old browser, password-protected file). Geometry mirrors
     the server (app/routers/edit.py sign_pdf): box 25% of the page wide, 50pt tall for
     a drawn signature or 40pt for a typed name, the date 12pt below, kept 10pt inside
     the page edges (20pt at the bottom). */
  var place = document.getElementById('sig-place');
  var pageSel = document.getElementById('opt-page');
  var posSel = document.getElementById('opt-position');
  var dateSel = document.getElementById('opt-add_date');
  var pv = null;   // {pdf, file, n, count, w, h (points), x, y (fractions, top-left)}
  var lib = null, renderTask = null, token = 0, moved = false;
  var stage, pcan, sbox, sdate, info, prevB, nextB;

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
  function boxH() { return (box.dataset.mode === 'draw' ? 50 : 40) / pv.h; }
  function clamp() {
    var bw = 0.25, bh = boxH();
    pv.x = Math.min(Math.max(pv.x, 10 / pv.w), 1 - bw - 10 / pv.w);
    pv.y = Math.min(Math.max(pv.y, 10 / pv.h), 1 - bh - 20 / pv.h);
  }
  function sync() {
    if (!pv || !pv.w) return;
    clamp();
    sbox.style.left = (pv.x * 100) + '%'; sbox.style.top = (pv.y * 100) + '%';
    sbox.style.width = '25%'; sbox.style.height = (boxH() * 100) + '%';
    sdate.hidden = !dateSel || dateSel.value !== 'true';
    sdate.style.left = ((pv.x + 6 / pv.w) * 100) + '%';
    sdate.style.top = ((pv.y + boxH() + 4 / pv.h) * 100) + '%';
    sdate.style.fontSize = (stage.clientWidth * 8 / pv.w) + 'px';
    custom(pageSel, String(pv.n));
    custom(posSel, pv.x.toFixed(4) + '|' + pv.y.toFixed(4));
  }
  function content() {
    if (!sbox) return;
    var drawn = box.dataset.mode === 'draw' && strokes.length;
    var typed = box.dataset.mode === 'type' && input.value.trim();
    sbox.classList.toggle('ink', !!drawn);
    sbox.classList.toggle('typed', !!typed);
    sbox.style.backgroundImage = drawn ? 'url(' + cropped().toDataURL('image/png') + ')' : '';
    sbox.textContent = drawn ? '' : (typed ? input.value.trim() : place.dataset.here);
    sbox.style.fontSize = typed && pv && pv.w ? (stage.clientWidth * 18 / pv.w) + 'px' : '';
    if (pv) sync();
  }

  function build() {
    place.innerHTML = '';
    var head = document.createElement('div'); head.className = 'sp-head';
    var lbl = document.createElement('span'); lbl.className = 'sig-label'; lbl.textContent = place.dataset.label;
    var nav = document.createElement('div'); nav.className = 'sp-nav';
    var rtl = document.documentElement.dir === 'rtl';   // "next" points the way the text reads
    prevB = document.createElement('button'); prevB.type = 'button'; prevB.textContent = rtl ? '›' : '‹'; prevB.setAttribute('aria-label', place.dataset.prev);
    nextB = document.createElement('button'); nextB.type = 'button'; nextB.textContent = rtl ? '‹' : '›'; nextB.setAttribute('aria-label', place.dataset.next);
    info = document.createElement('span'); info.className = 'sp-info'; info.setAttribute('aria-live', 'polite');
    // the first button in reading order goes back
    nav.appendChild(prevB); nav.appendChild(info); nav.appendChild(nextB);
    head.appendChild(lbl); head.appendChild(nav);
    var hint = document.createElement('p'); hint.className = 'hint'; hint.textContent = place.dataset.hint;
    stage = document.createElement('div'); stage.className = 'sp-stage';
    pcan = document.createElement('canvas');
    sbox = document.createElement('div'); sbox.className = 'sp-box'; sbox.tabIndex = 0;
    sbox.setAttribute('role', 'slider'); sbox.setAttribute('aria-label', place.dataset.label);
    sdate = document.createElement('span'); sdate.className = 'sp-date';
    var d = new Date(); sdate.textContent = ('0' + d.getDate()).slice(-2) + '/' + ('0' + (d.getMonth() + 1)).slice(-2) + '/' + d.getFullYear();
    stage.appendChild(pcan); stage.appendChild(sbox); stage.appendChild(sdate);
    place.appendChild(head); place.appendChild(hint); place.appendChild(stage);

    prevB.addEventListener('click', function () { if (pv && pv.n > 1) show(pv.n - 1); });
    nextB.addEventListener('click', function () { if (pv && pv.n < pv.count) show(pv.n + 1); });

    function at(e) { var r = stage.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; }
    function centre(p) { pv.x = p[0] - 0.125; pv.y = p[1] - boxH() / 2; sync(); placed(); }
    stage.addEventListener('click', function (e) { if (e.target === sbox || !pv || !pv.w) return; centre(at(e)); });
    var grab = null;
    sbox.addEventListener('pointerdown', function (e) {
      e.preventDefault(); sbox.setPointerCapture(e.pointerId);
      var p = at(e); grab = [p[0] - pv.x, p[1] - pv.y];
    });
    sbox.addEventListener('pointermove', function (e) {
      if (!grab) return; var p = at(e); pv.x = p[0] - grab[0]; pv.y = p[1] - grab[1]; sync();
    });
    ['pointerup', 'pointercancel'].forEach(function (ev) {
      sbox.addEventListener(ev, function () { if (grab) placed(); grab = null; });
    });
    sbox.addEventListener('keydown', function (e) {
      var k = { ArrowLeft: [-0.01, 0], ArrowRight: [0.01, 0], ArrowUp: [0, -0.01], ArrowDown: [0, 0.01] }[e.key];
      if (!k || !pv) return; e.preventDefault(); pv.x += k[0]; pv.y += k[1]; sync(); placed();
    });
  }
  function placed() {
    if (moved) return; moved = true;
    if (window.gtag) gtag('event', 'sign_placed', { tool: 'sign-pdf' });
  }

  function show(n) {
    var my = ++token;
    pv.n = n;
    info.textContent = place.dataset.page.replace('{n}', n).replace('{m}', pv.count);
    prevB.disabled = n <= 1; nextB.disabled = n >= pv.count;
    return pv.pdf.getPage(n).then(function (page) {
      if (my !== token) return;
      var base = page.getViewport({ scale: 1 });
      pv.w = base.width; pv.h = base.height;
      var cssW = stage.clientWidth || 320, dpr = Math.min(window.devicePixelRatio || 1, 2);
      var vp = page.getViewport({ scale: cssW / base.width * dpr });
      pcan.width = Math.round(vp.width); pcan.height = Math.round(vp.height);
      stage.style.aspectRatio = base.width + ' / ' + base.height;
      if (renderTask) { try { renderTask.cancel(); } catch (e) {} }
      renderTask = page.render({ canvasContext: pcan.getContext('2d'), viewport: vp });
      content();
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
    info.textContent = place.dataset.loading;
    Promise.all([loadLib(), file.arrayBuffer()]).then(function (r) {
      return r[0].getDocument({ data: new Uint8Array(r[1]), isEvalSupported: false,
        standardFontDataUrl: '/assets/vendor/pdfjs/standard_fonts/' }).promise;
    }).then(function (pdf) {
      if (my !== token) return;
      var start = pageSel ? parseInt(pageSel.value, 10) : -1;
      var xy = (posSel ? posSel.value : '0.7|0.85').split('|').map(parseFloat);
      pv = { pdf: pdf, file: file, n: 1, count: pdf.numPages, w: 0, h: 0, x: xy[0], y: xy[1] };
      rows(false);
      return show(start === -1 || !(start >= 1) ? pdf.numPages : Math.min(start, pdf.numPages));
    }).catch(function () {
      if (my !== token) return;
      pv = null; place.hidden = true; rows(true); resetSelects();
    });
  }

  if (place) {
    var lastFile = null;
    // the pad, the typed name and the date option all change what the box shows
    canvas.addEventListener('pointerup', content);
    document.getElementById('sig-clear').addEventListener('click', content);
    box.querySelectorAll('.sig-tabs button').forEach(function (b) { b.addEventListener('click', content); });
    input.addEventListener('input', content);
    if (dateSel) dateSel.addEventListener('change', function () { if (pv) sync(); });
    window.addEventListener('resize', function () { if (pv && pv.w) show(pv.n); });
  }

  window.TOOL_HOOKS = {
    validate: function () {
      if (box.dataset.mode === 'draw' && !strokes.length) return box.dataset.needDraw;
      if (box.dataset.mode === 'type' && !input.value.trim()) { input.focus(); return box.dataset.needText; }
      return '';
    },
    append: function (fd) {
      if (box.dataset.mode === 'draw') fd.append('signature_image', toBlob(), 'signature.png');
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
