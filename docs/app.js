import { firebaseConfig } from "./config.js";
import {
  initializeApp, getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut, sendPasswordResetEmail,
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, onSnapshot, writeBatch
} from "./vendor/firebase.js";

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const fmtKg = n => Math.round(n || 0).toLocaleString("es-AR") + " kg";
const today = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth()+1).padStart(2,"0") + "-" + String(d.getDate()).padStart(2,"0"); };
const fmtDate = s => { if (!s) return "–"; const [y,m,d] = s.slice(0,10).split("-"); return d + "/" + m + "/" + y; };
const TIPOS = {alimentacion:"Alimentación", venta:"Venta", baja:"Baja"};

let fs = null, auth = null, me = null;
let avances = {}, cosechas = [], silos = new Map(), movs = [], loaded = false, pend = {s:false, m:false}, offline = !navigator.onLine;
let puedeCargar = false, current = null, movTipo = "alimentacion", editing = null, presetCode = null, corrigiendo = null, campTouched = false;

/* ---------- códigos ---------- */
// Código pintado en el bolsón: número correlativo de 4 dígitos + "-DR" (ej. 0001-DR).
// Los silos de prueba con códigos viejos "SB-XXXXX-X" se siguen pudiendo consultar.
// La numeración vuelve a 0001 en cada campaña: el documento se identifica con campaña + número
// (ej. "2026-27_0001-DR") y en pantalla se muestra "0001-DR".
const drCode = n => String(n).padStart(4, "0") + "-DR";
const sid = (camp, n) => camp.replace("/", "-") + "_" + drCode(n);
function parseId(id){ const m = /^(\d{4})-(\d{2})_(\d+)-DR$/.exec(id || ""); return m ? {camp: m[1] + "/" + m[2], n: +m[3]} : null; }
const lbl = id => { const p = parseId(id); return p ? drCode(p.n) : id; };
const lblFull = id => { const p = parseId(id); return p ? drCode(p.n) + " · " + p.camp : id; };
const nextNum = camp => Math.max(0, ...[...silos.keys()].map(parseId).filter(p => p && p.camp === camp).map(p => p.n)) + 1;
function normCode(raw, camp){
  const t = String(raw || "").toUpperCase().trim();
  if (parseId(t)) return {ok:true, code:t};
  const m = t.match(/^0*(\d{1,6})\s*-?\s*(DR)?$/);
  if (m && +m[1] > 0 && camp) return {ok:true, code:sid(camp, +m[1])};
  return {ok:false, msg:"Escribí el número del silo bolsa, por ejemplo 0001-DR o simplemente 1."};
}
// Nombres escritos a mano (campo, lote, contratista): si ya existe uno igual salvo mayúsculas,
// acentos o espacios, se usa el que ya estaba cargado para no duplicar.
const normTxt = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
function canon(field, val){
  const v = String(val || "").replace(/\s+/g, " ").trim(); if (!v) return "";
  const hit = [...silos.values(), ...cosechas].map(s => s[field]).find(x => x && normTxt(x) === normTxt(v));
  return hit || v;
}
const uniq = list => { const seen = new Map(); list.filter(Boolean).forEach(x => { const k = normTxt(x); if (!seen.has(k)) seen.set(k, x); }); return [...seen.values()].sort((a,b) => a.localeCompare(b, "es")); };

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

const SEP = "\u0001";
const campoK = s => normTxt(s.campo || ""), loteK = s => campoK(s) + SEP + normTxt(s.lote || "");
function filtro(){
  const camp = $("fCamp").value || campanaDe(today()), fc = $("fCampo").value, fl = $("fLote").value, fe = $("fEmbol").value;
  const list = [...silos.values()].filter(s => (camp === "*" || campOf(s) === camp) && (!fc || campoK(s) === fc) && (!fl || loteK(s) === fl) && (!fe || normTxt(s.embolsador) === fe));
  const txt = (camp === "*" ? "Todas las campañas" : "Campaña " + camp) + " · " + (fc ? "Campo " + ($("fCampo").selectedOptions[0]?.text || "") : "Todos los campos") + " · " + (fl ? "Lote " + ($("fLote").selectedOptions[0]?.text || "") : "Todos los lotes") + (fe ? " · Contratista " + ($("fEmbol").selectedOptions[0]?.text || "") : "");
  return {camp, fc, fl, fe, list, txt};
}
function fillFiltros(camp){
  const inC = [...silos.values()].filter(s => camp === "*" || campOf(s) === camp);
  const sc = $("fCampo"), sl = $("fLote"), pc = sc.value, pl = sl.value;
  const campos = new Map(); inC.forEach(s => { if (!campos.has(campoK(s))) campos.set(campoK(s), s.campo || "Sin campo"); });
  const cs = [...campos].sort((x,y) => x[1].localeCompare(y[1], "es"));
  sc.innerHTML = '<option value="">Todos los campos</option>' + cs.map(([k,n]) => '<option value="' + esc(k) + '">' + esc(n) + '</option>').join("");
  sc.value = campos.has(pc) ? pc : "";
  const lotes = new Map(); inC.filter(s => !sc.value || campoK(s) === sc.value).forEach(s => { if (!lotes.has(loteK(s))) lotes.set(loteK(s), (s.lote || "Sin lote") + (sc.value ? "" : " · " + (s.campo || "Sin campo"))); });
  const ls = [...lotes].sort((x,y) => x[1].localeCompare(y[1], "es"));
  sl.innerHTML = '<option value="">Todos los lotes</option>' + ls.map(([k,n]) => '<option value="' + esc(k) + '">' + esc(n) + '</option>').join("");
  sl.value = lotes.has(pl) ? pl : "";
  const se = $("fEmbol"), pe = se.value, em = new Map(); inC.forEach(s => { const k = normTxt(s.embolsador); if (k && !em.has(k)) em.set(k, s.embolsador); });
  se.innerHTML = '<option value="">Todos los contratistas</option>' + [...em].sort((x,y) => x[1].localeCompare(y[1], "es")).map(([k,n]) => '<option value="' + esc(k) + '">' + esc(n) + '</option>').join("");
  se.value = em.has(pe) ? pe : "";
}

/* ---------- vistas ---------- */
const VIEWS = ["inicio","nuevo","silo","historial","cosecha","ayuda"];
function route(){
  const h = decodeURIComponent(location.hash.slice(1));
  let v = "inicio";
  if (VIEWS.includes(h)) v = h; else if (parseId(h)) v = "silo";
  VIEWS.forEach(x => $("v-" + x).classList.toggle("hide", x !== v));
  ["inicio","historial","cosecha","ayuda"].forEach(x => $("n-" + x).classList.toggle("on", x === v));
  if (v !== "nuevo") { editing = null; presetCode = null; }
  if (v === "nuevo" && !puedeCargar) { location.replace("#inicio"); return; }
  if (v === "silo") { current = h; renderSilo(); }
  if (v === "nuevo" && !editing) resetForm();
  if (v === "historial") renderHist();
  if (v === "cosecha") renderCos();
  window.scrollTo(0,0);
}
addEventListener("hashchange", route);

