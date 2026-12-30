// Service Worker: アプリ本体をキャッシュしてオフライン起動を可能にする。
// 更新時は CACHE のバージョンを上げる。
const CACHE = 'pocket-eda-v0.33.0';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './js/app.js',
  './js/pcb/autoroute.js',
  './samples/mini-usb-dac.json',
  './samples/usb-dac-amp.json',
  './js/core/project.js',
  './js/core/storage.js',
  './js/core/autosave.js',
  './js/core/applog.js',
  './js/modules/registry.js',
  './js/ui/viewport.js',
  './js/ui/icons.js',
  './js/core/history.js',
  './js/schematic/geom.js',
  './js/schematic/symbols.js',
  './js/schematic/connectivity.js',
  './js/schematic/model.js',
  './js/schematic/sheets.js',
  './js/core/align.js',
  './js/core/backup.js',
  './js/output/print.js',
  './js/output/drawing.js',
  './js/output/pdf.js',
  './js/schematic/render.js',
  './js/schematic/editor.js',
  './js/sim/live.js',
  './js/sim/bench.js',
  './js/sim/benchlog.js',
  './js/sim/review.js',
  './js/sim/noise.js',
  './js/sim/supply.js',
  './js/sim/benchview.js',
  './js/library/footprints.js',
  './js/library/pkggen.js',
  './js/library/parts.js',
  './js/library/quickpick.js',
  './js/library/importer.js',
  './js/library/library.js',
  './js/library/view.js',
  './js/library/jlcsearch.js',
  './js/netlist/netlist.js',
  './js/pcb/model.js',
  './js/pcb/connectivity.js',
  './js/pcb/render.js',
  './js/pcb/editor.js',
  './js/pcb/shapes.js',
  './js/pcb/stitch.js',
  './js/pcb/viafix.js',
  './js/pcb/thermalfix.js',
  './js/pcb/routefix.js',
  './js/sim/units.js',
  './js/sim/expr.js',
  './js/sim/measure.js',
  './js/sim/raw.js',
  './js/sim/waveform.js',
  './js/sim/devices.js',
  './js/sim/asc.js',
  './js/sim/engine.js',
  './js/sim/spice.js',
  './js/sim/models.js',
  './js/sim/circuit.js',
  './js/sim/run.js',
  './js/sim/plot.js',
  './js/sim/lab.js',
  './js/sim/own.js',
  './js/sim/labview.js',
  './js/sim/view.js',
  './js/core/geom2d.js',
  './js/core/util.js',
  './js/output/fabspec.js',
  './js/library/fp-kicad.js',
  './js/ai/spec.js',
  './js/ai/claude.js',
  './js/ai/pipeline.js',
  './js/ai/prompt.js',
  './js/ai/view.js',
  './js/view3d/viewer.js',
  './js/view3d/parts3d.js',
  './js/vendor/three.js',
  './js/check/erc.js',
  './js/check/drc.js',
  './js/check/current.js',
  './js/check/radio.js',
  './js/check/signal.js',
  './js/check/interboard.js',
  './js/check/view.js',
  './js/check/rules.js',
  './js/pcb/text.js',
  './js/pcb/zonefill.js',
  './js/pcb/padring.js',
  './js/output/plot.js',
  './js/output/gerber.js',
  './js/output/zip.js',
  './js/io/sexpr-read.js',
  './js/io/kicad-pcb-read.js',
  './js/io/kicad-sch-read.js',
  './js/io/kicad-import.js',
  './js/io/unzip.js',
  './js/output/sexpr.js',
  './js/output/kicad.js',
  './js/output/kicad-sch.js',
  './js/output/vrml.js',
  './js/output/kicanvas.js',
  './js/output/view.js',
  './js/output/assembly.js',
  './js/vendor/polygon-clipping.js',
  './js/vendor/hershey-simplex.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('pocket-eda-') && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

// 同一オリジンのGETはキャッシュ優先（無ければネットから取得してキャッシュ）
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    } catch (err) {
      if (req.mode === 'navigate') return (await cache.match('./index.html')) || Response.error();
      throw err;
    }
  })());
});
