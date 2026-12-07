/* Page previews for the tool pages: PDF.js (self-hosted under /assets/vendor/pdfjs),
   loaded only when a PDF is chosen. The file is read in the browser; nothing is
   uploaded for a preview.
   window.PDFThumbs.open(file)                 -> Promise<pdf document> (one per file)
   window.PDFThumbs.render(pdf, n, canvas, w)  -> draws page n, w CSS pixels wide
   window.PDFThumbs.cover(file, w)             -> Promise<{url, pages}> first page as an image */
(function () {
  var lib = null;
  var docs = new WeakMap(), covers = new WeakMap();

  function loadLib() {
    if (!lib) {
      // import() through Function: a browser that can't parse it only loses previews
      var imp = new Function('u', 'return import(u)');
      lib = imp('/assets/vendor/pdfjs/pdf.min.mjs').then(function (m) {
        m.GlobalWorkerOptions.workerSrc = '/assets/vendor/pdfjs/pdf.worker.min.mjs';
        return m;
      });
    }
    return lib;
  }

  function open(file) {
    if (docs.has(file)) return docs.get(file);
    var p = Promise.all([loadLib(), file.arrayBuffer()]).then(function (r) {
      return r[0].getDocument({ data: new Uint8Array(r[1]), isEvalSupported: false,
        standardFontDataUrl: '/assets/vendor/pdfjs/standard_fonts/' }).promise;
    });
    docs.set(file, p);
    p.catch(function () { docs.delete(file); });
    return p;
  }

  function render(pdf, n, canvas, cssW) {
    return pdf.getPage(n).then(function (page) {
      var base = page.getViewport({ scale: 1 });
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      var vp = page.getViewport({ scale: cssW / base.width * dpr });
      canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
      return page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    });
  }

  function cover(file, cssW) {
    if (covers.has(file)) return covers.get(file);
    var p = open(file).then(function (pdf) {
      var c = document.createElement('canvas');
      return render(pdf, 1, c, cssW || 80).then(function () {
        return { url: c.toDataURL('image/png'), pages: pdf.numPages };
      });
    });
    covers.set(file, p);
    return p;
  }

  window.PDFThumbs = { open: open, render: render, cover: cover };
})();