function renderHome(){
  const all = [...silos.values()];
  const cur = campanaDe(today()), camps = [...new Set([cur, ...all.map(campOf)].filter(Boolean))].sort().reverse();
  const sel = $("fCamp"), prev = sel.value || cur;
  sel.innerHTML = camps.map(c => '<option value="' + esc(c) + '">Campaña ' + esc(c) + '</option>').join("") + '<option value="*">Todas las campañas</option>';
  sel.value = camps.includes(prev) || prev === "*" ? prev : cur;
  fillFiltros(sel.value);
  const F = filtro(), camp = F.camp, inC = F.list, act = inC.filter(s => s.estado !== "baja");
  if ($("expFilt")) $("expFilt").textContent = F.txt;
  const ids = new Set(inC.map(s => s.codigo)), mv = vivos(movs).filter(m => ids.has(m.siloId));
  const kgEmb = inC.reduce((t,s) => t + (s.kgInicial||0), 0), kgStock = act.reduce((t,s) => t + restante(s), 0);
  const sum = tp => mv.filter(m => m.tipo === tp).reduce((t,m) => t + (m.kg||0), 0);
  const t = n => loaded ? Math.round(n).toLocaleString("es-AR") + " kg" : "–", c = n => loaded ? n.toLocaleString("es-AR") : "–";
  $("sAlta").textContent = c(inC.length); $("sAct").textContent = c(act.length); $("sBaja").textContent = c(inC.length - act.length);
  const tk = n => loaded ? Math.round(n).toLocaleString("es-AR") + "<small> kg</small>" : "–";
  $("sEmb").innerHTML = tk(kgEmb); $("sKg").innerHTML = tk(kgStock); $("sAli").innerHTML = tk(sum("alimentacion")); $("sVen").innerHTML = tk(sum("venta")); $("sDif").innerHTML = tk(sum("baja"));
  const g = {}; inC.forEach(s => { const x = g[s.grano] ||= {e:0, st:0}; x.e += s.kgInicial||0; if (s.estado !== "baja") x.st += restante(s); });
  const mx = Math.max(1, ...Object.values(g).map(x => x.e));
  const nb = {}; act.forEach(s => nb[s.grano] = (nb[s.grano] || 0) + 1);
  $("stkSub").textContent = F.fc || F.fl || F.fe ? "· " + [F.fc && $("fCampo").selectedOptions[0]?.text, F.fl && $("fLote").selectedOptions[0]?.text, F.fe && $("fEmbol").selectedOptions[0]?.text].filter(Boolean).join(" · ") : "";
  const gs = Object.entries(g).filter(([,x]) => x.e > 0).sort((p,q) => q[1].st - p[1].st);
  const stT = gs.reduce((t,[,x]) => t + x.st, 0);
  $("stockGrain").innerHTML = !loaded ? "" : gs.length ? gs.map(([k,x]) => '<div class="gr"><div class="bar"><span>' + esc(k) + '</span><span class="dual"><i style="width:' + (x.e/mx*100).toFixed(1) + '%"></i><b style="width:' + (x.st/mx*100).toFixed(1) + '%"></b></span><span class="tn">' + t(x.st) + '</span></div>'
      + '<div class="av">' + (nb[k] || 0) + (nb[k] === 1 ? " bolsa activa" : " bolsas activas") + ' · Embolsado ' + t(x.e) + '</div></div>').join("")
      + (gs.length > 1 ? '<div class="gr"><div class="bar"><span><b>Total</b></span><span></span><span class="tn">' + t(stT) + '</span></div></div>' : "")
    : '<p style="margin:0;opacity:.8">Sin silo bolsas con este filtro.</p>';
  $("avBox").classList.toggle("hide", camp === "*");
  $("avSub").textContent = F.fc || F.fl || F.fe ? "· toda la campaña" : "";
  const av = camp !== "*" ? (avances[camp] || {}) : {};
  const ga = {}; all.filter(s => campOf(s) === camp).forEach(s => (ga[s.grano] ||= {e:0}).e += s.kgInicial || 0);
  Object.keys(av).forEach(k => ga[k] ||= {e:0});
  Object.keys(cosHasDe(camp)).forEach(k => ga[k] ||= {e:0});
  const ch = cosHasDe(camp);
  const ha = n => n.toLocaleString("es-AR", {maximumFractionDigits:1}) + " Ha";
  $("byGrain").innerHTML = camp === "*" ? "" : Object.entries(ga).sort((a,b) => b[1].e - a[1].e).map(([k,x]) => {
    const a2 = av[k], has = a2?.has || 0, hc = Math.min(has, ch[k] != null ? ch[k] : (a2?.hasCos ?? (has * (a2?.pct || 0) / 100))), pct = has ? hc / has * 100 : 0;
    const pf = n => n.toLocaleString("es-AR", {maximumFractionDigits:1}) + "%";
    return '<div class="gr"><div class="bar"><span>' + esc(k) + '</span><span class="dual"><b style="width:' + pct.toFixed(1) + '%"></b></span><span class="pct">' + (has ? pf(pct) : "–") + '</span></div>'
      + '<div class="av">' + (has ? ha(hc) + ' de ' + ha(has) + ' cosechadas · Faltan <b>' + ha(has - hc) + '</b>' : 'Sin hectáreas cargadas')
      + ' <button class="link w" type="button" data-av="' + esc(k) + '">' + (has ? "Editar" : "Cargar") + '</button></div></div>';
  }).join("") || (loaded && camp !== "*" ? '<p style="margin:0;opacity:.8">Sin hectáreas cargadas en esta campaña.</p>' : "");
  if (camp !== "*" && loaded) $("byGrain").insertAdjacentHTML("beforeend", '<button class="link w" type="button" data-av="" style="justify-self:start">+ Cargar hectáreas de otro grano</button>');
  $("byGrain").querySelectorAll("[data-av]").forEach(b => b.addEventListener("click", () => openAvance(camp, b.dataset.av)));
  const q = $("q").value.trim().toLowerCase(), fe = $("fEst").value;
  const rows = inC.filter(s => (!fe || (s.estado||"activo") === fe) && (!q || [s.codigo,s.grano,s.campo,s.lote,s.embolsador].join(" ").toLowerCase().includes(q)))
    .sort((a,b) => (b.fechaEmbolsado||"").localeCompare(a.fechaEmbolsado||""));
  $("list").innerHTML = !loaded ? '<p class="mut">Cargando…</p>' : rows.length ? rows.map(s => {
    const r = restante(s);
    return '<div class="itemW"><a class="item" href="#' + esc(s.codigo) + '"><span class="tag' + (s.estado === "baja" ? " baja" : "") + '">' + esc(s.grano) + '</span><div><div class="code">' + esc(lbl(s.codigo)) + (camp === "*" ? ' <span class="mut" style="font:400 13px Inter,sans-serif">' + esc(campOf(s)) + '</span>' : '') + '</div><div class="mut">' + esc([s.campo, s.lote].filter(Boolean).join(" · ") || "Sin campo") + ' · ' + fmtDate(s.fechaEmbolsado) + '</div></div><div style="text-align:right"><b>' + (s.estado === "baja" ? "Baja" : fmtKg(r)) + '</b><div class="mut">de ' + fmtKg(s.kgInicial) + '</div></div></a><div class="row w itemA"><button class="link2" type="button" data-se="' + esc(s.codigo) + '">Editar</button><button class="link2 red" type="button" data-sd="' + esc(s.codigo) + '">Eliminar</button></div></div>';
  }).join("") : '<p class="mut">' + (all.length ? "No hay silo bolsas con ese filtro." : "Todavía no hay silo bolsas cargados. Tocá “Alta” para cargar el primero.") + '</p>';
  $("list").querySelectorAll("[data-se]").forEach(b => b.addEventListener("click", () => { const s = silos.get(b.dataset.se); if (s) startEdit(s); }));
  $("list").querySelectorAll("[data-sd]").forEach(b => b.addEventListener("click", () => { const s = silos.get(b.dataset.sd); if (s) delSilo(s); }));
  fillLists();
}
$("fCamp").addEventListener("change", renderHome);
$("fCampo").addEventListener("change", () => { $("fLote").value = ""; renderHome(); });
$("fLote").addEventListener("change", renderHome);
$("fEmbol").addEventListener("change", renderHome);
function fillLists(){
  const all = [...silos.values()], opt = l => l.map(n => '<option value="' + esc(n) + '">').join("");
  $("embolList").innerHTML = opt(uniq(all.map(s => s.embolsador)));
  const both = [...all, ...cosechas];
  $("campoList").innerHTML = opt(uniq(both.map(s => s.campo)));
  const cp = normTxt($("campo").value), cp2 = normTxt($("cosCampo").value);
  $("loteList").innerHTML = opt(uniq(both.filter(s => !cp || normTxt(s.campo) === cp).map(s => s.lote)));
  $("cosLoteList").innerHTML = opt(uniq(both.filter(s => !cp2 || normTxt(s.campo) === cp2).map(s => s.lote)));
}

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
  $("avHas").value = cur?.has ?? ""; $("avCos").value = cur?.hasCos ?? (cur?.has && cur?.pct != null ? Math.round(cur.has * cur.pct) / 100 : "");
  const ch = cosHasDe(avCtx.camp)[grano];
  $("avCos").disabled = ch != null; if (ch != null) $("avCos").value = ch;
  $("avInfo").textContent = (ch != null ? "Las hectáreas cosechadas salen de lo cargado en la pestaña Cosecha. " : "") + (cur?.por ? "Última carga: " + cur.por + (cur.en ? " el " + new Date(cur.en).toLocaleDateString("es-AR") : "") : "");
}
$("avGrano").addEventListener("change", () => fillAv($("avGrano").value));
$("avCancel").addEventListener("click", () => $("dAv").close());
$("avBorrar").addEventListener("click", () => {
  const grano = $("avGrano").value; if (!grano || !avances[avCtx.camp]?.[grano]) { $("dAv").close(); return; }
  if (!confirm("¿Eliminar las hectáreas cargadas de " + grano + " en la campaña " + avCtx.camp + "?")) return;
  const b = writeBatch(fs); b.set(doc(fs, "avances", campId(avCtx.camp)), {campana:avCtx.camp, granos:{[grano]: null}}, {merge:true}); commit(b); $("dAv").close();
});
$("bWipe").addEventListener("click", () => {
  const n = silos.size, nm = movs.length, nc = cosechas.length;
  if (prompt("Se van a eliminar " + n + " silo bolsas, " + nm + " movimientos y " + nc + " registros de cosecha, más las hectáreas cargadas. No se puede deshacer.\n\nPara confirmar escribí BORRAR") !== "BORRAR") return;
  borrarDocs([...[...silos.keys()].map(id => ["silos", id]), ...movs.map(m => ["movimientos", m.id]), ...cosechas.map(x => ["cosechas", x.id]), ...Object.keys(avances).map(c => ["avances", campId(c)])]);
  location.hash = "inicio";
});
$("fAv").addEventListener("submit", e => {
  e.preventDefault();
  const num = id => $(id).value === "" ? null : +String($(id).value).replace(",", "."), err = m => { $("avErr").textContent = m; $("avErr").classList.remove("hide"); };
  const grano = $("avGrano").value, has = num("avHas"), hasCos = num("avCos") ?? 0;
  if (!grano) return err("Elegí el grano.");
  if (has !== null && !(has > 0)) return err("Las hectáreas sembradas tienen que ser mayores a 0.");
  if (!(hasCos >= 0)) return err("Las hectáreas cosechadas no pueden ser negativas.");
  if (has !== null && hasCos > has) return err("Las hectáreas cosechadas no pueden superar a las sembradas.");
  const b = writeBatch(fs);
  b.set(doc(fs, "avances", campId(avCtx.camp)), {campana:avCtx.camp, granos:{[grano]: has === null ? null : {has, hasCos, pct:null, rinde:null, por:me, en:Date.now()}}}, {merge:true});
  commit(b); $("dAv").close();
});

