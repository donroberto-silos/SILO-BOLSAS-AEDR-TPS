// Guarda la app en el teléfono para que abra al instante, con o sin señal.
// Cada versión publicada cambia CACHE: el teléfono la baja completa por detrás y la usa en la próxima apertura.
// Los datos (silos y movimientos) los maneja Firestore aparte, con su propia copia local.
const CACHE = "silobolsas-v18";
const SHELL = ["./", "index.html", "style.css", "app.js", "config.js", "manifest.webmanifest",
  "vendor/firebase.js", "vendor/jspdf.umd.min.js", "vendor/jspdf.plugin.autotable.min.js", 
  "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png", "icons/logo.png",
  "fonts/inter-latin-400-normal.woff2", "fonts/inter-latin-500-normal.woff2", "fonts/inter-latin-600-normal.woff2",
  "fonts/outfit-latin-500-normal.woff2", "fonts/outfit-latin-600-normal.woff2", "fonts/outfit-latin-700-normal.woff2"];
self.addEventListener("install", e => {
  // cache: "reload" evita copias viejas del navegador: la versión nueva entra completa o no entra.
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, {cache: "reload"})))));
});
self.addEventListener("message", e => { if (e.data === "activar") self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  // Primero lo guardado en el teléfono (abre al instante); si falta algo, la red.
  e.respondWith(caches.open(CACHE).then(c => c.match(e.request, {ignoreSearch: true}).then(hit => hit || fetch(e.request).then(r => {
    if (r.ok) c.put(e.request, r.clone());
    return r;
  }).catch(() => e.request.mode === "navigate" ? c.match("index.html") : Response.error()))));
});
