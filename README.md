# Silo Bolsas · Antiguas Estancias Don Roberto

**Dirección de la app:** https://donroberto-silos.github.io/SILO-BOLSAS-AEDR-TPS/

App web instalable (PWA) para registrar silo bolsas con QR y código alfanumérico,
y sus movimientos (alimentación, venta, baja). Datos en Firebase (Firestore + Auth),
alojada como sitio estático (GitHub Pages, carpeta docs/).

- `docs/` es el sitio que se publica tal cual.
- `docs/config.js` lleva la configuración web del proyecto de Firebase (valores públicos).
- `firestore.rules` son las reglas de seguridad para pegar en la consola de Firestore.
- `docs/vendor/firebase.js` es el SDK de Firebase 13.5.0 empaquetado con esbuild
  (entrada en `build/fb-entry.js`): `npx esbuild fb-entry.js --bundle --format=esm --minify --outfile=../docs/vendor/firebase.js`.

Al cambiar archivos del sitio, subir la versión de `CACHE` en `docs/sw.js`.