/* ---------- cosecha (registros por campo, lote y grano) ---------- */
function cosHasDe(camp){ const o = {}; cosechas.filter(x => x.campana === camp).forEach(x => o[x.grano] = (o[x.grano] || 0) + (x.has || 0)); return o; }
let cosEdit = null;
const fmtHa = n => (n || 0).toLocaleString("es-AR", {maximumFractionDigits:1}) + " Ha";
function renderCos(){
  const cur = campanaDe(today()), sel = $("cosCamp"), prev = sel.value || cur;
  const camps = [...new Set([cur, ...cosechas.map(x => x.campana), ...[...silos.values()].map(campOf)].filter(Boolean))].sort().reverse();
  sel.innerHTML = camps.map(x => '<option value="' + esc(x) + '">Campaña ' + esc(x) + '</option>').join(""); sel.value = camps.includes(prev) ? prev : cur;
  const camp = sel.value, list = cosechas.filter(x => x.campana === camp);
  if (!cosEdit && !$("cosFecha").value) $("cosFecha").value = today();
  const tg = {}; list.forEach(x => { const t = tg[x.grano] ||= {has:0, kg:0}; t.has += x.has || 0; t.kg += x.kg || 0; });
  const ks = Object.keys(tg).sort((p,q) => p.localeCompare(q, "es"));
  $("cosTot").innerHTML = ks.length ? '<div class="cosT"><span class="h">Grano</span><span class="h">Ha cosechadas</span><span class="h">Kg obtenidos</span>' + ks.map(k => '<b>' + esc(k) + '</b><span>' + fmtHa(tg[k].has) + '</span><span>' + fmtKg(tg[k].kg) + '</span>').join("") + '</div>' : '<p class="mut">Todavía no hay cosecha cargada en esta campaña.</p>';
  const cm = new Map();
  list.forEach(x => { const ck = normTxt(x.campo), lk = normTxt(x.lote);
    if (!cm.has(ck)) cm.set(ck, {n:x.campo, lotes:new Map()}); const c2 = cm.get(ck);
    if (!c2.lotes.has(lk)) c2.lotes.set(lk, {n:x.lote, items:[]}); c2.lotes.get(lk).items.push(x); });
  const byN = (p,q) => p.n.localeCompare(q.n, "es");
  $("cosList").innerHTML = [...cm.values()].sort(byN).map(c2 => '<div class="cosG"><h3 style="font-size:18px">' + esc(c2.n) + '</h3>' + [...c2.lotes.values()].sort(byN).map(l =>
    '<div style="margin-top:6px"><b>' + esc(l.n) + '</b>' + l.items.sort((p,q) => (p.fecha||"").localeCompare(q.fecha||"")).map(x =>
      '<div class="cosR"><span>' + esc(x.grano) + ' · ' + fmtDate(x.fecha) + '<br><span class="mut">' + fmtHa(x.has) + ' · ' + fmtKg(x.kg) + '</span></span><span class="w" style="text-align:right"><button class="link" type="button" data-ce="' + esc(x.id) + '">Corregir</button><br><button class="link" type="button" data-cd="' + esc(x.id) + '">Eliminar</button></span></div>').join("") + '</div>').join("") + '</div>').join("")
    || '<p class="mut">Sin registros.</p>';
  $("cosList").querySelectorAll("[data-ce]").forEach(b => b.addEventListener("click", () => cosStartEdit(b.dataset.ce)));
  $("cosList").querySelectorAll("[data-cd]").forEach(b => b.addEventListener("click", () => {
    const x = cosechas.find(y => y.id === b.dataset.cd); if (!x) return;
    if (!confirm("¿Eliminar la cosecha de " + x.grano + " en " + x.campo + " · " + x.lote + " (" + fmtHa(x.has) + ", " + fmtKg(x.kg) + ")?")) return;
    const bt = writeBatch(fs); bt.delete(doc(fs, "cosechas", x.id)); commit(bt); if (cosEdit === x.id) cosReset();
  }));
  fillLists();
}
function cosReset(){ cosEdit = null; $("fCos").reset(); $("cosFecha").value = today(); $("cosErr").classList.add("hide"); $("cosTitle").textContent = "Cargar cosecha"; $("cosSave").textContent = "Guardar cosecha"; $("cosCancel").classList.add("hide"); }
function cosStartEdit(id){
  const x = cosechas.find(y => y.id === id); if (!x) return; cosEdit = id;
  $("cosCampo").value = x.campo || ""; $("cosLote").value = x.lote || ""; $("cosGrano").value = x.grano || ""; $("cosFecha").value = x.fecha || ""; $("cosHas").value = x.has ?? ""; $("cosKg").value = x.kg ?? "";
  $("cosTitle").textContent = "Corregir cosecha"; $("cosSave").textContent = "Guardar cambios"; $("cosCancel").classList.remove("hide"); $("cosErr").classList.add("hide");
  $("fCos").scrollIntoView({behavior:"smooth", block:"start"});
}
$("cosCamp").addEventListener("change", renderCos);
$("cosCancel").addEventListener("click", cosReset);
$("cosCampo").addEventListener("input", fillLists);
$("fCos").addEventListener("submit", e => {
  e.preventDefault();
  const err = m => { $("cosErr").textContent = m; $("cosErr").classList.remove("hide"); }, num = id => $(id).value === "" ? null : +String($(id).value).replace(",", ".");
  const campo = canon("campo", $("cosCampo").value), lote = canon("lote", $("cosLote").value), grano = $("cosGrano").value, fecha = $("cosFecha").value, has = num("cosHas"), kg = num("cosKg");
  if (!campo || !lote) return err("Completá el campo y el lote.");
  if (!grano) return err("Elegí el grano.");
  if (!fecha) return err("Poné la fecha de cosecha.");
  if (!(has > 0)) return err("Las hectáreas cosechadas tienen que ser mayores a 0.");
  if (!(kg >= 0)) return err("Poné los kg obtenidos.");
  const campana = $("cosCamp").value || campanaDe(fecha);
  const data = {campana, campo, lote, grano, fecha, has, kg, por:me, en:Date.now()};
  const bt = writeBatch(fs);
  if (cosEdit) bt.set(doc(fs, "cosechas", cosEdit), data, {merge:true}); else bt.set(doc(collection(fs, "cosechas")), {...data, creadoPor:me, creadoEn:Date.now()});
  commit(bt); cosReset();
});

