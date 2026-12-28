import { firebaseConfig } from "./config.js";
import {
  initializeApp, getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut, sendPasswordResetEmail,
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, onSnapshot, writeBatch, runTransaction
} from "./vendor/firebase.js";

const ALPH = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const fmtKg = n => Math.round(n || 0).toLocaleString("es-AR") + " kg";
const today = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth()+1).padStart(2,"0") + "-" + String(d.getDate()).padStart(2,"0"); };
const fmtDate = s => { if (!s) return "–"; const [y,m,d] = s.slice(0,10).split("-"); return d + "/" + m + "/" + y; };
const TIPOS = {alimentacion:"Alimentación", venta:"Venta", baja:"Baja"};
const APP_URL = location.origin + location.pathname.replace(/index\.html$/, "");

let fs = null, auth = null, me = null;
let avances = {}, silos = new Map(), movs = [], lotes = [], lotesLoaded = false, lotesCache = false, loaded = false, pend = {s:false, m:false}, offline = !navigator.onLine;
let current = null, movTipo = "alimentacion", editing = null, presetCode = null, corrigiendo = null, campTouched = false;

/* ---------- códigos ---------- */
function checkChar(b){ let s = 0; for (let i = 0; i < b.length; i++) s += ALPH.indexOf(b[i]) * (i + 2); return ALPH[s % 32]; }
// Códigos de etiquetas preimpresas: numeración correlativa (empiezan con 0), nunca se repiten.
function seqCode(n){ let b = ""; for (let i = 0; i < 5; i++) { b = ALPH[n % 32] + b; n = Math.floor(n / 32); } return "SB-" + b + "-" + checkChar(b); }
function seqNum(code){ const b = code.slice(3, 8); let n = 0; for (const ch of b) n = n * 32 + ALPH.indexOf(ch); return b[0] === "0" ? n : null; }
function normCode(raw){
  const t = String(raw || "").toUpperCase();
  const m = t.match(/SB-?\s*([0-9A-Z]{5})-?\s*([0-9A-Z])/);
  let s = m ? m[1] + m[2] : t.replace(/^SB/, "").replace(/[^0-9A-Z]/g, "");
  s = s.replace(/O/g,"0").replace(/[IL]/g,"1").replace(/U/g,"V");
  if (s.length !== 6) return {ok:false, msg:"El código tiene 6 caracteres después de SB (ej.: SB-7K3QX-M)."};
  if ([...s].some(ch => !ALPH.includes(ch))) return {ok:false, msg:"Hay un carácter no válido."};
  if (checkChar(s.slice(0,5)) !== s[5]) return {ok:false, msg:"El dígito de control no coincide. Revisá que el código esté bien escrito."};
  return {ok:true, code:"SB-" + s.slice(0,5) + "-" + s[5]};
}

/* ---------- QR y etiquetas ---------- */
const qrPayload = code => APP_URL + "#" + code;
function qrMatrix(text){ const q = qrcode(0, "H"); q.addData(text); q.make(); return {n:q.getModuleCount(), dark:(r,c) => q.isDark(r,c)}; }

