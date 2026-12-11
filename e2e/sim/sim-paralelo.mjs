/**
 * Varios viajes de PyME A LA VEZ contra staging (11-12-2026).
 *
 * Arma 3 PyMEs con sus choferes (la PyME C con DOS choferes) y recorre 4 viajes
 * EN PARALELO, de punta a punta: crear -> confirmar -> iniciar -> salir / llegar
 * en cada parada (con GPS por socket) -> salir de la ultima -> FINALIZADO.
 *
 *   A: PyME A, chofer A1, 2 paradas (sin intermedias)
 *   B: PyME B, chofer B1, 3 paradas
 *   C: PyME C, chofer C1, 5 paradas
 *   D: PyME C, chofer C2, 2 paradas (dos viajes de la MISMA PyME a la vez)
 *
 * Verifica, por viaje: cada transicion, viaje:finalizado con cerrado_por CHOFER,
 * el remito, precio y distancia reales; y entre viajes: que ningun evento ni
 * dato de una PyME le llegue a otra (ni a un chofer ajeno).
 *
 *   FLETER_API=... FIREBASE_WEB_API_KEY=... node e2e/sim/sim-paralelo.mjs
 *
 * Al final borra todas las cuentas que creo (DELETE /api/auth/cuenta).
 */
import { readFileSync } from "node:fs";
import { io } from "socket.io-client";

const BASE = process.env.FLETER_API ?? "https://nombre-proyecto-back-staging.up.railway.app";
const FIREBASE_KEY = process.env.FIREBASE_WEB_API_KEY ?? process.env.FIREBASE_API_KEY ?? leerEnv(".env") ?? leerEnv("../../.env");
if (!FIREBASE_KEY) {
  console.error("Falta FIREBASE_WEB_API_KEY");
  process.exit(1);
}