const movActs = m => '<p class="movA w">' + (!m.anulado && !m.auto ? '<button class="ghost" type="button" data-fix="' + esc(m.id) + '" style="min-height:38px;padding:6px 12px;font-size:14px">Editar</button>' : "")
  + '<button class="dang" type="button" data-del="' + esc(m.id) + '" style="min-height:38px;padding:6px 12px;font-size:14px">Eliminar</button></p>';
function bindMovActs(el){
  el.querySelectorAll("[data-fix]").forEach(b => b.addEventListener("click", () => { const m = movs.find(x => x.id === b.dataset.fix); if (!m || !silos.get(m.siloId)) return; current = m.siloId; openMov(null, m); }));
  el.querySelectorAll("[data-del]").forEach(b => b.addEventListener("click", () => { const m = movs.find(x => x.id === b.dataset.del); if (m) delMov(m); }));
}
// Elimina un movimiento (y la diferencia automática que generó al cerrar). Si había cerrado la bolsa, la reabre.
function delMov(m){
  const s = silos.get(m.siloId);
  if (!confirm("¿Eliminar este movimiento de " + lblFull(m.siloId) + "? No queda registro. No se puede deshacer.")) return false;
  const b = writeBatch(fs); b.delete(doc(fs, "movimientos", m.id));
  if (!m.auto) movs.filter(x => x.auto && x.siloId === m.siloId && x.id !== m.id && (m.grupo ? x.grupo === m.grupo : x.creadoEn === (m.creadoEn||0) + 1)).forEach(x => b.delete(doc(fs, "movimientos", x.id)));
  const cerraba = (m.cierra || m.tipo === "baja") && !m.anulado;
  const quedaCierre = movs.some(x => x.siloId === m.siloId && x.id !== m.id && !x.anulado && !x.auto && (x.cierra || x.tipo === "baja") && !(m.grupo && x.grupo === m.grupo));
  if (s && s.estado === "baja" && cerraba && !m.auto && !quedaCierre) reabrir(b, s);
  commit(b); return true;
}
function delSilo(s){
  const ms = movs.filter(m => m.siloId === s.codigo);
  if (!confirm("¿Eliminar el silo bolsa " + lblFull(s.codigo) + (ms.length ? " y sus " + ms.length + " movimientos" : "") + "? No se puede deshacer.")) return false;
  borrarDocs([["silos", s.codigo], ...ms.map(m => ["movimientos", m.id])]); return true;
}
function movHtml(m, withSilo){
  if (m.anulado) return '<div class="anul"><div class="row" style="justify-content:space-between"><s>' + TIPOS[m.tipo] + (m.tipo !== "baja" ? " · " + fmtKg(m.kg) : "") + '</s><span class="mut">' + fmtDate(m.fecha) + '</span></div><div class="mut">Anulado' + (m.anuladoPor ? " por " + esc(m.anuladoPor) : "") + (m.motivoAnulacion ? ": " + esc(m.motivoAnulacion) : "") + '</div>' + (withSilo ? '<div class="mut"><a href="#' + esc(m.siloId) + '">' + esc(lblFull(m.siloId)) + '</a></div>' : "") + movActs(m) + '</div>';
  const det = m.tipo === "alimentacion" ? esc(m.destino) + (m.destinoDetalle ? " · " + esc(m.destinoDetalle) : "")
    : m.tipo === "venta" ? esc(m.comprador || "Comprador sin dato") + (m.cartaPorte ? " · CP " + esc(m.cartaPorte) : "") + (m.precio ? " · " + esc(m.precio) : "")
    : esc(m.motivo) + (m.kg ? " · diferencia " + fmtKg(m.kg) : "");
  return '<div class="' + (m.tipo === "baja" ? "b" : "") + '"><div class="row" style="justify-content:space-between"><b>' + TIPOS[m.tipo] + (m.tipo !== "baja" ? " · " + fmtKg(m.kg) : "") + '</b><span class="mut">' + fmtDate(m.fecha) + '</span></div>'
    + '<div>' + det + (m.cierra && m.tipo !== "baja" ? " · <b>cierra la bolsa</b>" : "") + '</div>'
    + (withSilo ? '<div class="mut"><a href="#' + esc(m.siloId) + '">' + esc(lblFull(m.siloId)) + '</a></div>' : "")
    + (m.obs ? '<div class="mut">' + esc(m.obs) + '</div>' : "")
    + (m.usuario ? '<div class="mut">Cargó: ' + esc(m.usuario) + (m.reemplazaA ? " · corrección" : "") + '</div>' : "")
    + movActs(m) + '</div>';
}

