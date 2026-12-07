/* Page grid: once a PDF is chosen, every page is shown as a thumbnail and the user taps
   the pages the tool should work on. The selection is written into the tool's own field
   (ranges "1-3,5" for split, a list "1,2,3,5" elsewhere), and typing into that field
   updates the grid, so the field stays the source of truth and the fallback when the
   preview can't load. Thumbnails render only as they scroll into view.
   Host: <div id="page-grid" data-cfg='{"target","format","rotate","split"}' data-…strings> */
(function () {
  var host = document.getElementById('page-grid');
  if (!host || !window.PDFThumbs) return;
  var cfg = JSON.parse(host.dataset.cfg || '{}');
  var s = host.dataset;
  var target = document.querySelector('#tool-options [name="' + cfg.target + '"]');
  if (!target) return;

  var sel = new Set(), count = 0, pdf = null, file = null, token = 0, last = null, observer = null;
  var grid, summary, writing = false;

  function compress(list) {
    var out = [], i = 0;
    while (i < list.length) {
      var a = list[i], b = a;
      while (i + 1 < list.length && list[i + 1] === b + 1) { b = list[++i]; }
      out.push(a === b ? String(a) : a + '-' + b); i++;
    }
    return out.join(',');
  }
  function expand(str) {
    var set = new Set();
    String(str || '').split(',').forEach(function (part) {
      var m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(part);
      if (!m) return;
      var a = +m[1], b = m[2] ? +m[2] : a;
      if (b < a) { var x = a; a = b; b = x; }
      for (var n = a; n <= Math.min(b, count || b); n++) if (n >= 1) set.add(n);
    });
    return set;
  }
  function sorted() { return Array.from(sel).sort(function (a, b) { return a - b; }); }

  function write() {
    var list = sorted();
    writing = true;
    target.value = cfg.format === 'ranges' ? compress(list) : list.join(',');
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
    writing = false;
    paint();
  }
  function paint() {
    if (!grid) return;
    var angle = 0, rot = document.getElementById('opt-angle');
    if (cfg.rotate && rot) angle = +rot.value || 0;
    grid.querySelectorAll('.pg').forEach(function (b) {
      var n = +b.dataset.n, on = sel.has(n);
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (cfg.rotate) {
        // preview the rotation on the pages it will apply to (none selected = all)
        var turn = (on || !sel.size) ? angle : 0;
        b.querySelector('canvas').style.transform = turn ? 'rotate(' + turn + 'deg) scale(' + (turn % 180 ? 0.72 : 1) + ')' : '';
      }
    });
    var list = sorted();
    summary.textContent = list.length
      ? (list.length === 1 ? s.summary1 : s.summary).replace('{k}', list.length).replace('{list}', compress(list).replace(/,/g, ', '))
      : s.none;
  }

  function build() {
    host.innerHTML = '';
    var head = document.createElement('div'); head.className = 'pgg-head';
    var lbl = document.createElement('span'); lbl.className = 'sig-label'; lbl.textContent = s.label;
    var acts = document.createElement('div'); acts.className = 'pgg-acts';
    var all = document.createElement('button'); all.type = 'button'; all.className = 'link-btn'; all.textContent = s.all;
    var clr = document.createElement('button'); clr.type = 'button'; clr.className = 'link-btn'; clr.textContent = s.clear;
    acts.appendChild(all); acts.appendChild(clr);
    head.appendChild(lbl); head.appendChild(acts);
    var hint = document.createElement('p'); hint.className = 'hint'; hint.textContent = s.hint;
    grid = document.createElement('div'); grid.className = 'pgg'; grid.setAttribute('role', 'group'); grid.setAttribute('aria-label', s.label);
    summary = document.createElement('p'); summary.className = 'pgg-sum'; summary.setAttribute('aria-live', 'polite');
    host.appendChild(head); host.appendChild(hint); host.appendChild(grid); host.appendChild(summary);

    all.addEventListener('click', function () { for (var n = 1; n <= count; n++) sel.add(n); write(); });
    clr.addEventListener('click', function () { sel.clear(); last = null; write(); });
    grid.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('.pg'); if (!b) return;
      var n = +b.dataset.n;
      if (e.shiftKey && last) {
        // shift-click: the whole run from the last page clicked
        var on = !sel.has(n), a = Math.min(last, n), z = Math.max(last, n);
        for (var k = a; k <= z; k++) { if (on) sel.add(k); else sel.delete(k); }
      } else if (sel.has(n)) sel.delete(n); else sel.add(n);
      last = n; write();
      if (window.gtag) gtag('event', 'pages_picked', { tool: (window.TOOL || {}).slug });
    });
  }

  function thumbs() {
    grid.innerHTML = '';
    var frag = document.createDocumentFragment();
    for (var n = 1; n <= count; n++) {
      var b = document.createElement('button'); b.type = 'button'; b.className = 'pg'; b.dataset.n = n;
      b.setAttribute('aria-label', s.page.replace('{n}', n));
      var wrap = document.createElement('span'); wrap.className = 'pg-img';
      var c = document.createElement('canvas'); c.width = 1; c.height = 1; wrap.appendChild(c);
      var num = document.createElement('span'); num.className = 'pg-n'; num.textContent = n;
      var tick = document.createElement('span'); tick.className = 'pg-tick'; tick.textContent = '✓';
      b.appendChild(wrap); b.appendChild(num); b.appendChild(tick); frag.appendChild(b);
    }
    grid.appendChild(frag);
    var my = token;
    function draw(b) {
      window.PDFThumbs.render(pdf, +b.dataset.n, b.querySelector('canvas'), 84).catch(function () {});
    }
    if ('IntersectionObserver' in window) {
      observer = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (en.isIntersecting && my === token) { observer.unobserve(en.target); draw(en.target); }
        });
      }, { rootMargin: '300px 0px' });
      grid.querySelectorAll('.pg').forEach(function (b) { observer.observe(b); });
    } else grid.querySelectorAll('.pg').forEach(draw);
  }

  function open(f) {
    var my = ++token;
    if (observer) { observer.disconnect(); observer = null; }
    pdf = null; count = 0;
    if (!f || !/\.pdf$/i.test(f.name)) { host.hidden = true; return; }
    if (!grid) build();
    host.hidden = false;
    grid.innerHTML = ''; summary.textContent = s.loading;
    window.PDFThumbs.open(f).then(function (doc) {
      if (my !== token) return;
      pdf = doc; count = doc.numPages;
      sel = expand(target.value);
      thumbs(); paint();
    }).catch(function () { if (my === token) host.hidden = true; });
  }

  // typing into the field updates the grid
  target.addEventListener('input', function () { if (writing || !count) return; sel = expand(target.value); paint(); });
  var rot = document.getElementById('opt-angle');
  if (cfg.rotate && rot) rot.addEventListener('change', paint);

  document.addEventListener('pdfpro:files', function (e) {
    var f = (e.detail || [])[0] || null;
    if (f === file) return;
    file = f; open(f);
  });

  // split: "all selected pages in one file" sends them as `pages`
  if (cfg.split) {
    var prev = window.TOOL_HOOKS || {};
    window.TOOL_HOOKS = Object.assign({}, prev, {
      append: function (fd) {
        if (prev.append) prev.append(fd);
        var mode = document.querySelector('#tool-options [name="mode"]');
        if (mode && mode.value === 'pages') fd.set('pages', target.value);
      }
    });
  }
})();