function leerEnv(rel) {
  try {
    const l = readFileSync(new URL(rel, import.meta.url), "utf8").split(/\r?\n/).find((x) => x.startsWith("FIREBASE_WEB_API_KEY="));
    return l?.split("=")[1]?.trim().replace(/^["']|["']$/g, "") || undefined;
  } catch {
    return undefined;
  }
}

const ok = (s) => `\x1b[32m${s}\x1b[0m`;
const bad = (s) => `\x1b[31m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const sufijo = `${Date.now()}`.slice(-7);
const azar = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join("");

let fallos = 0;
const resultados = []; // { quien, titulo, ok, detalle }
function check(quien, titulo, condicion, detalle = "") {
  resultados.push({ quien, titulo, ok: Boolean(condicion), detalle });
  if (condicion) console.log(`  ${ok("OK  ")} [${quien}] ${titulo}`);
  else {
    fallos++;
    console.log(`  ${bad("FALLA")} [${quien}] ${titulo} ${dim(detalle)}`);
  }
}

async function api(token, metodo, path, body) {
  const t0 = Date.now();
  const res = await fetch(`${BASE}${path}`, {
    method: metodo,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data, ms: Date.now() - t0 };
}
function exigir(r, status, que) {
  if (r.status !== status) throw new Error(`${que}: esperaba ${status}, vino ${r.status} ${JSON.stringify(r.data)?.slice(0, 200)}`);
  return r.data;
}

const IDENTITY = "https://identitytoolkit.googleapis.com/v1/accounts";
async function firebase(op, body) {
  const res = await fetch(`${IDENTITY}:${op}?key=${FIREBASE_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}
async function loguear(email, contrasena) {
  const d = await firebase("signInWithPassword", { email, password: contrasena, returnSecureToken: true });
  if (!d.idToken) throw new Error(`login ${email}: ${JSON.stringify(d.error?.message)}`);
  return d.idToken;
}

function cuitValido() {
  const pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  for (;;) {
    const base = `30${azar(8)}`;
    const resto = base.split("").reduce((s, d, i) => s + Number(d) * pesos[i], 0) % 11;
    const dv = resto === 0 ? 0 : 11 - resto;
    if (dv !== 10) return `${base}${dv}`;
  }
}

const cuentas = [];
// PyME por token (como Google); chofer con email + contrasena.
async function crearCuenta(tipo, etiqueta) {
  const email = `sim+par-${etiqueta.toLowerCase()}-${sufijo}@fleter.test`;
  const contrasena = `Sim-${sufijo}-${etiqueta}`;
  const body = { nombre: tipo === "pyme" ? `Pyme ${etiqueta}` : `Chofer ${etiqueta}`, apellido: `Par ${sufijo}`, dni: azar(8) };
  let token;
  if (tipo === "pyme") {
    const alta = await firebase("signUp", { email, password: contrasena, returnSecureToken: true });
    if (!alta.idToken) throw new Error(`signUp ${email}: ${JSON.stringify(alta.error?.message)}`);
    token = alta.idToken;
    cuentas.push({ tipo, email, contrasena, etiqueta });
    const r = exigir(await api(token, "POST", "/api/auth/registro-cliente", body), 201, `registrar ${etiqueta}`);
    check(etiqueta, "registro con token -> 201 con los datos del login (nombre, email, rol)", r.email === email && r.rol === "CLIENTE" && r.nombre === body.nombre, JSON.stringify(r));
  } else {
    exigir(
      await api(null, "POST", "/api/auth/registro-conductor", {
        ...body,
        email,
        contrasena,
        nro_licencia: `LIC${sufijo}${etiqueta}`,
        licencia_vencimiento: "2030-12-31T00:00:00.000Z",
      }),
      201,
      `registrar ${etiqueta}`,
    );
    cuentas.push({ tipo, email, contrasena, etiqueta });
    token = await loguear(email, contrasena);
  }
  return token;
}

function conectar(token, nombre, eventos) {
  return new Promise((resolve) => {
    const s = io(BASE, { auth: { token: `Bearer ${token}` }, transports: ["websocket"] });
    s.onAny((evento, data) => eventos.push({ evento, data, t: Date.now() }));
    s.on("connect", () => resolve(s));
    s.on("connect_error", (e) => {
      console.log(bad(`  socket ${nombre}: ${e.message}`));
      resolve(s);
    });
  });
}
async function esperarEvento(eventos, pred, ms = 8000) {
  for (let t = 0; t < ms && !eventos.some(pred); t += 200) await esperar(200);
  return eventos.find(pred);
}
async function manejar(socket, idViaje, a, b, pasos = 4) {
  for (let i = 1; i <= pasos; i++) {
    const t = i / pasos;
    socket.emit("conductor:ubicacion", { id_viaje: idViaje, lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t, timestamp: Date.now() });
    await esperar(600);
  }
}
const cerca = (p) => ({ lat: p.lat + 0.00018, lng: p.lng });

// Lugares de CABA, distintos por viaje (evita que un viaje "toque" las paradas de otro).
const L = {
  plazaMayo: { lat: -34.6083, lng: -58.3712, direccion: "Plaza de Mayo, CABA" },
  obelisco: { lat: -34.6037, lng: -58.3816, direccion: "Obelisco, CABA" },
  recoleta: { lat: -34.5875, lng: -58.3974, direccion: "Recoleta, CABA" },
  palermo: { lat: -34.5781, lng: -58.4265, direccion: "Plaza Italia, CABA" },
  caballito: { lat: -34.6186, lng: -58.4413, direccion: "Parque Rivadavia, CABA" },
  boedo: { lat: -34.6305, lng: -58.4162, direccion: "Boedo y San Juan, CABA" },
  sanTelmo: { lat: -34.6211, lng: -58.3732, direccion: "Plaza Dorrego, CABA" },
  laBoca: { lat: -34.6345, lng: -58.3631, direccion: "Caminito, CABA" },
  belgrano: { lat: -34.5627, lng: -58.4565, direccion: "Barrancas de Belgrano, CABA" },
  nunez: { lat: -34.5451, lng: -58.4597, direccion: "Plaza Nunez, CABA" },
  almagro: { lat: -34.6094, lng: -58.4205, direccion: "Medrano y Corrientes, CABA" },
  once: { lat: -34.6089, lng: -58.4060, direccion: "Plaza Miserere, CABA" },
};

const ESCENARIOS = [
  { id: "A", pyme: "A", chofer: "A1", paradas: [L.plazaMayo, L.obelisco] },
  { id: "B", pyme: "B", chofer: "B1", paradas: [L.palermo, L.caballito, L.boedo] },
  { id: "C", pyme: "C", chofer: "C1", paradas: [L.sanTelmo, L.laBoca, L.once, L.almagro, L.recoleta] },
  { id: "D", pyme: "C", chofer: "C2", paradas: [L.belgrano, L.nunez] },
];

const pymes = {}; // etiqueta -> { token, idOrg, eventos, socket }
const choferes = {}; // etiqueta -> { token, idConductor, idVehiculo, eventos, socket }
const viajes = {}; // escenario -> id_viaje
const sockets = [];

async function armarPyme(etq) {
  const token = await crearCuenta("pyme", etq);
  const org = exigir(await api(token, "POST", "/api/organizaciones", { nombre: `PyME Par ${etq} ${sufijo}`, cuit: cuitValido() }), 201, `crear PyME ${etq}`);
  check(etq, "PyME nueva arranca en prueba (TRIAL con fecha)", org.suscripcion?.estado === "TRIAL" && org.suscripcion?.vence_en, JSON.stringify(org.suscripcion));
  const eventos = [];
  const socket = await conectar(token, `PyME ${etq}`, eventos);
  sockets.push(socket);
  pymes[etq] = { token, idOrg: org.id_organizacion, eventos, socket };
}

async function armarChofer(etq, pymeEtq, patente) {
  const token = await crearCuenta("chofer", etq);
  const p = pymes[pymeEtq];
  const inv = exigir(await api(p.token, "POST", `/api/organizaciones/${p.idOrg}/invitaciones`, { tipo: "CHOFER" }), 201, `codigo ${etq}`);
  exigir(await api(token, "POST", "/api/invitaciones/canjear", { codigo: inv.codigo }), 200, `canjear ${etq}`);
  const v = exigir(
    await api(token, "POST", "/api/conductores/mis-vehiculos", { patente, marca: "Fiat", modelo: "Fiorino", anio: 2022, color: "Blanco", tipo_vehiculo: "Utilitario" }),
    201,
    `vehiculo ${etq}`,
  );
  const lista = exigir(await api(p.token, "GET", `/api/organizaciones/${p.idOrg}/choferes`), 200, `choferes de ${pymeEtq}`);
  const yo = lista.find((c) => c.vehiculos?.some((x) => x.id_vehiculo === v.id_vehiculo)) ?? lista.find((c) => c.nombre === `Chofer ${etq}`);
  const eventos = [];
  const socket = await conectar(token, `chofer ${etq}`, eventos);
  sockets.push(socket);
  choferes[etq] = { token, idConductor: yo?.id_conductor, idVehiculo: v.id_vehiculo, eventos, socket };
}

/** Un viaje de punta a punta. Devuelve un resumen con tiempos. */
async function recorrer(esc, cfg) {
  const q = esc.id;
  const p = pymes[esc.pyme];
  const c = choferes[esc.chofer];
  const t0 = Date.now();
  // La ventana ya esta abierta: fecha = ahora + anticipacion minima + 1 min (< 60 min de "antes").
  const fecha = new Date(Date.now() + (cfg.anticipacion_minima_minutos + 1) * 60_000).toISOString();
  const crear = await api(p.token, "POST", `/api/organizaciones/${p.idOrg}/viajes`, {
    id_conductor: c.idConductor,
    fecha_programada: fecha,
    paradas: esc.paradas,
    motivo: `Paralelo ${q} ${sufijo}`,
    descripcion: `Viaje ${q} con ${esc.paradas.length} paradas`,
  });
  const viaje = exigir(crear, 201, `crear viaje ${q}`);
  viajes[q] = viaje.id_viaje;
  const paradas = viaje.paradas.sort((a, b) => a.orden - b.orden);
  check(q, `crear con ${esc.paradas.length} paradas -> 201 ASIGNADO con precio (${crear.ms} ms)`, viaje.estado === "ASIGNADO" && paradas.length === esc.paradas.length && viaje.precio_estimado > 0, JSON.stringify({ e: viaje.estado, n: paradas.length, $: viaje.precio_estimado }));

  const asig = await esperarEvento(c.eventos, (e) => e.evento === "viaje:asignado" && e.data?.id_viaje === viaje.id_viaje);
  check(q, "viaje:asignado le llega a SU chofer", Boolean(asig));

  let r = await api(c.token, "POST", `/api/choferes/viajes/${viaje.id_viaje}/confirmar`, { id_vehiculo: c.idVehiculo });
  check(q, "confirmar -> CONFIRMADO", r.status === 200 && r.data?.estado === "CONFIRMADO", JSON.stringify(r.data)?.slice(0, 160));

  r = await api(c.token, "POST", `/api/choferes/viajes/${viaje.id_viaje}/iniciar`, cerca(esc.paradas[0]));
  check(q, "iniciar en la parada 1 -> CARGANDO", r.status === 200 && r.data?.estado === "CARGANDO", JSON.stringify(r.data)?.slice(0, 160));
  c.socket.emit("conductor:ubicacion", { id_viaje: viaje.id_viaje, ...esc.paradas[0], timestamp: Date.now() });

  for (let i = 1; i < paradas.length; i++) {
    r = await api(c.token, "POST", `/api/choferes/viajes/${viaje.id_viaje}/salir`);
    check(q, `salir de la parada ${i} -> EN_RUTA`, r.status === 200 && r.data?.estado === "EN_RUTA", JSON.stringify(r.data)?.slice(0, 160));
    await manejar(c.socket, viaje.id_viaje, esc.paradas[i - 1], esc.paradas[i]);
    r = await api(c.token, "POST", `/api/viajes/${viaje.id_viaje}/confirmar-parada`, { id_parada: paradas[i].id_parada, ...cerca(esc.paradas[i]) });
    check(q, `llegar a la parada ${i + 1} -> DESCARGANDO`, r.status === 200 && r.data?.estado === "DESCARGANDO", JSON.stringify(r.data)?.slice(0, 160));
  }

  r = await api(c.token, "POST", `/api/choferes/viajes/${viaje.id_viaje}/salir`);
  check(q, "salir de la ultima -> FINALIZADO", r.status === 200 && r.data?.viaje_finalizado === true, JSON.stringify(r.data)?.slice(0, 200));

  const fin = await esperarEvento(p.eventos, (e) => e.evento === "viaje:finalizado" && e.data?.id_viaje === viaje.id_viaje, 10000);
  check(q, "viaje:finalizado a SU PyME con cerrado_por CHOFER", fin?.data?.cerrado_por === "CHOFER", JSON.stringify(fin?.data ?? null)?.slice(0, 160));

  const det = await api(p.token, "GET", `/api/organizaciones/${p.idOrg}/viajes/${viaje.id_viaje}`);
  const d = det.data ?? {};
  const todasConLlegada = (d.paradas ?? []).every((x) => x.llegada_real && x.salida_real);
  check(q, "detalle de la PyME: FINALIZADO, todas las paradas con llegada y salida", d.estado === "FINALIZADO" && todasConLlegada, JSON.stringify({ e: d.estado, paradas: d.paradas?.map((x) => [x.orden, Boolean(x.llegada_real), Boolean(x.salida_real)]) }));
  check(q, "precio real calculado", Number.isInteger(d.precio_real) && d.precio_real > 0, String(d.precio_real));

  const rem = await api(p.token, "GET", `/api/organizaciones/${p.idOrg}/viajes/${viaje.id_viaje}/remito`);
  const url = rem.data?.remito_url ?? rem.data?.url;
  let pdf = null;
  for (let i = 0; i < 6 && url; i++) {
    const h = await fetch(url).catch(() => null);
    pdf = h?.status;
    if (pdf === 200) break;
    await esperar(2000);
  }
  check(q, "remito PDF subido al bucket", pdf === 200, `${url} -> ${pdf}`);

  return { q, id: viaje.id_viaje, paradas: paradas.length, segundos: Math.round((Date.now() - t0) / 1000), precio_estimado: viaje.precio_estimado, precio_real: d.precio_real, km: d.distancia_real_km ?? d.real?.distancia_km ?? null };
}

const FINALES = ["FINALIZADO", "CANCELADO", "RECHAZADO", "VENCIDO"];
async function limpiar() {
  for (const esc of ESCENARIOS) {
    const id = viajes[esc.id];
    const p = pymes[esc.pyme];
    if (!id || !p) continue;
    const r = await api(p.token, "GET", `/api/organizaciones/${p.idOrg}/viajes/${id}`).catch(() => null);
    if (r?.status === 200 && !FINALES.includes(r.data?.estado)) await api(p.token, "POST", `/api/organizaciones/${p.idOrg}/viajes/${id}/cancelar`, { motivo: "sim paralelo: limpieza" }).catch(() => null);
  }
  for (const s of sockets) s.disconnect();
  console.log(bold("\nBorrar las cuentas"));
  const orden = [...cuentas.filter((x) => x.tipo === "chofer"), ...cuentas.filter((x) => x.tipo === "pyme")];
  for (const x of orden) {
    try {
      const t = await loguear(x.email, x.contrasena);
      const r = await api(t, "DELETE", "/api/auth/cuenta");
      check(x.etiqueta, "borrar la cuenta -> 200", r.status === 200, JSON.stringify(r.data)?.slice(0, 120));
    } catch (e) {
      check(x.etiqueta, "borrar la cuenta", false, e.message);
    }
  }
}

async function main() {
  console.log(`Base: ${BASE}`);
  const salud = await fetch(`${BASE}/health`).then((r) => r.json());
  console.log(`Salud: ${salud.status} version ${salud.version}`);
  const cfg = await fetch(`${BASE}/api/config`).then((r) => r.json());
  console.log(dim(`config: ${JSON.stringify(cfg)}`));

  console.log(bold("\n1. Armado (3 PyMEs, 4 choferes) en paralelo"));
  await Promise.all(["A", "B", "C"].map(armarPyme));
  await Promise.all([
    armarChofer("A1", "A", `PA${sufijo.slice(-4)}1`),
    armarChofer("B1", "B", `PB${sufijo.slice(-4)}1`),
    armarChofer("C1", "C", `PC${sufijo.slice(-4)}1`),
    armarChofer("C2", "C", `PC${sufijo.slice(-4)}2`),
  ]);
  for (const [etq, ch] of Object.entries(choferes)) check(etq, "chofer vinculado con vehiculo", Boolean(ch.idConductor && ch.idVehiculo));

  console.log(bold("\n2. Cuatro viajes a la vez"));
  const t0 = Date.now();
  const res = await Promise.allSettled(ESCENARIOS.map((e) => recorrer(e, cfg)));
  const total = Math.round((Date.now() - t0) / 1000);
  res.forEach((r, i) => {
    if (r.status === "rejected") check(ESCENARIOS[i].id, "recorrido completo", false, r.reason?.message);
  });

  console.log(bold("\n3. Aislamiento entre PyMEs y choferes"));
  const idsDe = (pymeEtq) => ESCENARIOS.filter((e) => e.pyme === pymeEtq).map((e) => viajes[e.id]).filter(Boolean);
  for (const [etq, p] of Object.entries(pymes)) {
    const propios = new Set(idsDe(etq));
    const ajenos = p.eventos.filter((e) => e.data?.id_viaje != null && !propios.has(e.data.id_viaje));
    check(etq, `la PyME solo recibio eventos de SUS viajes (${p.eventos.length} eventos)`, ajenos.length === 0, ajenos.slice(0, 3).map((e) => `${e.evento}#${e.data.id_viaje}`).join(", "));
    const lista = await api(p.token, "GET", `/api/organizaciones/${p.idOrg}/viajes?grupo=historial`);
    const idsLista = (Array.isArray(lista.data) ? lista.data : lista.data?.viajes ?? []).map((v) => v.id_viaje);
    check(etq, "la lista de la PyME tiene solo sus viajes", idsLista.length === propios.size && idsLista.every((id) => propios.has(id)), JSON.stringify(idsLista));
  }
  for (const [etq, ch] of Object.entries(choferes)) {
    const suyo = viajes[ESCENARIOS.find((e) => e.chofer === etq).id];
    const ajenos = ch.eventos.filter((e) => e.data?.id_viaje != null && e.data.id_viaje !== suyo);
    check(etq, `el chofer solo recibio eventos de SU viaje (${ch.eventos.length} eventos)`, ajenos.length === 0, ajenos.slice(0, 3).map((e) => `${e.evento}#${e.data.id_viaje}`).join(", "));
    const otroViaje = Object.values(viajes).find((id) => id !== suyo);
    const r = await api(ch.token, "GET", `/api/choferes/viajes/${otroViaje}`);
    check(etq, "no puede ver el viaje de otro chofer (404)", r.status === 404, String(r.status));
  }
  const pC = pymes.C;
  const finC = pC.eventos.filter((e) => e.evento === "viaje:finalizado").map((e) => e.data.id_viaje);
  check("C", "la PyME con 2 viajes simultaneos recibio los 2 viaje:finalizado", finC.includes(viajes.C) && finC.includes(viajes.D), JSON.stringify(finC));

  console.log(bold("\nResumen"));
  for (const r of res) if (r.status === "fulfilled") console.log(`  viaje ${r.value.q} (#${r.value.id}): ${r.value.paradas} paradas, ${r.value.segundos} s, estimado $${r.value.precio_estimado}, real $${r.value.precio_real}`);
  console.log(`  4 viajes en paralelo en ${total} s`);
}

main()
  .catch((e) => {
    fallos++;
    console.log(bad(`\nCORTADO: ${e.message}`));
  })
  .finally(async () => {
    await limpiar().catch((e) => console.log(bad(`limpieza: ${e.message}`)));
    const okN = resultados.filter((r) => r.ok).length;
    console.log(bold(`\n${okN} OK, ${fallos} fallas`));
    process.exit(fallos ? 1 : 0);
  });