function renderSilo(){
  const el = $("v-silo"); if (!current) return;
  const s = silos.get(current);
  if (!s) {
    const canAlta = !!parseId(current);
    el.innerHTML = !loaded ? '<p class="mut">Cargando ' + esc(lblFull(current)) + '…</p>'
      : '<div class="card"><h2>No hay ningún silo bolsa ' + esc(lblFull(current)) + '</h2><p class="mut">' + (canAlta ? "Ese número todavía no fue cargado en esa campaña." : "Revisá el código.") + '</p><div class="row">' + (canAlta ? '<button class="pri w" id="bClaim" type="button">Dar de alta el ' + esc(lbl(current)) + '</button>' : '') + '<a class="btn ghost" href="#inicio">Volver</a></div></div>';
    $("bClaim")?.addEventListener("click", () => { presetCode = current; location.hash = "nuevo"; resetForm(); });
    return;
  }
  const r = restante(s), pct = s.kgInicial ? r / s.kgInicial * 100 : 0, list = movsOf(s.codigo), baja = s.estado === "baja", c = s.calidad || {};
  el.innerHTML = '<div class="hero"><div class="row" style="justify-content:space-between"><span class="tag' + (baja ? " baja" : "") + '" style="' + (baja ? "" : "background:var(--wheat);color:var(--wheatInk)") + '">' + (baja ? "Dado de baja" : "Activo") + '</span><a href="#inicio" class="btn sec" style="min-height:40px">← Inicio</a></div>'
    + '<div><div class="code" style="font-size:clamp(26px,7vw,38px)">' + esc(lbl(s.codigo)) + '</div><div style="opacity:.85">Campaña ' + esc(campOf(s)) + ' · ' + esc(s.grano) + ' · ' + esc([s.campo, s.lote].filter(Boolean).join(" · ") || "Sin campo") + '</div></div>'
    + '<div><div class="big" style="color:var(--wheat)">' + fmtKg(r) + '</div><div style="opacity:.85">quedan de ' + fmtKg(s.kgInicial) + ' embolsados</div><div class="meter" style="margin-top:8px;background:rgba(255,255,255,.2)"><i style="width:' + pct.toFixed(1) + '%;background:var(--wheat)"></i></div></div>'
    + (baja ? '' : '<div class="acts w"><button class="pri" data-mov="alimentacion" type="button">Extraer para alimentación</button><button class="sec" data-mov="venta" type="button">Registrar venta</button><button class="sec" data-mov="baja" type="button">Dar de baja</button></div>')
    + '</div>'
    + '<div class="card"><h3>Datos del embolsado</h3><div class="kv" style="margin-top:10px">'
    + '<div><span>Fecha de embolsado</span><b>' + fmtDate(s.fechaEmbolsado) + '</b></div>'
    + '<div><span>Embolsó</span><b>' + esc(s.embolsador || "–") + '</b></div>'
    + '<div><span>Ubicación</span><b>' + (typeof s.lat === "number" ? '<a href="' + mapsUrl(s) + '" target="_blank" rel="noopener">Ver en mapa / cómo llegar</a><div class="mut">' + s.lat.toFixed(5) + ', ' + s.lng.toFixed(5) + '</div>' : "Sin coordenadas") + '</b></div>'
    + '<div><span>Campaña</span><b>' + esc(campOf(s) || "–") + '</b></div>'
    + '<div><span>Campo</span><b>' + esc(s.campo || "–") + '</b></div>'
    + '<div><span>Lote</span><b>' + esc(s.lote || "–") + '</b></div>'
    + '</div><h3 style="margin-top:16px">Calidad</h3><div class="kv" style="margin-top:10px">'
    + '<div><span>Humedad</span><b>' + (c.humedad != null ? esc(c.humedad) + " %" : "–") + '</b></div>'
    + '<div><span>Grado</span><b>' + esc(c.grado || "–") + '</b></div>'
    + '<div><span>Proteína</span><b>' + (c.proteina != null ? esc(c.proteina) + " %" : "–") + '</b></div>'
    + '<div><span>Daño / extraños</span><b>' + (c.dano != null ? esc(c.dano) + " %" : "–") + '</b></div>'
    + '</div>' + (c.obs ? '<p>' + esc(c.obs) + '</p>' : "")
    + '<p class="mut">Registrado' + (s.creadoPor ? " por " + esc(s.creadoPor) : "") + (s.creadoEn ? " el " + new Date(s.creadoEn).toLocaleDateString("es-AR") : "") + (baja && s.fechaBaja ? ' · baja el ' + fmtDate(s.fechaBaja) + ' (' + esc(s.motivoBaja || "") + ')' : "") + '</p>'
    + '<div class="row"><button class="ghost w" id="bEdit" type="button">Corregir datos</button><button class="dang w" id="bDelS" type="button">Eliminar silo bolsa</button></div></div>'
    + '<div class="card"><h3>Movimientos</h3><div class="hist">' + (list.length ? list.map(m => movHtml(m)).join("") : '<p class="mut">Sin movimientos todavía.</p>') + '</div></div>'
  el.querySelectorAll("[data-mov]").forEach(b => b.addEventListener("click", () => openMov(b.dataset.mov)));
  bindMovActs(el);
  $("bEdit").addEventListener("click", () => startEdit(s));
  $("bDelS").addEventListener("click", () => { if (delSilo(s)) location.hash = "inicio"; });
}
// Borra documentos en tandas (Firestore admite hasta 500 operaciones por tanda).
function borrarDocs(refs){
  for (let i = 0; i < refs.length; i += 400) { const b = writeBatch(fs); refs.slice(i, i + 400).forEach(([c, id]) => b.delete(doc(fs, c, id))); commit(b); }
}


function renderHist(){
  const t = $("fTipo").value, list = movs.filter(m => !t || m.tipo === t).sort((a,b) => (b.fecha||"").localeCompare(a.fecha||"") || (b.creadoEn||0)-(a.creadoEn||0));
  $("histSum").textContent = vivos(list).length + " movimientos · " + fmtKg(vivos(list).filter(m => m.tipo !== "baja").reduce((a,m) => a + (m.kg||0), 0)) + " egresados";
  $("histAll").innerHTML = list.length ? list.map(m => movHtml(m, true)).join("") : '<p class="mut">Sin movimientos.</p>';
  bindMovActs($("histAll"));
}
$("fTipo").addEventListener("change", renderHist);
$("q").addEventListener("input", renderHome);
$("fEst").addEventListener("change", renderHome);
function renderAll(){ if (!$("v-cosecha").classList.contains("hide")) renderCos(); renderHome(); if (!$("v-silo").classList.contains("hide")) renderSilo(); if (!$("v-historial").classList.contains("hide")) renderHist(); }