/* ---------- coordenadas ---------- */
function parseCoords(t){
  t = String(t || "").trim(); if (!t) return null;
  const m = t.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/) || t.match(/[?&](?:q|ll|query)=(-?\d+\.\d+)(?:,|%2C)\s*(-?\d+\.\d+)/i) || t.match(/(-?\d{1,2}\.\d+)\s*[,; ]\s*(-?\d{1,3}\.\d+)/);
  if (m) { const lat = +m[1], lng = +m[2]; if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return {lat, lng}; }
  const dms = [...t.matchAll(/(\d+)°\s*(\d+)['’]\s*([\d.]+)["”]?\s*([NSEWO])/gi)];
  if (dms.length === 2) { const v = d => (+d[1] + d[2]/60 + d[3]/3600) * (/[SWO]/i.test(d[4]) ? -1 : 1); return {lat:v(dms[0]), lng:v(dms[1])}; }
  return null;
}
const mapsUrl = s => "https://www.google.com/maps/search/?api=1&query=" + s.lat + "," + s.lng;
const HINT = "Parate en la cabecera del silo bolsa y tocá “Tomar mi ubicación”. También podés pegar coordenadas o un enlace de Google Maps.";
function showCoordHint(acc){
  const p = parseCoords($("coords").value), h = $("coordHint");
  if (p) h.innerHTML = 'Ubicación: <b>' + p.lat.toFixed(5) + ', ' + p.lng.toFixed(5) + '</b>' + (acc ? ' (precisión ±' + Math.round(acc) + ' m)' : '') + ' · <a href="' + mapsUrl(p) + '" target="_blank" rel="noopener">ver en el mapa</a>';
  else if ($("coords").value) h.innerHTML = '<span style="color:var(--red)">No reconozco esas coordenadas. Pegá algo como -34.60372, -58.38159.</span>';
  else h.textContent = HINT;
}
$("coords").addEventListener("input", () => showCoordHint());
$("bGps").addEventListener("click", () => {
  if (!navigator.geolocation) { $("coordHint").textContent = "Este teléfono no permite tomar la ubicación. Pegá las coordenadas."; return; }
  $("bGps").disabled = true; $("coordHint").textContent = "Buscando señal GPS…";
  navigator.geolocation.getCurrentPosition(p => {
    $("bGps").disabled = false;
    $("coords").value = p.coords.latitude.toFixed(6) + ", " + p.coords.longitude.toFixed(6);
    showCoordHint(p.coords.accuracy);
  }, e => {
    $("bGps").disabled = false;
    $("coordHint").innerHTML = '<span style="color:var(--red)">' + (e.code === 1 ? "No diste permiso de ubicación. En iPhone: Ajustes › Privacidad › Localización › Safari › Mientras se usa." : "No se pudo obtener la ubicación. Probá a cielo abierto o pegá las coordenadas.") + '</span>';
  }, {enableHighAccuracy:true, timeout:20000, maximumAge:0});
});

/* ---------- derivados ---------- */
function campanaDe(f){ if (!f) return ""; const y = +f.slice(0,4), mo = +f.slice(5,7), st = mo >= 7 ? y : y - 1; return st + "/" + String((st + 1) % 100).padStart(2, "0"); }
const campOf = s => s.campana || campanaDe(s.fechaEmbolsado);
const vivos = list => list.filter(m => !m.anulado);
function movsOf(id){ return movs.filter(m => m.siloId === id).sort((a,b) => (b.fecha||"").localeCompare(a.fecha||"") || (b.creadoEn||0) - (a.creadoEn||0)); }
function restante(s){ if (s.estado === "baja") return 0; return Math.max(0, (s.kgInicial||0) - vivos(movsOf(s.codigo)).reduce((t,m) => t + (m.tipo === "baja" ? 0 : (m.kg||0)), 0)); }

/* ---------- vistas ---------- */
const VIEWS = ["inicio","nuevo","silo","historial","etiquetas","ayuda"];
function route(){
  const h = decodeURIComponent(location.hash.slice(1));
  let v = "inicio";
  if (/^SB-?/i.test(h)) v = "silo"; else if (VIEWS.includes(h)) v = h;
  VIEWS.forEach(x => $("v-" + x).classList.toggle("hide", x !== v));
  ["inicio","historial","etiquetas","ayuda"].forEach(x => $("n-" + x).classList.toggle("on", x === v));
  if (v === "nuevo" && !editing && !presetCode) { location.replace("#inicio"); return; }
  if (v !== "nuevo") { editing = null; presetCode = null; }
  if (v === "silo") { const r = normCode(h); current = r.ok ? r.code : h.toUpperCase(); renderSilo(); }
  if (v === "nuevo" && !editing) resetForm();
  if (v === "historial") renderHist();
  if (v === "etiquetas") renderLotes();
  window.scrollTo(0,0);
}
addEventListener("hashchange", route);

function renderHome(){
  const all = [...silos.values()];
  const cur = campanaDe(today()), camps = [...new Set([cur, ...all.map(campOf)].filter(Boolean))].sort().reverse();
  const sel = $("fCamp"), prev = sel.value || cur;
  sel.innerHTML = camps.map(c => '<option value="' + esc(c) + '">Campaña ' + esc(c) + '</option>').join("") + '<option value="*">Todas las campañas</option>';
  sel.value = camps.includes(prev) || prev === "*" ? prev : cur;
  const camp = sel.value, inC = all.filter(s => camp === "*" || campOf(s) === camp), act = inC.filter(s => s.estado !== "baja");
  const ids = new Set(inC.map(s => s.codigo)), mv = vivos(movs).filter(m => ids.has(m.siloId));
  const kgEmb = inC.reduce((t,s) => t + (s.kgInicial||0), 0), kgStock = act.reduce((t,s) => t + restante(s), 0);
  const sum = tp => mv.filter(m => m.tipo === tp).reduce((t,m) => t + (m.kg||0), 0);
  const t = n => loaded ? (n/1000).toLocaleString("es-AR", {maximumFractionDigits:1}) + " Tn" : "–", c = n => loaded ? n.toLocaleString("es-AR") : "–";
  $("sAlta").textContent = c(inC.length); $("sAct").textContent = c(act.length); $("sBaja").textContent = c(inC.length - act.length);
  $("sEmb").textContent = t(kgEmb); $("sKg").textContent = t(kgStock); $("sAli").textContent = t(sum("alimentacion")); $("sVen").textContent = t(sum("venta")); $("sDif").textContent = t(sum("baja"));
  const g = {}; inC.forEach(s => { const x = g[s.grano] ||= {e:0, st:0}; x.e += s.kgInicial||0; if (s.estado !== "baja") x.st += restante(s); });
  const mx = Math.max(1, ...Object.values(g).map(x => x.e));
  const av = camp !== "*" ? (avances[camp] || {}) : {};
  Object.keys(av).forEach(k => g[k] ||= {e:0, st:0});
  const ha = n => n.toLocaleString("es-AR", {maximumFractionDigits:1}) + " Ha";
  $("byGrain").innerHTML = Object.entries(g).sort((a,b) => b[1].e - a[1].e).map(([k,x]) => {
    const a2 = av[k], has = a2?.has || 0, pct = a2?.pct || 0, hc = has * pct / 100, hf = Math.max(0, has - hc);
    const rinde = a2?.rinde || (hc > 0 && x.e > 0 ? x.e / 1000 / hc : 0), rEst = !a2?.rinde;
    let line = "";
    if (camp !== "*") line = '<div class="av">' + (has
      ? ha(hc) + ' de ' + ha(has) + ' cosechadas (' + pct.toLocaleString("es-AR") + '%) · Faltan <b>' + ha(hf) + '</b>'
        + (rinde ? ' · Rinde ' + rinde.toLocaleString("es-AR", {maximumFractionDigits:2}) + ' Tn/Ha' + (rEst ? ' (según lo embolsado)' : '') + ' · <b>Falta cosechar ≈ ' + t(hf * rinde * 1000) + '</b>' : '')
      : 'Sin hectáreas sembradas cargadas') + ' <button class="link" type="button" data-av="' + esc(k) + '">' + (has ? "Editar" : "Cargar") + '</button></div>';
    return '<div class="gr"><div class="bar"><span>' + esc(k) + '</span><span class="dual"><i style="width:' + (x.e/mx*100).toFixed(1) + '%"></i><b style="width:' + (x.st/mx*100).toFixed(1) + '%"></b></span><span>' + t(x.st) + ' de ' + t(x.e) + '</span></div>' + line + '</div>';
  }).join("") || (loaded ? '<p style="margin:0;opacity:.8">Sin silo bolsas en esta campaña.</p>' : "");
  if (camp !== "*" && loaded) $("byGrain").insertAdjacentHTML("beforeend", '<button class="link" type="button" data-av="" style="justify-self:start">+ Cargar hectáreas de otro grano</button>');
  $("byGrain").querySelectorAll("[data-av]").forEach(b => b.addEventListener("click", () => openAvance(camp, b.dataset.av)));
  const q = $("q").value.trim().toLowerCase(), fe = $("fEst").value;
  const rows = inC.filter(s => (!fe || (s.estado||"activo") === fe) && (!q || [s.codigo,s.grano,s.lote,s.embolsador].join(" ").toLowerCase().includes(q)))
    .sort((a,b) => (b.fechaEmbolsado||"").localeCompare(a.fechaEmbolsado||""));
  $("list").innerHTML = !loaded ? '<p class="mut">Cargando…</p>' : rows.length ? rows.map(s => {
    const r = restante(s);
    return '<a class="item" href="#' + esc(s.codigo) + '"><span class="tag' + (s.estado === "baja" ? " baja" : "") + '">' + esc(s.grano) + '</span><div><div class="code">' + esc(s.codigo) + '</div><div class="mut">' + esc(s.lote || "Sin lote") + ' · ' + fmtDate(s.fechaEmbolsado) + '</div></div><div style="text-align:right"><b>' + (s.estado === "baja" ? "Baja" : fmtKg(r)) + '</b><div class="mut">de ' + fmtKg(s.kgInicial) + '</div></div></a>';
  }).join("") : '<p class="mut">' + (all.length ? "No hay silo bolsas con ese filtro." : "Todavía no hay silo bolsas cargados. Escaneá una etiqueta para empezar.") + '</p>';
  $("embolList").innerHTML = [...new Set(all.map(s => s.embolsador).filter(Boolean))].map(n => '<option value="' + esc(n) + '">').join("");
}
$("fCamp").addEventListener("change", renderHome);

/* ---------- avance de cosecha (por campaña y grano) ---------- */
let avCtx = null;
const campId = c => c.replace("/", "-");
function openAvance(camp, grano){
  avCtx = {camp};
  $("avGrano").value = grano || ""; $("avGrano").disabled = !!grano; fillAv(grano);
  $("avTitle").textContent = "Cosecha · campaña " + camp; $("avErr").classList.add("hide");
  $("dAv").showModal();
}
function fillAv(grano){
  const cur = avances[avCtx.camp]?.[grano];
  $("avHas").value = cur?.has ?? ""; $("avPct").value = cur?.pct ?? ""; $("avRinde").value = cur?.rinde ?? "";
  $("avInfo").textContent = cur?.por ? "Última carga: " + cur.por + (cur.en ? " el " + new Date(cur.en).toLocaleDateString("es-AR") : "") : "";
}
$("avGrano").addEventListener("change", () => fillAv($("avGrano").value));
$("avCancel").addEventListener("click", () => $("dAv").close());
$("fAv").addEventListener("submit", e => {
  e.preventDefault();
  const num = id => $(id).value === "" ? null : +String($(id).value).replace(",", "."), err = m => { $("avErr").textContent = m; $("avErr").classList.remove("hide"); };
  const grano = $("avGrano").value, has = num("avHas"), pct = num("avPct") ?? 0, rinde = num("avRinde");
  if (!grano) return err("Elegí el grano.");
  if (has !== null && !(has > 0)) return err("Las hectáreas sembradas tienen que ser mayores a 0.");
  if (!(pct >= 0 && pct <= 100)) return err("El avance va de 0 a 100%.");
  if (rinde !== null && !(rinde > 0)) return err("El rinde tiene que ser mayor a 0, o dejalo vacío.");
  const b = writeBatch(fs);
  b.set(doc(fs, "avances", campId(avCtx.camp)), {campana:avCtx.camp, granos:{[grano]: has === null ? null : {has, pct, rinde, por:me, en:Date.now()}}}, {merge:true});
  commit(b); $("dAv").close();
});

function movHtml(m, withSilo){
  if (m.anulado) return '<div class="anul"><div class="row" style="justify-content:space-between"><s>' + TIPOS[m.tipo] + (m.tipo !== "baja" ? " · " + fmtKg(m.kg) : "") + '</s><span class="mut">' + fmtDate(m.fecha) + '</span></div><div class="mut">Anulado' + (m.anuladoPor ? " por " + esc(m.anuladoPor) : "") + (m.motivoAnulacion ? ": " + esc(m.motivoAnulacion) : "") + '</div>' + (withSilo ? '<div class="mut"><a href="#' + esc(m.siloId) + '">' + esc(m.siloId) + '</a></div>' : "") + '</div>';
  const det = m.tipo === "alimentacion" ? esc(m.destino) + (m.destinoDetalle ? " · " + esc(m.destinoDetalle) : "")
    : m.tipo === "venta" ? esc(m.comprador || "Comprador sin dato") + (m.cartaPorte ? " · CP " + esc(m.cartaPorte) : "") + (m.precio ? " · " + esc(m.precio) : "")
    : esc(m.motivo) + (m.kg ? " · diferencia " + fmtKg(m.kg) : "");
  return '<div class="' + (m.tipo === "baja" ? "b" : "") + '"><div class="row" style="justify-content:space-between"><b>' + TIPOS[m.tipo] + (m.tipo !== "baja" ? " · " + fmtKg(m.kg) : "") + '</b><span class="mut">' + fmtDate(m.fecha) + '</span></div>'
    + '<div>' + det + (m.cierra && m.tipo !== "baja" ? " · <b>cierra la bolsa</b>" : "") + '</div>'
    + (withSilo ? '<div class="mut"><a href="#' + esc(m.siloId) + '">' + esc(m.siloId) + '</a></div>' : "")
    + (m.obs ? '<div class="mut">' + esc(m.obs) + '</div>' : "")
    + (m.usuario ? '<div class="mut">Cargó: ' + esc(m.usuario) + (m.reemplazaA ? " · corrección" : "") + '</div>' : "")
    + (!withSilo && !m.auto ? '<button class="ghost" type="button" data-fix="' + esc(m.id) + '" style="min-height:38px;padding:6px 12px;margin-top:6px;font-size:14px">Corregir o anular</button>' : "") + '</div>';
}

function renderSilo(){
  const el = $("v-silo"); if (!current) return;
  const s = silos.get(current);
  if (!s) {
    const n = normCode(current).ok ? seqNum(current) : null, valid = n != null && (lotes.some(l => n >= l.desde && n < l.desde + l.cantidad) || (lotesCache && !lotes.length));
    el.innerHTML = !loaded || !lotesLoaded ? '<p class="mut">Cargando ' + esc(current) + '…</p>' : valid
      ? '<div class="hero"><span class="tag" style="background:var(--wheat);color:var(--wheatInk);justify-self:start">Etiqueta sin usar</span><div class="code" style="font-size:clamp(26px,7vw,38px)">' + esc(current) + '</div><p style="margin:0;opacity:.9">Este código todavía no tiene un silo bolsa asignado. Cargá los datos para asociarlo.</p><div class="acts"><button class="pri" id="bClaim" type="button">Dar de alta con este código</button><a class="btn sec" href="#inicio">Volver</a></div></div>'
      : '<div class="card"><h2>No encontramos ' + esc(current) + '</h2><p class="mut">' + (normCode(current).ok ? "Ese código no corresponde a ninguna etiqueta impresa desde la app. Revisá que esté bien escrito." : "Revisá el código.") + '</p><a class="btn ghost" href="#inicio">Volver</a></div>';
    $("bClaim")?.addEventListener("click", () => { presetCode = current; location.hash = "nuevo"; });
    return;
  }
  const r = restante(s), pct = s.kgInicial ? r / s.kgInicial * 100 : 0, list = movsOf(s.codigo), baja = s.estado === "baja", c = s.calidad || {};
  el.innerHTML = '<div class="hero"><div class="row" style="justify-content:space-between"><span class="tag' + (baja ? " baja" : "") + '" style="' + (baja ? "" : "background:var(--wheat);color:var(--wheatInk)") + '">' + (baja ? "Dado de baja" : "Activo") + '</span><a href="#inicio" class="btn sec" style="min-height:40px">← Inicio</a></div>'
    + '<div><div class="code" style="font-size:clamp(26px,7vw,38px)">' + esc(s.codigo) + '</div><div style="opacity:.85">' + esc(s.grano) + ' · ' + esc(s.lote || "Sin lote") + '</div></div>'
    + '<div><div class="big" style="color:var(--wheat)">' + fmtKg(r) + '</div><div style="opacity:.85">quedan de ' + fmtKg(s.kgInicial) + ' embolsados</div><div class="meter" style="margin-top:8px;background:rgba(255,255,255,.2)"><i style="width:' + pct.toFixed(1) + '%;background:var(--wheat)"></i></div></div>'
    + (baja ? '' : '<div class="acts"><button class="pri" data-mov="alimentacion" type="button">Extraer para alimentación</button><button class="sec" data-mov="venta" type="button">Registrar venta</button><button class="sec" data-mov="baja" type="button">Dar de baja</button></div>')
    + '</div>'
    + '<div class="card"><h3>Datos del embolsado</h3><div class="kv" style="margin-top:10px">'
    + '<div><span>Fecha de embolsado</span><b>' + fmtDate(s.fechaEmbolsado) + '</b></div>'
    + '<div><span>Embolsó</span><b>' + esc(s.embolsador || "–") + '</b></div>'
    + '<div><span>Ubicación</span><b>' + (typeof s.lat === "number" ? '<a href="' + mapsUrl(s) + '" target="_blank" rel="noopener">Ver en mapa / cómo llegar</a><div class="mut">' + s.lat.toFixed(5) + ', ' + s.lng.toFixed(5) + '</div>' : "Sin coordenadas") + '</b></div>'
    + '<div><span>Campaña</span><b>' + esc(campOf(s) || "–") + '</b></div>'
    + '<div><span>Largo</span><b>' + (s.largo ? esc(s.largo) + " m" : "–") + '</b></div>'
    + '</div><h3 style="margin-top:16px">Calidad</h3><div class="kv" style="margin-top:10px">'
    + '<div><span>Humedad</span><b>' + (c.humedad != null ? esc(c.humedad) + " %" : "–") + '</b></div>'
    + '<div><span>Grado</span><b>' + esc(c.grado || "–") + '</b></div>'
    + '<div><span>Proteína</span><b>' + (c.proteina != null ? esc(c.proteina) + " %" : "–") + '</b></div>'
    + '<div><span>Daño / extraños</span><b>' + (c.dano != null ? esc(c.dano) + " %" : "–") + '</b></div>'
    + '</div>' + (c.obs ? '<p>' + esc(c.obs) + '</p>' : "")
    + '<p class="mut">Registrado' + (s.creadoPor ? " por " + esc(s.creadoPor) : "") + (s.creadoEn ? " el " + new Date(s.creadoEn).toLocaleDateString("es-AR") : "") + (baja && s.fechaBaja ? ' · baja el ' + fmtDate(s.fechaBaja) + ' (' + esc(s.motivoBaja || "") + ')' : "") + '</p>'
    + '<button class="ghost" id="bEdit" type="button">Corregir datos</button></div>'
    + '<div class="card"><h3>Movimientos</h3><div class="hist">' + (list.length ? list.map(m => movHtml(m)).join("") : '<p class="mut">Sin movimientos todavía.</p>') + '</div></div>'
  el.querySelectorAll("[data-mov]").forEach(b => b.addEventListener("click", () => openMov(b.dataset.mov)));
  el.querySelectorAll("[data-fix]").forEach(b => b.addEventListener("click", () => openMov(null, movs.find(m => m.id === b.dataset.fix))));
  $("bEdit").addEventListener("click", () => startEdit(s));
}


function renderHist(){
  const t = $("fTipo").value, list = movs.filter(m => !t || m.tipo === t).sort((a,b) => (b.fecha||"").localeCompare(a.fecha||"") || (b.creadoEn||0)-(a.creadoEn||0));
  $("histSum").textContent = vivos(list).length + " movimientos · " + fmtKg(vivos(list).filter(m => m.tipo !== "baja").reduce((a,m) => a + (m.kg||0), 0)) + " egresados";
  $("histAll").innerHTML = list.length ? list.map(m => movHtml(m, true)).join("") : '<p class="mut">Sin movimientos.</p>';
}
$("fTipo").addEventListener("change", renderHist);
$("q").addEventListener("input", renderHome);
$("fEst").addEventListener("change", renderHome);
function renderAll(){ renderHome(); if (!$("v-etiquetas").classList.contains("hide")) renderLotes(); if (!$("v-silo").classList.contains("hide")) renderSilo(); if (!$("v-historial").classList.contains("hide")) renderHist(); }

/* ---------- exportar a planilla ---------- */
function csv(rows){
  const cell = v => { if (v == null) return ""; if (typeof v === "number") return String(v).replace(".", ","); let t = String(v); if (/^[=+\-@]/.test(t)) t = "'" + t; return /[;"\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  return "\ufeff" + rows.map(r => r.map(cell).join(";")).join("\r\n");
}
async function saveFile(text, name){
  const blob = new Blob([text], {type:"text/csv;charset=utf-8"}), file = new File([blob], name, {type:"text/csv"});
  if (navigator.canShare?.({files:[file]})) { try { await navigator.share({files:[file], title:name}); return; } catch (e) { if (e.name === "AbortError") return; } }
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$("bExpS").addEventListener("click", () => {
  const rows = [["Código","Campaña","Estado","Grano","Kg embolsados","Kg restantes","Fecha embolsado","Embolsó","Lote","Latitud","Longitud","Largo (m)","Humedad %","Grado","Proteína %","Daño %","Obs. calidad","Fecha baja","Motivo baja","Registró"]];
  [...silos.values()].sort((a,b) => (a.fechaEmbolsado||"").localeCompare(b.fechaEmbolsado||"")).forEach(s => { const c = s.calidad || {};
    rows.push([s.codigo, campOf(s), s.estado || "activo", s.grano, s.kgInicial, restante(s), fmtDate(s.fechaEmbolsado), s.embolsador, s.lote, s.lat, s.lng, s.largo, c.humedad, c.grado, c.proteina, c.dano, c.obs, s.fechaBaja ? fmtDate(s.fechaBaja) : "", s.motivoBaja, s.creadoPor]); });
  saveFile(csv(rows), "silo-bolsas-" + today() + ".csv");
});
$("bExpM").addEventListener("click", () => {
  const rows = [["Fecha","Código silo","Tipo","Kg","Destino","Detalle destino","Comprador","Carta de porte","Precio","Motivo baja","Cierra bolsa","Observaciones","Cargó","Anulado","Motivo anulación"]];
  [...movs].sort((a,b) => (a.fecha||"").localeCompare(b.fecha||"") || (a.creadoEn||0)-(b.creadoEn||0)).forEach(m =>
    rows.push([fmtDate(m.fecha), m.siloId, TIPOS[m.tipo] || m.tipo, m.kg, m.destino, m.destinoDetalle, m.comprador, m.cartaPorte, m.precio, m.motivo, m.cierra ? "Sí" : "No", m.obs, m.usuario, m.anulado ? "Sí" : "", m.motivoAnulacion]));
  saveFile(csv(rows), "movimientos-" + today() + ".csv");
});

/* ---------- lotes de etiquetas (PDF) ---------- */
const LAYOUT = {grande:{w:90, cols:2, rows:2}, mediana:{w:62, cols:3, rows:3}};
function loadJsPDF(){
  if (window.jspdf) return Promise.resolve(window.jspdf.jsPDF);
  return new Promise((ok, ko) => { const sc = document.createElement("script"); sc.src = "vendor/jspdf.umd.min.js"; sc.onload = () => ok(window.jspdf.jsPDF); sc.onerror = ko; document.head.appendChild(sc); });
}
async function lotePdf(l, size){
  const JsPDF = await loadJsPDF(), L = LAYOUT[size] || LAYOUT.grande, pdf = new JsPDF({unit:"mm", format:"a4"});
  const k = L.w / 90, H = 115 * k, per = L.cols * L.rows, gx = (210 - L.cols * L.w) / (L.cols + 1), gy = (297 - L.rows * H) / (L.rows + 1);
  for (let i = 0; i < l.cantidad; i++) {
    if (i && i % per === 0) pdf.addPage();
    const j = i % per, x0 = gx + (j % L.cols) * (L.w + gx), y0 = gy + Math.floor(j / L.cols) * (H + gy), code = seqCode(l.desde + i);
    pdf.setDrawColor(170); pdf.setLineWidth(0.2); pdf.setLineDashPattern([1.5, 1.5], 0); pdf.rect(x0, y0, L.w, H);
    pdf.setLineDashPattern([], 0); pdf.setDrawColor(0); pdf.setLineWidth(0.8 * k); pdf.rect(x0 + 2.5*k, y0 + 2.5*k, L.w - 5*k, H - 5*k);
    pdf.setFont("helvetica", "bold"); pdf.setFontSize(11 * k); pdf.text("Antiguas Estancias Don Roberto", x0 + L.w/2, y0 + 10*k, {align:"center"});
    // QR con zona blanca de 4 módulos alrededor (necesaria para que lea bien)
    const {n, dark} = qrMatrix(qrPayload(code)), qs = L.w - 12*k, cell = qs / (n + 8), qx = x0 + 6*k + 4*cell, qy = y0 + 12*k + 4*cell;
    pdf.setFillColor(0);
    for (let rr = 0; rr < n; rr++) { let c = 0; while (c < n) { if (!dark(rr, c)) { c++; continue; } let e = c; while (e < n && dark(rr, e)) e++; pdf.rect(qx + c*cell, qy + rr*cell, (e - c)*cell + 0.02, cell + 0.02, "F"); c = e; } }
    const yc = y0 + 12*k + qs + 9*k;
    pdf.setFont("courier", "bold"); pdf.setFontSize(30 * k); pdf.text(code, x0 + L.w/2, yc, {align:"center"});
    pdf.setFont("helvetica", "normal"); pdf.setFontSize(9 * k); pdf.text("Lote " + l.numero + " · N° " + (i + 1) + " de " + l.cantidad, x0 + L.w/2, yc + 6.5*k, {align:"center"});
  }
  const blob = pdf.output("blob"), name = "etiquetas-lote-" + l.numero + ".pdf";
  const file = new File([blob], name, {type:"application/pdf"});
  if (navigator.canShare?.({files:[file]}) && /iPhone|iPad|Android/i.test(navigator.userAgent)) { try { await navigator.share({files:[file], title:name}); return; } catch (e) { if (e.name === "AbortError") return; } }
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
function renderLotes(){
  const el = $("lotesList"); if (!el) return;
  const used = new Set([...silos.keys()]);
  el.innerHTML = lotes.length ? [...lotes].sort((a,b) => b.numero - a.numero).map(l => {
    let u = 0; for (let i = 0; i < l.cantidad; i++) if (used.has(seqCode(l.desde + i))) u++;
    return '<div class="item" style="grid-template-columns:1fr auto"><div><b>Lote ' + l.numero + '</b> · ' + l.cantidad + ' etiquetas<div class="mut">' + esc(seqCode(l.desde)) + ' a ' + esc(seqCode(l.desde + l.cantidad - 1)) + ' · ' + u + ' asignadas · ' + new Date(l.creadoEn).toLocaleDateString("es-AR") + '</div></div><button class="ghost" type="button" data-pdf="' + l.numero + '">PDF</button></div>';
  }).join("") : '<p class="mut">Todavía no generaste lotes.</p>';
  el.querySelectorAll("[data-pdf]").forEach(b => b.addEventListener("click", async () => { b.disabled = true; b.textContent = "Generando…"; try { await lotePdf(lotes.find(l => l.numero === +b.dataset.pdf), $("labSize").value); } finally { b.disabled = false; b.textContent = "PDF"; } }));
}
$("bGenLab").addEventListener("click", async () => {
  const n = Math.round(+$("labN").value), msg = $("labMsg"), say = (t, cls) => { msg.className = "note " + (cls || ""); msg.textContent = t; };
  if (!(n >= 1 && n <= 500)) return say("Elegí entre 1 y 500 etiquetas.", "err");
  if (!fs) return say("Sin conexión a la base de datos.", "err");
  if (!navigator.onLine) return say("Para crear un lote hace falta señal, así los números no se repiten.", "err");
  $("bGenLab").disabled = true; say("Reservando números…");
  try {
    const lote = await runTransaction(fs, async tx => {
      const ref = doc(fs, "config", "contador"), snap = await tx.get(ref), d = snap.exists() ? snap.data() : {};
      const desde = (d.ultimo || 0) + 1, numero = (d.lotes || 0) + 1, l = {numero, desde, cantidad:n, creadoPor:me, creadoEn:Date.now()};
      tx.set(ref, {ultimo: desde + n - 1, lotes: numero}); tx.set(doc(fs, "lotes", "lote-" + numero), l);
      return l;
    });
    say("Lote " + lote.numero + " creado. Generando PDF…", "okn");
    await lotePdf(lote, $("labSize").value);
    say("Lote " + lote.numero + " listo: " + seqCode(lote.desde) + " a " + seqCode(lote.desde + n - 1) + ".", "okn");
  } catch (e) {
    console.error(e); say(e?.code === "permission-denied" ? "Falta actualizar las reglas de Firestore para crear lotes (ver mensaje de Claude)." : "No se pudo crear el lote. Probá de nuevo con buena señal.", "err");
  } finally { $("bGenLab").disabled = false; }
});

/* ---------- alta / corrección ---------- */
function resetForm(){
  $("fSilo").reset(); $("fecha").value = today(); $("fErr").classList.add("hide"); $("coordHint").textContent = HINT;
  campTouched = false; fillCamps(campanaDe(today()));
  $("formTitle").textContent = "Alta de " + presetCode;
  $("formSub").textContent = "La etiqueta " + presetCode + " queda asociada a este silo bolsa.";
  $("bSave").textContent = "Guardar silo bolsa";
}
function startEdit(s){
  editing = s.codigo; location.hash = "nuevo";
  const c = s.calidad || {};
  $("formTitle").textContent = "Corregir " + s.codigo; $("formSub").textContent = ""; $("bSave").textContent = "Guardar cambios";
  $("coords").value = typeof s.lat === "number" ? s.lat + ", " + s.lng : ""; $("lote").value = s.lote || ""; $("grano").value = s.grano || "";
  $("kg").value = s.kgInicial || ""; $("largo").value = s.largo || ""; $("hum").value = c.humedad ?? ""; $("grado").value = c.grado || "";
  campTouched = true; fillCamps(campOf(s));
  $("prot").value = c.proteina ?? ""; $("dano").value = c.dano ?? ""; $("obsCal").value = c.obs || ""; $("fecha").value = s.fechaEmbolsado || ""; $("embol").value = s.embolsador || "";
  showCoordHint();
}
function fillCamps(val){
  const st = +campanaDe(today()).slice(0,4), opts = new Set([val]); for (let y = st + 1; y >= st - 3; y--) opts.add(y + "/" + String((y+1)%100).padStart(2,"0"));
  $("campana").innerHTML = [...opts].filter(Boolean).sort().reverse().map(c => '<option>' + esc(c) + '</option>').join(""); $("campana").value = val;
}
$("fecha").addEventListener("change", () => { if (!campTouched && $("fecha").value) fillCamps(campanaDe($("fecha").value)); });
$("campana").addEventListener("change", () => campTouched = true);
const numOrNull = v => v === "" ? null : +v;
function commit(batch, onErr){ batch.commit().catch(e => { console.error(e); onErr?.(e); showConn((e?.code === "permission-denied" ? "No tenés permiso para guardar. " : "Un cambio no se pudo guardar. ") + "Revisá y volvé a cargarlo.", true); }); }
$("fSilo").addEventListener("submit", e => {
  e.preventDefault();
  const err = msg => { $("fErr").textContent = msg; $("fErr").classList.remove("hide"); };
  const p = parseCoords($("coords").value), kg = +$("kg").value;
  if (!p) return err("Falta la ubicación del silo bolsa. Tocá “Tomar mi ubicación”.");
  if (!$("grano").value) return err("Elegí el tipo de grano.");
  if (!(kg > 0)) return err("Indicá los kilos embolsados.");
  if (!$("fecha").value) return err("Indicá la fecha de embolsado.");
  if (!$("embol").value.trim()) return err("Indicá quién realizó el embolsado.");
  const data = {lat:p.lat, lng:p.lng, lote:$("lote").value.trim(), grano:$("grano").value, kgInicial:kg, largo:numOrNull($("largo").value),
    calidad:{humedad:numOrNull($("hum").value), grado:$("grado").value, proteina:numOrNull($("prot").value), dano:numOrNull($("dano").value), obs:$("obsCal").value.trim()},
    fechaEmbolsado:$("fecha").value, campana:$("campana").value || campanaDe($("fecha").value), embolsador:$("embol").value.trim()};
  const b = writeBatch(fs); let code;
  if (editing) { code = editing; b.update(doc(fs, "silos", code), {...data, editadoPor:me, editadoEn:Date.now()}); }
  else {
    code = presetCode;
    if (!code) return err("Para dar de alta un silo bolsa escaneá su etiqueta.");
    if (silos.has(code)) return err("Ese código ya está asignado a otro silo bolsa.");
    b.set(doc(fs, "silos", code), {...data, codigo:code, estado:"activo", creadoPor:me, creadoEn:Date.now()});
  }
  commit(b);
  editing = null; presetCode = null; $("fSilo").reset(); location.hash = code;
});

/* ---------- movimientos ---------- */
function setMovTipo(t){
  movTipo = t;
  $("movSeg").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.t === t));
  $("mAli").classList.toggle("hide", t !== "alimentacion"); $("mVen").classList.toggle("hide", t !== "venta"); $("mBaj").classList.toggle("hide", t !== "baja");
  $("mCloseRow").classList.toggle("hide", t === "baja"); $("mKg").closest("label").classList.toggle("hide", t === "baja");
}
$("movSeg").querySelectorAll("button").forEach(b => b.addEventListener("click", () => setMovTipo(b.dataset.t)));
function openMov(t, fix){
  const s = silos.get(current); if (!s) return;
  corrigiendo = fix || null;
  $("fMov").reset(); $("mFecha").value = today(); $("mErr").classList.add("hide");
  $("mFixRow").classList.toggle("hide", !fix); $("mAnular").classList.toggle("hide", !fix);
  $("mSave").textContent = fix ? "Guardar corrección" : "Guardar movimiento";
  if (fix) {
    t = fix.tipo; $("mKg").value = fix.kg || ""; $("mFecha").value = fix.fecha || today(); $("mObs").value = fix.obs || "";
    if (fix.destino) $("mDest").value = fix.destino; $("mDestTxt").value = fix.destinoDetalle || "";
    $("mComp").value = fix.comprador || ""; $("mCP").value = fix.cartaPorte || ""; $("mPrecio").value = fix.precio || ""; if (fix.motivo) $("mMotivo").value = fix.motivo;
    $("mClose").checked = !!fix.cierra && fix.tipo !== "baja";
  }
  $("movTitle").textContent = (fix ? "Corregir movimiento · " : "") + s.codigo + " · quedan " + fmtKg(baseRest(s));
  setMovTipo(t); $("dMov").showModal();
}
// Kilos disponibles para el movimiento que se carga (si se corrige uno, sus kilos vuelven a la bolsa).
function baseRest(s){
  if (!corrigiendo) return restante(s);
  return Math.max(0, (s.kgInicial||0) - vivos(movsOf(s.codigo)).filter(m => m.id !== corrigiendo.id && m.tipo !== "baja").reduce((t,m) => t + (m.kg||0), 0));
}
$("mCancel").addEventListener("click", () => $("dMov").close());
$("mKg").addEventListener("input", () => { const s = silos.get(current); if (s && +$("mKg").value >= baseRest(s)) $("mClose").checked = true; });
// Anula el movimiento y el ajuste automático que generó al cerrar la bolsa.
function anular(b, m, motivo){
  const mark = {anulado:true, anuladoPor:me, anuladoEn:Date.now(), motivoAnulacion:motivo};
  b.update(doc(fs, "movimientos", m.id), mark);
  movs.filter(x => !x.anulado && x.auto && x.siloId === m.siloId && (m.grupo ? x.grupo === m.grupo : x.creadoEn === (m.creadoEn||0) + 1)).forEach(x => b.update(doc(fs, "movimientos", x.id), mark));
}
function reabrir(b, s){ b.update(doc(fs, "silos", s.codigo), {estado:"activo", fechaBaja:null, motivoBaja:null}); }
$("mAnular").addEventListener("click", () => {
  const s = silos.get(current), m = corrigiendo, why = $("mFix").value.trim();
  if (!why) { $("mErr").textContent = "Escribí el motivo de la anulación."; $("mErr").classList.remove("hide"); return; }
  const b = writeBatch(fs); anular(b, m, why);
  if (m.cierra && s.estado === "baja") reabrir(b, s);
  commit(b); $("dMov").close();
});
$("fMov").addEventListener("submit", e => {
  e.preventDefault();
  const s = silos.get(current), err = msg => { $("mErr").textContent = msg; $("mErr").classList.remove("hide"); };
  if (!s) return;
  const fix = corrigiendo, why = $("mFix").value.trim();
  if (fix && !why) return err("Escribí el motivo de la corrección.");
  const r = baseRest(s), t = movTipo, kg = t === "baja" ? r : +$("mKg").value;
  if (t !== "baja" && !(kg > 0)) return err("Indicá los kilos.");
  if (t !== "baja" && kg > r) return err("No pueden salir más kilos de los que quedan (" + fmtKg(r) + ").");
  if (!$("mFecha").value) return err("Indicá la fecha.");
  const cierra = t === "baja" || $("mClose").checked || kg >= r, now = Date.now(), grupo = "g" + now.toString(36) + Math.random().toString(36).slice(2, 6);
  const m = {siloId:s.codigo, tipo:t, kg, fecha:$("mFecha").value, obs:$("mObs").value.trim(), cierra, usuario:me, creadoEn:now, grupo};
  if (t === "alimentacion") { m.destino = $("mDest").value; m.destinoDetalle = $("mDestTxt").value.trim(); }
  if (t === "venta") { m.comprador = $("mComp").value.trim(); m.cartaPorte = $("mCP").value.trim(); m.precio = $("mPrecio").value.trim(); }
  if (t === "baja") m.motivo = $("mMotivo").value;
  const b = writeBatch(fs);
  if (fix) { anular(b, fix, "Corregido: " + why); m.reemplazaA = fix.id; }
  b.set(doc(collection(fs, "movimientos")), m);
  if (cierra) {
    const rest = Math.max(0, r - (t === "baja" ? 0 : kg));
    if (t !== "baja" && rest > 0) b.set(doc(collection(fs, "movimientos")), {siloId:s.codigo, tipo:"baja", kg:rest, fecha:m.fecha, motivo:"Diferencia al cierre", cierra:true, auto:true, grupo, usuario:me, creadoEn:now+1});
    b.update(doc(fs, "silos", s.codigo), {estado:"baja", fechaBaja:m.fecha, motivoBaja: t === "baja" ? m.motivo : (t === "venta" ? "Vendido" : "Consumido en " + m.destino)});
  } else if (fix && s.estado === "baja") reabrir(b, s);
  commit(b);
  $("dMov").close();
});

/* ---------- escaneo ---------- */
let stream = null, scanTimer = null;
function handleScan(text){
  const r = normCode(text);
  if (r.ok) { stopScan(); $("dScan").close(); location.hash = r.code; return true; }
  return false;
}
function stopScan(){ clearTimeout(scanTimer); stream?.getTracks().forEach(t => t.stop()); stream = null; }
$("bScan").addEventListener("click", async () => {
  $("scanErr").classList.add("hide"); $("dScan").showModal();
  try {
    stream = await navigator.mediaDevices.getUserMedia({video:{facingMode:"environment", width:{ideal:1280}}, audio:false});
    const v = $("vid"); v.srcObject = stream; await v.play();
    const cv = document.createElement("canvas"), x = cv.getContext("2d", {willReadFrequently:true});
    const tick = () => {
      if (!stream) return;
      if (v.videoWidth) {
        const k = Math.min(1, 720 / Math.max(v.videoWidth, v.videoHeight));
        cv.width = v.videoWidth * k; cv.height = v.videoHeight * k; x.drawImage(v, 0, 0, cv.width, cv.height);
        const d = x.getImageData(0, 0, cv.width, cv.height), res = jsQR(d.data, d.width, d.height, {inversionAttempts:"dontInvert"});
        if (res && !handleScan(res.data)) { $("scanErr").textContent = "Ese QR no es de un silo bolsa."; $("scanErr").classList.remove("hide"); }
      }
      scanTimer = setTimeout(tick, 150);
    };
    tick();
  } catch {
    $("scanErr").textContent = "No se pudo abrir la cámara. Dale permiso a la cámara o usá “Usar una foto”."; $("scanErr").classList.remove("hide");
  }
});
$("scanClose").addEventListener("click", () => { stopScan(); $("dScan").close(); });
$("dScan").addEventListener("close", stopScan);
$("scanFile").addEventListener("change", async () => {
  const f = $("scanFile").files[0]; if (!f) return;
  try {
    const bmp = await createImageBitmap(f); let found = null;
    for (const max of [1200, 800, 1800]) {
      const k = Math.min(1, max / Math.max(bmp.width, bmp.height)), cv = document.createElement("canvas");
      cv.width = Math.round(bmp.width*k); cv.height = Math.round(bmp.height*k);
      const x = cv.getContext("2d"); x.drawImage(bmp, 0, 0, cv.width, cv.height);
      const d = x.getImageData(0,0,cv.width,cv.height), res = jsQR(d.data, d.width, d.height, {inversionAttempts:"attemptBoth"});
      if (res) { found = res.data; break; }
    }
    if (!found || !handleScan(found)) { $("scanErr").textContent = found ? "Ese QR no es de un silo bolsa." : "No se encontró un QR en la foto. Acercate y evitá reflejos."; $("scanErr").classList.remove("hide"); }
  } catch { $("scanErr").textContent = "No se pudo leer la imagen."; $("scanErr").classList.remove("hide"); }
  $("scanFile").value = "";
});
$("bCode").addEventListener("click", () => { $("codeIn").value = ""; $("codeErr").classList.add("hide"); $("dCode").showModal(); });
$("codeCancel").addEventListener("click", () => $("dCode").close());
$("fCode").addEventListener("submit", e => {
  e.preventDefault(); const r = normCode($("codeIn").value);
  if (r.ok) { $("dCode").close(); location.hash = r.code; } else { $("codeErr").textContent = r.msg; $("codeErr").classList.remove("hide"); }
});

/* ---------- estado de conexión ---------- */
function showConn(msg, isErr){ const c = $("conn"); if (!msg) { c.className = "note hide"; return; } c.className = "note" + (isErr ? " err" : ""); c.textContent = msg; }
function showSync(){ $("sync").textContent = offline ? "Sin señal · se guarda en el teléfono" : (pend.s || pend.m) ? "Sincronizando…" : "Sincronizado"; }
addEventListener("online", () => { offline = false; showSync(); });
addEventListener("offline", () => { offline = true; showSync(); });

/* ---------- arranque ---------- */
route();
if (!firebaseConfig?.apiKey) {
  showConn("Falta configurar la base de datos (config.js). La app se puede recorrer pero no guarda datos.", true);
} else {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  fs = initializeFirestore(app, {localCache: persistentLocalCache({tabManager: persistentMultipleTabManager()})});
  let unsub = [];
  onAuthStateChanged(auth, u => {
    unsub.forEach(f => f()); unsub = [];
    if (!u) { me = null; $("login").classList.remove("hide"); $("who").textContent = ""; return; }
    me = u.email; $("login").classList.add("hide"); $("who").textContent = u.email;
    const tm = setTimeout(() => { if (!loaded) showConn("Señal débil o sin conexión: trabajás con los datos guardados en el teléfono. Lo que cargues se sube solo cuando vuelva la señal."); }, 4000);
    unsub.push(onSnapshot(collection(fs, "silos"), {includeMetadataChanges:true}, snap => {
      silos = new Map(snap.docs.map(d => [d.id, {...d.data(), codigo:d.id}]));
      pend.s = snap.metadata.hasPendingWrites;
      if (!snap.metadata.fromCache || snap.size) { loaded = true; }
      if (!snap.metadata.fromCache) { clearTimeout(tm); showConn(""); }
      showSync(); renderAll();
    }, e => showConn(e.code === "permission-denied" ? "Tu usuario no tiene acceso a los datos." : "Error de conexión con la base de datos.", true)));
    unsub.push(onSnapshot(collection(fs, "avances"), snap => { avances = {}; snap.docs.forEach(d => { const x = d.data(); const gr = {}; Object.entries(x.granos || {}).forEach(([k,v]) => { if (v) gr[k] = v; }); avances[x.campana] = gr; }); renderHome(); }, () => {}));
    unsub.push(onSnapshot(collection(fs, "lotes"), snap => { lotes = snap.docs.map(d => d.data()); lotesLoaded = true; lotesCache = snap.metadata.fromCache; renderLotes(); if (!$("v-silo").classList.contains("hide")) renderSilo(); }, () => {}));
    unsub.push(onSnapshot(collection(fs, "movimientos"), {includeMetadataChanges:true}, snap => {
      movs = snap.docs.map(d => { const m = {id:d.id, ...d.data()}; if (m.motivo === "Diferencia al cierre") m.auto = true; return m; });
      pend.m = snap.metadata.hasPendingWrites; showSync(); renderAll();
    }, () => {}));
  });
  $("fLogin").addEventListener("submit", async e => {
    e.preventDefault(); $("lErr").classList.add("hide"); $("lBtn").disabled = true;
    try { await signInWithEmailAndPassword(auth, $("lEmail").value.trim(), $("lPass").value); }
    catch (x) { $("lErr").textContent = /network/.test(x.code) ? "Sin conexión. La primera vez hay que entrar con señal." : "Email o contraseña incorrectos."; $("lErr").classList.remove("hide"); }
    finally { $("lBtn").disabled = false; }
  });
  $("lReset").addEventListener("click", async () => {
    const em = $("lEmail").value.trim(); if (!em) { $("lErr").textContent = "Escribí tu email arriba y volvé a tocar."; $("lErr").classList.remove("hide"); return; }
    try { await sendPasswordResetEmail(auth, em); $("lErr").className = "note okn"; $("lErr").textContent = "Te mandamos un email para cambiar la contraseña."; } catch { $("lErr").className = "note err"; $("lErr").textContent = "No se pudo enviar el email."; }
  });
  $("bLogout").addEventListener("click", () => signOut(auth));
}

if ("serviceWorker" in navigator) {
  // Una versión nueva se baja por detrás. Se aplica sola solo cuando no hay nada a medio cargar;
  // si no, aparece el aviso "Actualizar" y la persona elige el momento.
  const busy = () => !$("v-nuevo").classList.contains("hide") || [...document.querySelectorAll("dialog")].some(d => d.open);
  let waiting = null;
  const offer = w => { waiting = w; $("upd").classList.remove("hide"); };
  // Si la persona sale de la app sin nada a medio cargar, se aplica en ese momento.
  document.addEventListener("visibilitychange", () => { if (document.hidden && waiting && !busy()) waiting.postMessage("activar"); });
  $("bUpd").addEventListener("click", () => waiting?.postMessage("activar"));
  const had = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (had && !reloading) { reloading = true; location.reload(); } });
  navigator.serviceWorker.register("sw.js").then(reg => {
    const watch = w => w && w.addEventListener("statechange", () => { if (w.state === "installed" && navigator.serviceWorker.controller) offer(w); });
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener("updatefound", () => watch(reg.installing));
    document.addEventListener("visibilitychange", () => { if (!document.hidden) reg.update().catch(() => {}); });
  }).catch(() => {});
}