/* ---------- exportar a planilla ---------- */
function csv(rows){
  const cell = v => { if (v == null) return ""; if (typeof v === "number") return String(v).replace(".", ","); let t = String(v); if (/^[=+\-@]/.test(t)) t = "'" + t; return /[;"\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  return "\ufeff" + rows.map(r => r.map(cell).join(";")).join("\r\n");
}
async function saveFile(text, name, type = "text/csv"){
  const blob = text instanceof Blob ? text : new Blob([text], {type: type + ";charset=utf-8"}), file = new File([blob], name, {type});
  if (navigator.canShare?.({files:[file]})) { try { await navigator.share({files:[file], title:name}); return; } catch (e) { if (e.name === "AbortError") return; } }
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function grupos(list){
  // campo → lote → filas, ordenado por nombre
  const cm = new Map();
  list.forEach(x => { const s = x.s;
    const ck = campoK(s), lk = loteK(s);
    if (!cm.has(ck)) cm.set(ck, {n: s.campo || "Sin campo", lotes: new Map()});
    const c = cm.get(ck); if (!c.lotes.has(lk)) c.lotes.set(lk, {n: s.lote || "Sin lote", items: []});
    c.lotes.get(lk).items.push(x); });
  const byN = (p,q) => p.n.localeCompare(q.n, "es");
  return [...cm.values()].sort(byN).map(c => ({n: c.n, lotes: [...c.lotes.values()].sort(byN)}));
}
function reporte(F, head, rowOf, kgCols, items, sumOf){
  // kgCols: índices de columnas con kg; sumOf(item) → array de kg en ese orden
  const W = head.length, rows = [[F.txt + " · Exportado " + fmtDate(today())], [], head];
  const blank = () => Array(W).fill(""), gi = head.indexOf("Grano");
  const add = (acc, it) => { const k = it.s.grano || "Sin grano", v = sumOf(it), a2 = acc[k] ||= kgCols.map(() => 0); v.forEach((n,i) => a2[i] += n || 0); };
  const subRows = (label, acc) => {
    const ks = Object.keys(acc).sort((p,q) => p.localeCompare(q, "es"));
    ks.forEach(k => { const r = blank(); r[0] = label; r[gi] = k; kgCols.forEach((ci,i) => r[ci] = acc[k][i]); rows.push(r); });
    if (ks.length > 1 && /^TOTAL/.test(label)) { const r = blank(); r[0] = "TOTAL GENERAL (todos los granos)"; kgCols.forEach((ci,i) => r[ci] = ks.reduce((t,k) => t + acc[k][i], 0)); rows.push(r); }
  };
  const tot = {};
  grupos(items).forEach(c => {
    const accC = {};
    c.lotes.forEach(l => {
      const accL = {};
      l.items.forEach(it => { rows.push(rowOf(it)); add(accL, it); add(accC, it); add(tot, it); });
      subRows("Subtotal lote " + l.n + " (" + c.n + ")", accL);
    });
    subRows("SUBTOTAL CAMPO " + c.n.toUpperCase(), accC); rows.push([]);
  });
  if (items.length) subRows("TOTAL", tot); else rows.push(["Sin datos con este filtro."]);
  return rows;
}
const fileTag = F => (F.camp === "*" ? "todas" : F.camp.replace("/", "-")) + (F.fc || F.fl || F.fe ? "-filtrado" : "");
/* ---------- informes en PDF ---------- */
const loadScript = src => new Promise((ok, ko) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => ko(new Error("No se pudo cargar " + src)); document.head.appendChild(s); });
async function loadPdf(){
  if (!window.jspdf) await loadScript("vendor/jspdf.umd.min.js");
  if (!window.autoTable) await loadScript("vendor/jspdf.plugin.autotable.min.js");
}
let logoData = null;
async function logo(){
  if (logoData) return logoData;
  try {
    const img = new Image(); img.src = "icons/logo.png"; await img.decode();
    const cv = document.createElement("canvas"); cv.width = 400; cv.height = Math.round(400 * img.naturalHeight / img.naturalWidth);
    const cx = cv.getContext("2d"); cx.fillStyle = "#fff"; cx.fillRect(0, 0, cv.width, cv.height); cx.drawImage(img, 0, 0, cv.width, cv.height);
    logoData = cv.toDataURL("image/jpeg", 0.85);
  } catch { logoData = ""; }
  return logoData;
}
const nKg = n => Math.round(n || 0).toLocaleString("es-AR");
const C = {verde:[31,74,48], banda:[220,232,214], sub:[243,241,232], subC:[228,236,221], tot:[246,231,193], linea:[214,210,196], texto:[20,35,26]};
// cols: [{h, w, a}] — las columnas de kg van al final. groups: grupos(items). rowOf(it) → celdas sin kg; sumOf(it) → kg.
async function informePdf({titulo, F, cols, kgCols, unidad, items, rowOf, sumOf, nota, archivo}){
  await loadPdf();
  const {jsPDF} = window.jspdf, pdf = new jsPDF({orientation:"landscape", unit:"mm", format:"a4"});
  const W = pdf.internal.pageSize.getWidth(), M = 12, N = cols.length + kgCols.length, nk = kgCols.length;
  pdf.setFillColor(...C.verde); pdf.rect(0, 0, W, 5, "F");
  const lg = await logo(); if (lg) pdf.addImage(lg, "JPEG", M, 9, 23.5, 14);
  const tx = lg ? M + 28 : M;
  pdf.setTextColor(...C.texto); pdf.setFont("helvetica", "bold"); pdf.setFontSize(17); pdf.text(titulo, tx, 15);
  pdf.setFont("helvetica", "normal"); pdf.setFontSize(9.5);
  pdf.text("Antiguas Estancias Don Roberto S.A.", tx, 20.5);
  pdf.text("Emitido el " + fmtDate(today()) + " por " + (me || ""), W - M, 15, {align:"right"});
  pdf.text("Filtros: " + F.txt.split(" · ").join("   |   "), M, 29);
  pdf.setFont("helvetica", "bold"); pdf.setFontSize(11); pdf.text("Detalle por campo y lote", M, 37);
  const body = [], fmtRow = (label, kgs, fill) => [{content:label, colSpan:N - nk, styles:{fontStyle:"bold", fillColor:fill}}, ...kgs.map(v => ({content:nKg(v), styles:{fontStyle:"bold", fillColor:fill, halign:"right"}}))];
  const add = (acc, it) => { const k = it.s.grano || "Sin grano", v = sumOf(it), a2 = acc[k] ||= kgCols.map(() => 0); v.forEach((n,i) => a2[i] += n || 0); };
  const subs = (label, acc, fill) => Object.keys(acc).sort((p,q) => p.localeCompare(q, "es")).forEach(k => body.push(fmtRow(label + " · " + k, acc[k], fill)));
  const tot = {};
  const gs = grupos(items);
  gs.forEach(c => {
    const accC = {};
    c.lotes.forEach(l => {
      body.push([{content:c.n + "  ·  " + l.n + "   —   " + l.items.length + " " + (l.items.length === 1 ? unidad[0] : unidad[1]), colSpan:N, styles:{fontStyle:"bold", fillColor:C.banda}}]);
      const accL = {};
      l.items.forEach(it => { body.push([...rowOf(it), ...sumOf(it).map(v => ({content:v ? nKg(v) : "–", styles:{halign:"right"}}))]); add(accL, it); add(accC, it); add(tot, it); });
      subs("Subtotal " + l.n, accL, C.sub);
    });
    if (gs.length > 1 || c.lotes.length > 1) subs("Subtotal campo " + c.n, accC, C.subC);
  });
  if (!items.length) body.push([{content:"Sin datos con este filtro.", colSpan:N}]);
  else {
    const ks = Object.keys(tot).sort((p,q) => p.localeCompare(q, "es"));
    ks.forEach(k => body.push(fmtRow("Total " + k, tot[k], C.tot)));
    if (ks.length > 1) body.push(fmtRow("Total general (todos los granos)", kgCols.map((_, i) => ks.reduce((t,k) => t + tot[k][i], 0)), C.tot));
  }
  const colStyles = {}; [...cols, ...kgCols].forEach((c2, i) => colStyles[i] = {cellWidth: c2.w || "auto", halign: c2.a || (i >= cols.length ? "right" : "left")});
  window.autoTable(pdf, {
    startY:40, margin:{left:M, right:M, top:14, bottom:14}, theme:"grid",
    head:[[...cols, ...kgCols].map((c2, i) => ({content:c2.h, styles:{halign: i >= cols.length ? "right" : (c2.a || "left")}}))],
    body, columnStyles:colStyles,
    styles:{font:"helvetica", fontSize:8.5, cellPadding:1.8, textColor:C.texto, lineColor:C.linea, lineWidth:0.15, overflow:"linebreak"},
    headStyles:{fillColor:C.verde, textColor:255, fontStyle:"bold", lineColor:C.verde},
    showHead:"everyPage", rowPageBreak:"avoid"
  });
  let y = pdf.lastAutoTable.finalY + 6;
  if (nota) { const lines = pdf.splitTextToSize(nota, W - 2 * M); if (y + lines.length * 4 > pdf.internal.pageSize.getHeight() - 14) { pdf.addPage(); y = 16; } pdf.setFont("helvetica", "italic"); pdf.setFontSize(8); pdf.setTextColor(90, 105, 95); pdf.text(lines, M, y); }
  const n = pdf.getNumberOfPages(), H = pdf.internal.pageSize.getHeight();
  for (let i = 1; i <= n; i++) { pdf.setPage(i); pdf.setFont("helvetica", "normal"); pdf.setFontSize(8); pdf.setTextColor(110, 120, 112); pdf.text("Página " + i + " de " + n, W - M, H - 7, {align:"right"}); pdf.text(titulo + " · " + fmtDate(today()), M, H - 7); }
  await saveFile(pdf.output("blob"), archivo, "application/pdf");
}
async function conPdf(btn, fn){
  const t = btn.textContent; btn.disabled = true; btn.textContent = "Generando…"; $("pdfErr").classList.add("hide");
  try { await fn(); } catch (e) { console.error(e); $("pdfErr").textContent = "No se pudo generar el PDF. Si estás sin señal, abrí la app una vez con conexión y volvé a intentar."; $("pdfErr").classList.remove("hide"); }
  btn.disabled = false; btn.textContent = t;
}
const silosItems = F => F.list.map(s => ({s})).sort((p,q) => (parseId(p.s.codigo)?.n || 0) - (parseId(q.s.codigo)?.n || 0) || campOf(p.s).localeCompare(campOf(q.s)));
const movKgs = m => { const k = m.kg || 0; return [m.tipo === "alimentacion" ? k : 0, m.tipo === "venta" ? k : 0, m.tipo === "baja" ? k : 0, k]; };
function movItems(F){
  const ids = new Map(F.list.map(s => [s.codigo, s]));
  return movs.filter(m => ids.has(m.siloId) && !m.anulado).map(m => ({m, s: ids.get(m.siloId)})).sort((p,q) => (p.m.fecha||"").localeCompare(q.m.fecha||"") || (p.m.creadoEn||0) - (q.m.creadoEn||0));
}
$("bPdfS").addEventListener("click", e => conPdf(e.currentTarget, () => {
  const F = filtro();
  return informePdf({titulo:"Informe de silo bolsas", F, unidad:["silo bolsa", "silo bolsas"], items:silosItems(F),
    cols:[{h:"Número", w:22}, {h:"Campaña", w:20}, {h:"Grano", w:30}, {h:"Embolsado el", w:25}, {h:"Contratista"}, {h:"Estado", w:20}, {h:"Humedad %", w:21, a:"right"}],
    kgCols:[{h:"Kg embolsados", w:30}, {h:"Kg en stock", w:30}],
    rowOf:({s}) => [lbl(s.codigo), campOf(s), s.grano || "", fmtDate(s.fechaEmbolsado), s.embolsador || "", s.estado === "baja" ? "Baja" : "Activo", s.calidad?.humedad != null ? String(s.calidad.humedad).replace(".", ",") : "–"],
    sumOf:({s}) => [s.kgInicial || 0, restante(s)],
    nota:"Kg en stock: lo que queda en la bolsa después de los movimientos registrados; los silo bolsas dados de baja figuran con 0.",
    archivo:"silo-bolsas-" + fileTag(F) + "-" + today() + ".pdf"});
}));
$("bPdfM").addEventListener("click", e => conPdf(e.currentTarget, () => {
  const F = filtro();
  const det = m => m.tipo === "alimentacion" ? [m.destino, m.destinoDetalle].filter(Boolean).join(" · ") : m.tipo === "venta" ? [m.comprador, m.cartaPorte && "CP " + m.cartaPorte].filter(Boolean).join(" · ") : (m.motivo || "");
  return informePdf({titulo:"Informe de movimientos", F, unidad:["movimiento", "movimientos"], items:movItems(F),
    cols:[{h:"Fecha", w:21}, {h:"Número", w:20}, {h:"Tipo", w:24}, {h:"Grano", w:26}, {h:"Destino / comprador / motivo"}],
    kgCols:[{h:"Kg alimentación", w:28}, {h:"Kg venta", w:24}, {h:"Kg dif. al cierre", w:28}, {h:"Kg total", w:24}],
    rowOf:({m, s}) => [fmtDate(m.fecha), lbl(m.siloId), TIPOS[m.tipo] || m.tipo, s.grano || "", det(m) + (m.cierra && m.tipo !== "baja" ? " (cierra la bolsa)" : "")],
    sumOf:({m}) => movKgs(m),
    nota:"No se incluyen los movimientos anulados. Kg dif. al cierre: diferencia registrada al dar de baja la bolsa.",
    archivo:"movimientos-" + fileTag(F) + "-" + today() + ".pdf"});
}));
$("bExpS").addEventListener("click", () => {
  const F = filtro();
  const head = ["Campo","Lote","Número","Campaña","Estado","Grano","Kg embolsados","Kg en stock","Fecha embolsado","Contratista","Latitud","Longitud","Humedad %","Grado","Proteína %","Daño %","Obs. calidad","Fecha baja","Motivo baja","Registró"];
  const items = F.list.map(s => ({s})).sort((p,q) => (parseId(p.s.codigo)?.n || 0) - (parseId(q.s.codigo)?.n || 0) || campOf(p.s).localeCompare(campOf(q.s)));
  const rows = reporte(F, head, ({s}) => { const c = s.calidad || {};
    return [s.campo || "Sin campo", s.lote || "Sin lote", lbl(s.codigo), campOf(s), s.estado === "baja" ? "Baja" : "Activo", s.grano, s.kgInicial || 0, restante(s), fmtDate(s.fechaEmbolsado), s.embolsador, s.lat, s.lng, c.humedad, c.grado, c.proteina, c.dano, c.obs, s.fechaBaja ? fmtDate(s.fechaBaja) : "", s.motivoBaja, s.creadoPor]; },
    [6, 7], items, ({s}) => [s.kgInicial || 0, restante(s)]);
  saveFile(csv(rows), "silo-bolsas-" + fileTag(F) + "-" + today() + ".csv");
});
$("bExpM").addEventListener("click", () => {
  const F = filtro(), ids = new Map(F.list.map(s => [s.codigo, s]));
  const head = ["Campo","Lote","Número","Campaña","Fecha","Tipo","Grano","Kg alimentación","Kg venta","Kg diferencia al cierre","Kg total","Destino","Detalle destino","Comprador","Carta de porte","Precio","Motivo baja","Cierra bolsa","Observaciones","Cargó"];
  const kgs = m => { const k = m.kg || 0; return [m.tipo === "alimentacion" ? k : 0, m.tipo === "venta" ? k : 0, m.tipo === "baja" ? k : 0, k]; };
  const byF = (p,q) => (p.m.fecha||"").localeCompare(q.m.fecha||"") || (p.m.creadoEn||0) - (q.m.creadoEn||0);
  const all = movs.filter(m => ids.has(m.siloId)).map(m => ({m, s: ids.get(m.siloId)}));
  const items = all.filter(x => !x.m.anulado).sort(byF);
  const rows = reporte(F, head, ({m, s}) => { const k = kgs(m);
    return [s.campo || "Sin campo", s.lote || "Sin lote", lbl(m.siloId), campOf(s), fmtDate(m.fecha), TIPOS[m.tipo] || m.tipo, s.grano, k[0], k[1], k[2], k[3], m.destino, m.destinoDetalle, m.comprador, m.cartaPorte, m.precio, m.motivo, m.cierra ? "Sí" : "No", m.obs, m.usuario]; },
    [7, 8, 9, 10], items, ({m}) => kgs(m));
  const an = all.filter(x => x.m.anulado).sort(byF);
  if (an.length) {
    rows.push([], ["MOVIMIENTOS ANULADOS (no suman en los totales)"], ["Campo","Lote","Número","Campaña","Fecha","Tipo","Grano","Kg","Motivo anulación","Anuló"]);
    an.forEach(({m, s}) => rows.push([s.campo || "Sin campo", s.lote || "Sin lote", lbl(m.siloId), campOf(s), fmtDate(m.fecha), TIPOS[m.tipo] || m.tipo, s.grano, m.kg || 0, m.motivoAnulacion, m.anuladoPor]));
  }
  saveFile(csv(rows), "movimientos-" + fileTag(F) + "-" + today() + ".csv");
});

/* ---------- alta / corrección ---------- */
function resetForm(){
  $("fSilo").reset(); $("fecha").value = today(); $("fErr").classList.add("hide"); $("coordHint").textContent = HINT;
  const pre = parseId(presetCode);
  campTouched = !!pre; numTouched = !!pre; fillCamps(pre ? pre.camp : campanaDe(today())); $("campana").disabled = false;
  setNum(pre ? pre.n : nextNum($("campana").value)); $("numRow").classList.remove("hide");
  $("formTitle").textContent = "Alta de silo bolsa";
  $("formSub").textContent = "Número propuesto: el siguiente al último cargado. Cambialo si el pintado en el bolsón es otro.";
  $("bSave").textContent = "Guardar silo bolsa"; fillLists();
}
function startEdit(s){
  editing = s.codigo; location.hash = "nuevo";
  const c = s.calidad || {};
  $("formTitle").textContent = "Corregir " + lblFull(s.codigo); $("formSub").textContent = ""; $("bSave").textContent = "Guardar cambios";
  $("numRow").classList.add("hide"); $("campo").value = s.campo || "";
  $("coords").value = typeof s.lat === "number" ? s.lat + ", " + s.lng : ""; $("lote").value = s.lote || ""; $("grano").value = s.grano || "";
  $("kg").value = s.kgInicial || ""; $("hum").value = c.humedad ?? ""; $("grado").value = c.grado || "";
  campTouched = true; fillCamps(campOf(s)); $("campana").disabled = true;
  $("prot").value = c.proteina ?? ""; $("dano").value = c.dano ?? ""; $("obsCal").value = c.obs || ""; $("fecha").value = s.fechaEmbolsado || ""; $("embol").value = s.embolsador || "";
  showCoordHint(); fillLists();
}
for (const [id, f] of [["campo","campo"],["lote","lote"],["embol","embolsador"]]) $(id).addEventListener("change", () => { $(id).value = canon(f, $(id).value); if (id === "campo") fillLists(); });
let numTouched = false;
function numHint(){ const n = +$("num").value || 0, c = $("campana").value; $("numHint").textContent = n ? "Código " + drCode(n) + " · campaña " + c + (silos.has(sid(c, n)) ? " · YA ESTÁ CARGADO" : "") : ""; }
function setNum(n){ $("num").value = String(n).padStart(4, "0"); numHint(); }
$("num").addEventListener("input", () => { numTouched = true; numHint(); });
function fillCamps(val){
  const st = +campanaDe(today()).slice(0,4), opts = new Set([val]); for (let y = st + 1; y >= st - 3; y--) opts.add(y + "/" + String((y+1)%100).padStart(2,"0"));
  $("campana").innerHTML = [...opts].filter(Boolean).sort().reverse().map(c => '<option>' + esc(c) + '</option>').join(""); $("campana").value = val;
}
// El número propuesto sigue a la campaña elegida (cada campaña arranca en 0001).
const campChanged = () => { if (!editing && !numTouched) setNum(nextNum($("campana").value)); else numHint(); };
$("fecha").addEventListener("change", () => { if (!campTouched && $("fecha").value) { fillCamps(campanaDe($("fecha").value)); campChanged(); } });
$("campana").addEventListener("change", () => { campTouched = true; campChanged(); });
const numOrNull = v => v === "" ? null : +v;
function commit(batch, onErr){ batch.commit().catch(e => { console.error(e); if (onErr?.(e)) return; showConn((e?.code === "permission-denied" ? "No tenés permiso para guardar. " : "Un cambio no se pudo guardar. ") + "Revisá y volvé a cargarlo.", true); }); }
$("fSilo").addEventListener("submit", e => {
  e.preventDefault();
  const err = msg => { $("fErr").textContent = msg; $("fErr").classList.remove("hide"); };
  const p = parseCoords($("coords").value), kg = +$("kg").value;
  if (!p) return err("Falta la ubicación del silo bolsa. Tocá “Tomar mi ubicación”.");
  if (!$("grano").value) return err("Elegí el tipo de grano.");
  if (!(kg > 0)) return err("Indicá los kilos embolsados.");
  if (!$("fecha").value) return err("Indicá la fecha de embolsado.");
  if (!$("campo").value.trim()) return err("Indicá el campo donde está el silo bolsa.");
  if (!$("embol").value.trim()) return err("Indicá quién realizó el embolsado.");
  const data = {lat:p.lat, lng:p.lng, campo:canon("campo", $("campo").value), lote:canon("lote", $("lote").value), grano:$("grano").value, kgInicial:kg,
    calidad:{humedad:numOrNull($("hum").value), grado:$("grado").value, proteina:numOrNull($("prot").value), dano:numOrNull($("dano").value), obs:$("obsCal").value.trim()},
    fechaEmbolsado:$("fecha").value, campana:$("campana").value || campanaDe($("fecha").value), embolsador:canon("embolsador", $("embol").value)};
  const b = writeBatch(fs); let code;
  if (editing) { code = editing; b.update(doc(fs, "silos", code), {...data, editadoPor:me, editadoEn:Date.now()}); }
  else {
    const n = Math.round(+$("num").value);
    if (!(n > 0)) return err("Indicá el número del silo bolsa.");
    const camp = data.campana; code = sid(camp, n);
    if (silos.has(code)) return err("El " + drCode(n) + " ya está cargado en la campaña " + camp + ". El próximo libre es el " + drCode(nextNum(camp)) + ".");
    b.set(doc(fs, "silos", code), {...data, codigo:code, numero:n, estado:"activo", creadoPor:me, creadoEn:Date.now()});
  }
  // Si otro teléfono sin señal cargó el mismo número, la base rechaza este alta al sincronizar (no pisa el otro).
  const isNew = !editing;
  commit(b, e => { if (isNew && e?.code === "permission-denied") { showConn("El " + lblFull(code) + " ya lo había cargado otra persona y este alta no se guardó. Revisá el número pintado y cargalo de nuevo.", true); return true; } });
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
  $("mFixRow").classList.toggle("hide", !fix); $("mAnular").classList.toggle("hide", !fix); $("mBorrar").classList.toggle("hide", !fix);
  $("mSave").textContent = fix ? "Guardar corrección" : "Guardar movimiento";
  if (fix) {
    t = fix.tipo; $("mKg").value = fix.kg || ""; $("mFecha").value = fix.fecha || today(); $("mObs").value = fix.obs || "";
    if (fix.destino) $("mDest").value = fix.destino; $("mDestTxt").value = fix.destinoDetalle || "";
    $("mComp").value = fix.comprador || ""; $("mCP").value = fix.cartaPorte || ""; $("mPrecio").value = fix.precio || ""; if (fix.motivo) $("mMotivo").value = fix.motivo;
    $("mClose").checked = !!fix.cierra && fix.tipo !== "baja";
  }
  $("movTitle").textContent = (fix ? "Corregir movimiento · " : "") + lblFull(s.codigo) + " · quedan " + fmtKg(baseRest(s));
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
$("mBorrar").addEventListener("click", () => { if (corrigiendo && delMov(corrigiendo)) $("dMov").close(); });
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

$("bAlta").addEventListener("click", () => { presetCode = null; editing = null; if (location.hash === "#nuevo") resetForm(); else location.hash = "nuevo"; });
$("bCode").addEventListener("click", () => {
  const hc = $("fCamp").value, cur = hc && hc !== "*" ? hc : campanaDe(today()), camps = [...new Set([cur, campanaDe(today()), ...[...silos.values()].map(campOf)].filter(Boolean))].sort().reverse();
  $("codeCamp").innerHTML = camps.map(c => '<option>' + esc(c) + '</option>').join(""); $("codeCamp").value = cur;
  $("codeIn").value = ""; $("codeErr").classList.add("hide"); $("dCode").showModal(); });
$("codeCancel").addEventListener("click", () => $("dCode").close());
$("fCode").addEventListener("submit", e => {
  e.preventDefault(); const r = normCode($("codeIn").value, $("codeCamp").value);
  if (r.ok) { $("dCode").close(); location.hash = r.code; } else { $("codeErr").textContent = r.msg; $("codeErr").classList.remove("hide"); }
});

function setRol(ed){
  puedeCargar = ed; document.body.classList.toggle("ro", !ed);
  $("rol").textContent = ed ? "" : "Solo lectura";
  if (!ed && !$("v-nuevo").classList.contains("hide")) location.replace("#inicio");
}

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
    // Solo quien figura en la colección "editores" (id = su email) carga altas, movimientos y bajas.
    // El resto mira. La misma regla la aplica Firestore, no solo la pantalla.
    setRol(false);
    unsub.push(onSnapshot(doc(fs, "editores", u.email.toLowerCase()), d => setRol(d.exists()), () => setRol(false)));
    const tm = setTimeout(() => { if (!loaded) showConn("Señal débil o sin conexión: trabajás con los datos guardados en el teléfono. Lo que cargues se sube solo cuando vuelva la señal."); }, 4000);
    unsub.push(onSnapshot(collection(fs, "silos"), {includeMetadataChanges:true}, snap => {
      silos = new Map(snap.docs.map(d => [d.id, {...d.data(), codigo:d.id}]));
      pend.s = snap.metadata.hasPendingWrites;
      if (!snap.metadata.fromCache || snap.size) { loaded = true; }
      if (!snap.metadata.fromCache) { clearTimeout(tm); showConn(""); }
      showSync(); renderAll();
    }, e => showConn(e.code === "permission-denied" ? "Tu usuario no tiene acceso a los datos. Hay que entrar con un email @estanciasdonroberto.com.ar dado de alta por el administrador." : "Error de conexión con la base de datos.", true)));
    unsub.push(onSnapshot(collection(fs, "avances"), snap => { avances = {}; snap.docs.forEach(d => { const x = d.data(); const gr = {}; Object.entries(x.granos || {}).forEach(([k,v]) => { if (v) gr[k] = v; }); avances[x.campana] = gr; }); renderHome(); }, () => {}));
    unsub.push(onSnapshot(collection(fs, "cosechas"), snap => { cosechas = snap.docs.map(d => ({id:d.id, ...d.data()})); renderAll(); }, () => {}));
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
