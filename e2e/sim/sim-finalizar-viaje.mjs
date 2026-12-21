#!/usr/bin/env node
/**
 * Simulador del front: recorre contra un backend desplegado un viaje de PyME de
 * punta a punta, simulando la ubicación del chofer, y verifica el contrato
 * (CONTRATO-FINALIZAR.md):
 *   - Paso 3: confirmar la última parada ya NO finaliza; lo finaliza "salir" de
 *     la última (POST /api/choferes/viajes/:id/salir).
 *   - Pedido del front 20-10-2026: motivo y descripcion obligatorios, sin
 *     condiciones (las de un cliente viejo se ignoran), motivo en las lecturas
 *     de la PyME y del chofer.
 *   - Tarea 5: la PyME no puede finalizar antes de la hora prevista (409), el
 *     chofer no puede iniciar un segundo viaje en curso (409) y viaje:finalizado
 *     trae cerrado_por CHOFER.
 *   - Dueño y permisos: el creador de la PyME es el dueño (es_dueno true en
 *     GET /:id); con un viaje en curso, desvincular al chofer da 409
 *     { error, en_curso } desde los dos lados y no cancela nada (vista previa
 *     incluida).
 *
 *   - Tarea 4 (login con Google / Apple y borrar cuenta): la PyME se registra
 *     CON TOKEN (login previo -> 404 USUARIO_NO_REGISTRADO, registro sin email
 *     ni contrasena, segundo registro -> 409 YA_REGISTRADO); el chofer, con
 *     email + contrasena. Al final borra las DOS cuentas con DELETE
 *     /api/auth/cuenta (la PyME, sin miembros, queda SUSPENDIDA).
 *
 * No necesita token ni front: crea sus propias cuentas (una PyME y un chofer)
 * con emails `sim+...@fleter.test`, saca el token de Firebase por REST y hace
 * todo con fetch + socket.io. Al final cancela los viajes que hayan quedado
 * vivos y BORRA sus dos cuentas por la API: en Firebase desaparecen y en la base
 * quedan anonimizadas ("Usuario eliminado"), con la PyME suspendida, el vehiculo
 * y los viajes (como cualquier cuenta borrada). `node scripts/restos.js --solo
 * sim` ya no las cuenta (buscaba por el email sim+...); solo encuentra las de una
 * corrida que se corto antes de borrarlas.
 *
 * Uso:
 *   node e2e/sim/sim-finalizar-viaje.mjs                                  # staging
 *   FLETER_API=http://localhost:3000 node e2e/sim/sim-finalizar-viaje.mjs # local
 *
 * La Web API key de Firebase: FIREBASE_WEB_API_KEY (o FIREBASE_API_KEY) del
 * entorno, de e2e/sim/.env, o del .env de la raíz del repo.
 *
 * Tarda ~1-2 minutos: el viaje tiene que crearse con 60 min de anticipación y
 * la ventana de inicio abre 60 min antes, así que se espera a que abra.
 */

import { readFileSync } from "node:fs";
import { io } from "socket.io-client";

const BASE = process.env.FLETER_API ?? "https://nombre-proyecto-back-staging.up.railway.app";
const FIREBASE_KEY =
  process.env.FIREBASE_WEB_API_KEY ??
  process.env.FIREBASE_API_KEY ??
  leerEnv(".env", ["FIREBASE_WEB_API_KEY", "FIREBASE_API_KEY"]) ??
  leerEnv("../../.env", ["FIREBASE_WEB_API_KEY"]);

if (!FIREBASE_KEY) {
  console.error("Falta FIREBASE_WEB_API_KEY (en el entorno, en e2e/sim/.env o en el .env de la raíz del repo).");
  process.exit(1);
}

const ok = (s) => `\x1b[32m${s}\x1b[0m`;
const bad = (s) => `\x1b[31m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;

let fallos = 0;
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
// Versiones del precio de un viaje interno: 3 desde el 21-11-2026 (2 si staging
// tiene PRECIO_VERSION_ACTIVA=2). El desglose tiene que ser de la misma version.
const VERSIONES_PRECIO = [2, 3];

/** Lee la primera de `claves` que tenga valor en un .env relativo a este script. */
function leerEnv(relativo, claves) {
  try {
    const lineas = readFileSync(new URL(relativo, import.meta.url), "utf8").split(/\r?\n/);
    for (const clave of claves) {
      const valor = lineas
        .find((l) => l.startsWith(`${clave}=`))
        ?.slice(clave.length + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (valor) return valor;
    }
  } catch {
    /* no existe */
  }
  return undefined;
}

function check(titulo, condicion, detalle = "") {
  if (condicion) console.log(`  ${ok("OK  ")} ${titulo}`);
  else {
    console.log(`  ${bad("FALLA")} ${titulo} ${detalle ? dim(detalle) : ""}`);
    fallos++;
  }
}

async function api(token, metodo, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: metodo,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  console.log(dim(`    ${metodo} ${path} → ${res.status} ${JSON.stringify(data)?.slice(0, 160)}`));
  return { status: res.status, data };
}

/** Falla y corta: sin esto el resto del recorrido no tiene sentido. */
function exigir(r, status, que) {
  if (r.status !== status) {
    throw new Error(`No se pudo ${que}: esperaba ${status}, vino ${r.status} ${JSON.stringify(r.data)}`);
  }
  return r.data;
}

// ---- datos de prueba ----

const sufijo = `${Date.now()}`.slice(-8);
const azar = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join("");

/** CUIT con dígito verificador válido (el backend lo valida). */
function cuitValido() {
  const pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  for (;;) {
    const base = `30${azar(8)}`;
    const resto = base.split("").reduce((s, d, i) => s + Number(d) * pesos[i], 0) % 11;
    const dv = resto === 0 ? 0 : 11 - resto;
    if (dv !== 10) return `${base}${dv}`;
  }
}

// Plaza de Mayo → Obelisco → Recoleta
const PARADAS = [
  { lat: -34.6083, lng: -58.3712, direccion: "Plaza de Mayo, CABA" },
  { lat: -34.6037, lng: -58.3816, direccion: "Obelisco, CABA" },
  { lat: -34.5875, lng: -58.3974, direccion: "Recoleta, CABA" },
];

const MOTIVO = `Simulación del front ${sufijo}`;
const DESCRIPCION = "Simulación de finalizar viaje: tocar timbre, portón azul";

/** ~20 m al norte: dentro del radio (200 m en staging y production, 50 m de default). */
const cerca = (p) => ({ lat: p.lat + 0.00018, lng: p.lng });
/** ~1,1 km al norte: fuera del radio. */
const lejos = (p) => ({ lat: p.lat + 0.01, lng: p.lng });

const IDENTITY = "https://identitytoolkit.googleapis.com/v1/accounts";

/** Firebase por REST (lo mismo que hace el SDK del front). */
async function firebase(op, body) {
  const res = await fetch(`${IDENTITY}:${op}?key=${FIREBASE_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function loguear(email, contrasena) {
  const data = await firebase("signInWithPassword", { email, password: contrasena, returnSecureToken: true });
  if (!data.idToken) throw new Error(`No se pudo loguear ${email} en Firebase: ${JSON.stringify(data)}`);
  return data.idToken;
}

// Las cuentas que se borran al final (DELETE /api/auth/cuenta).
const cuentas = [];

/**
 * Dos caminos de registro, uno por cuenta, asi los dos quedan probados:
 * - pyme: CON TOKEN (como el login con Google / Apple): el "front" crea la cuenta
 *   en Firebase, el login del backend da 404 USUARIO_NO_REGISTRADO con el email,
 *   y el registro va con Authorization y SIN email ni contrasena en el body.
 * - chofer: el de siempre (email + contrasena; el backend crea la cuenta).
 */
async function crearCuenta(tipo) {
  const email = `sim+${tipo}-${sufijo}@fleter.test`;
  const contrasena = `Sim-${sufijo}`;
  const body = {
    nombre: tipo === "pyme" ? "Pyme" : "Chofer",
    apellido: `Sim ${sufijo}`,
    dni: azar(8),
  };
  const ruta = tipo === "pyme" ? "/api/auth/registro-cliente" : "/api/auth/registro-conductor";
  // La licencia se sigue mandando: es obligatoria mientras LICENCIA_OPCIONAL no
  // este prendida.
  if (tipo === "chofer") {
    body.nro_licencia = `LIC${sufijo}`;
    body.licencia_vencimiento = "2030-12-31T00:00:00.000Z";
  }

  let token;
  if (tipo === "pyme") {
    const alta = await firebase("signUp", { email, password: contrasena, returnSecureToken: true });
    if (!alta.idToken) throw new Error(`No se pudo crear ${email} en Firebase: ${JSON.stringify(alta)}`);
    token = alta.idToken;
    cuentas.push({ tipo, email, contrasena });
    const r = await api(token, "POST", "/api/auth/login");
    check(
      "login con una cuenta de Firebase sin registro → 404 USUARIO_NO_REGISTRADO con el email del token",
      r.status === 404 && r.data?.codigo === "USUARIO_NO_REGISTRADO" && r.data?.email === email,
      JSON.stringify(r.data),
    );
    exigir(await api(token, "POST", ruta, body), 201, `registrar ${tipo} con token`);
    const otra = await api(token, "POST", ruta, body);
    check("registrar dos veces con el mismo token → 409 YA_REGISTRADO", otra.status === 409 && otra.data?.codigo === "YA_REGISTRADO", JSON.stringify(otra.data));
  } else {
    exigir(await api(null, "POST", ruta, { ...body, email, contrasena }), 201, `registrar ${tipo}`);
    cuentas.push({ tipo, email, contrasena });
    token = await loguear(email, contrasena);
  }
  const yo = await api(token, "POST", "/api/auth/login");
  check(`login del ${tipo} recien registrado → 200 con su email`, yo.status === 200 && yo.data?.email === email, JSON.stringify(yo.data));
  console.log(dim(`    ${tipo}: ${email}`));
  return token;
}

/**
 * Al final: borra las dos cuentas por la API (primero el chofer, despues la PyME,
 * que queda sin miembros -> SUSPENDIDA). Cada corrida ya no deja usuarios.
 */
async function borrarCuentas() {
  console.log(bold("\nBorrar las cuentas"));
  const orden = [...cuentas.filter((c) => c.tipo === "chofer"), ...cuentas.filter((c) => c.tipo !== "chofer")];
  for (const c of orden) {
    let token;
    try {
      token = await loguear(c.email, c.contrasena); // sesion recien iniciada (auth_time)
    } catch (e) {
      check(`borrar la cuenta del ${c.tipo}`, false, e.message);
      continue;
    }
    const r = await api(token, "DELETE", "/api/auth/cuenta");
    check(`DELETE /api/auth/cuenta del ${c.tipo} → 200`, r.status === 200, JSON.stringify(r.data));
    if (c.tipo === "pyme" && estado.idOrg != null) {
      check(
        "el dueño único borra su cuenta → su PyME en pymes_suspendidas",
        Array.isArray(r.data?.pymes_suspendidas) && r.data.pymes_suspendidas.includes(estado.idOrg),
        JSON.stringify(r.data),
      );
    }
    const despues = await firebase("signInWithPassword", { email: c.email, password: c.contrasena, returnSecureToken: true });
    check(`la cuenta del ${c.tipo} ya no existe en Firebase`, !despues.idToken, JSON.stringify(despues.error?.message));
  }
}

function conectar(token, nombre, eventos) {
  return new Promise((resolve) => {
    const socket = io(BASE, { auth: { token: `Bearer ${token}` }, transports: ["websocket"] });
    socket.onAny((evento, data) => eventos.push({ evento, data }));
    socket.on("connect", () => resolve(socket));
    socket.on("connect_error", (e) => {
      console.log(bad(`  socket ${nombre}: ${e.message}`));
      resolve(socket);
    });
  });
}

/** Espera hasta `ms` a que llegue un evento que cumpla `pred`. */
async function esperarEvento(eventos, pred, ms = 5000) {
  for (let t = 0; t < ms && !eventos.some(pred); t += 200) await esperar(200);
  return eventos.find(pred);
}

/** Simula el GPS del chofer: N pings en línea recta de `a` a `b`. */
async function manejar(socket, idViaje, a, b, pasos = 6) {
  for (let i = 1; i <= pasos; i++) {
    const t = i / pasos;
    socket.emit("conductor:ubicacion", {
      id_viaje: idViaje,
      lat: a.lat + (b.lat - a.lat) * t,
      lng: a.lng + (b.lng - a.lng) * t,
      timestamp: Date.now(),
    });
    await esperar(700);
  }
}

// Lo necesario para cancelar al final lo que quede vivo.
const estado = { tPyme: null, idOrg: null, viajes: [], sockets: [], cfg: null };
const FINALES = ["FINALIZADO", "CANCELADO", "RECHAZADO", "VENCIDO"];

async function cancelarVivos() {
  for (const id of estado.viajes) {
    const r = await api(estado.tPyme, "GET", `/api/organizaciones/${estado.idOrg}/viajes/${id}`).catch(() => null);
    if (r?.status === 200 && !FINALES.includes(r.data?.estado)) {
      await api(estado.tPyme, "POST", `/api/organizaciones/${estado.idOrg}/viajes/${id}/cancelar`, { motivo: "sim: limpieza" }).catch(() => null);
    }
  }
}

async function recorrido() {
  console.log(`Base: ${BASE}`);
  const salud = await fetch(`${BASE}/health`).then((r) => r.json());
  console.log(`Salud: ${salud.status} ${dim(JSON.stringify(salud.capacidades))}`);

  // Pedido de mobile #8: los parametros de negocio, sin token.
  const cfgRes = await fetch(`${BASE}/api/config`);
  const cfg = await cfgRes.json().catch(() => null);
  check(
    "GET /api/config sin token → 200 con anticipación, ventana de inicio, radio, máximo de paradas y licencia",
    cfgRes.status === 200 &&
      Number.isFinite(cfg?.anticipacion_minima_minutos) &&
      Number.isFinite(cfg?.ventana_inicio?.antes_minutos) &&
      Number.isFinite(cfg?.ventana_inicio?.despues_minutos) &&
      Number.isFinite(cfg?.radio_confirmacion_metros) &&
      Number.isFinite(cfg?.max_paradas_por_viaje) &&
      typeof cfg?.licencia_opcional === "boolean",
    JSON.stringify(cfg),
  );
  estado.cfg = cfg;

  // ---- 1. Armado: PyME, chofer vinculado, vehículo ----
  console.log(bold("\n1. Armado"));
  const tPyme = await crearCuenta("pyme");
  const tChofer = await crearCuenta("chofer");
  estado.tPyme = tPyme;

  const org = exigir(
    await api(tPyme, "POST", "/api/organizaciones", { nombre: `PyME Sim ${sufijo}`, cuit: cuitValido() }),
    201,
    "crear la PyME",
  );
  estado.idOrg = org.id_organizacion;
  // El dueño tiene TODOS los permisos (desde el 19-12-2026 son 5: se sumo FINANZAS).
  // Se chequean por nombre, no por cantidad, para que un permiso nuevo no rompa esto.
  const PERMISOS_DUENO = ["VER_VIAJES", "GESTIONAR_VIAJES", "ANALYTICS", "CHOFERES", "FINANZAS"];
  check("el creador de la PyME es el dueño (es_dueno, mis_permisos con todos)", org.es_dueno === true && PERMISOS_DUENO.every((p) => org.mis_permisos?.includes(p)), JSON.stringify(org));
  const inv = exigir(
    await api(tPyme, "POST", `/api/organizaciones/${org.id_organizacion}/invitaciones`, { tipo: "CHOFER" }),
    201,
    "generar el código de chofer",
  );
  exigir(await api(tChofer, "POST", "/api/invitaciones/canjear", { codigo: inv.codigo }), 200, "canjear el código");

  // Vehículo SIN condiciones: el ciclo de la PyME no las usa.
  const vehiculo = exigir(
    await api(tChofer, "POST", "/api/conductores/mis-vehiculos", {
      patente: `SM${sufijo.slice(-5)}`,
      marca: "Fiat",
      modelo: "Fiorino",
      anio: 2022,
      color: "Blanco",
      tipo_vehiculo: "Utilitario",
    }),
    201,
    "registrar el vehículo",
  );

  const choferes = exigir(await api(tPyme, "GET", `/api/organizaciones/${org.id_organizacion}/choferes`), 200, "listar choferes");
  const idConductor = choferes[0].id_conductor;

  // Sockets antes de crear los viajes: el chofer tiene que recibir viaje:asignado.
  const eventosPyme = [];
  const eventosChofer = [];
  const sPyme = await conectar(tPyme, "PyME", eventosPyme);
  const sChofer = await conectar(tChofer, "chofer", eventosChofer);
  estado.sockets.push(sPyme, sChofer);

  // ---- 2. Crear: motivo y descripción obligatorios, sin condiciones ----
  console.log(bold("\n2. Crear el viaje"));
  // 60 min de anticipación mínima + 30 s; la ventana abre 60 min antes → abre en ~30 s.
  const fecha = new Date(Date.now() + 60 * 60_000 + 30_000).toISOString();
  const rutaViajes = `/api/organizaciones/${org.id_organizacion}/viajes`;
  const cuerpo = (extra = {}) => ({
    id_conductor: idConductor,
    fecha_programada: fecha,
    paradas: PARADAS,
    motivo: MOTIVO,
    descripcion: DESCRIPCION,
    ...extra,
  });
  const sin = (clave) => Object.fromEntries(Object.entries(cuerpo()).filter(([k]) => k !== clave));

  // Estos 400 los corta la validación, antes de Google: no crean nada.
  let r = await api(tPyme, "POST", rutaViajes, sin("motivo"));
  check('crear sin motivo → 400 "motivo es requerido"', r.status === 400 && r.data?.error === "motivo es requerido");
  r = await api(tPyme, "POST", rutaViajes, cuerpo({ motivo: "x".repeat(121) }));
  check("crear con motivo de 121 caracteres → 400", r.status === 400 && /120/.test(r.data?.error));
  r = await api(tPyme, "POST", rutaViajes, cuerpo({ descripcion: "   " }));
  check('crear con descripción vacía → 400 "descripcion no puede estar vacia"', r.status === 400 && r.data?.error === "descripcion no puede estar vacia");

  const viaje = exigir(await api(tPyme, "POST", rutaViajes, cuerpo()), 201, "crear el viaje");
  const id = viaje.id_viaje;
  estado.viajes.push(id);
  const [p1, p2, p3] = viaje.paradas.sort((a, b) => a.orden - b.orden);
  console.log(`  viaje ${bold(id)} con paradas ${p1.id_parada}, ${p2.id_parada}, ${p3.id_parada}`);
  check("la respuesta trae motivo y descripción, y no condiciones_requeridas", viaje.motivo === MOTIVO && viaje.descripcion === DESCRIPCION && !("condiciones_requeridas" in viaje));
  // Precio v2: el body de siempre (sin datos de la Parte B) crea un viaje v2 con
  // los defaults, precio en pesos enteros multiplo de 1000 y rango.
  check(
    "precio: version_precio 3 (o 2 con PRECIO_VERSION_ACTIVA=2), precio_estimado multiplo de 1000 con rango, desglose_estimado de la misma version",
    VERSIONES_PRECIO.includes(viaje.version_precio) && Number.isInteger(viaje.precio_estimado) && viaje.precio_estimado % 1000 === 0 &&
      viaje.precio_estimado_min < viaje.precio_estimado && viaje.precio_estimado_max > viaje.precio_estimado && viaje.desglose_estimado?.version === viaje.version_precio,
    JSON.stringify({ v: viaje.version_precio, total: viaje.precio_estimado, min: viaje.precio_estimado_min, max: viaje.precio_estimado_max }),
  );
  // Peajes de Google (aditivo): desglose_estimado.peajes sigue siendo el entero
  // usado y suma peajes_detalle; el viaje trae peajes_google_ida (entero o null).
  const pd = viaje.desglose_estimado?.peajes_detalle;
  check(
    "peajes: desglose_estimado.peajes_detalle con fuente PYME / GOOGLE / NINGUNA y usados = peajes; peajes_google_ida en el viaje",
    pd && ["PYME", "GOOGLE", "NINGUNA"].includes(pd.fuente) && pd.usados === viaje.desglose_estimado.peajes &&
      "peajes_google_ida" in viaje && (viaje.peajes_google_ida === null || Number.isInteger(viaje.peajes_google_ida)),
    JSON.stringify({ peajes_detalle: pd, peajes_google_ida: viaje.peajes_google_ida }),
  );

  // Un cliente viejo todavía manda condiciones: se ignoran sin error. Este
  // segundo viaje sirve después para el 409 de "otro viaje en curso".
  const viaje2 = exigir(
    await api(tPyme, "POST", rutaViajes, cuerpo({ condiciones_requeridas: ["REFRIGERADO", "PELIGROSO"] })),
    201,
    "crear el segundo viaje (con condiciones de un cliente viejo)",
  );
  const id2 = viaje2.id_viaje;
  estado.viajes.push(id2);
  check("condiciones_requeridas en el body → 201 y no vuelven", !("condiciones_requeridas" in viaje2));

  const asignado = await esperarEvento(eventosChofer, (e) => e.evento === "viaje:asignado" && e.data?.id_viaje === id);
  check("viaje:asignado al chofer trae el motivo", asignado?.data?.motivo === MOTIVO, JSON.stringify(asignado?.data ?? null)?.slice(0, 160));
  // Pedido de mobile #5: la ventana de inicio = fecha_programada - antes / + despues (los de /api/config).
  const ventanaOk = (v) => {
    const c = estado.cfg?.ventana_inicio;
    if (!v || !c || !v.ventana_inicio_desde || !v.ventana_inicio_hasta) return false;
    const f = new Date(v.fecha_programada).getTime();
    return (
      new Date(v.ventana_inicio_desde).getTime() === f - c.antes_minutos * 60000 &&
      new Date(v.ventana_inicio_hasta).getTime() === f + c.despues_minutos * 60000
    );
  };
  check("viaje:asignado al chofer trae ventana_inicio_desde / _hasta coherentes con /api/config", ventanaOk(asignado?.data), JSON.stringify(asignado?.data ?? null)?.slice(0, 200));

  r = await api(tPyme, "GET", `${rutaViajes}/${id}`);
  check("detalle de la PyME → motivo y descripción", r.data?.motivo === MOTIVO && r.data?.descripcion === DESCRIPCION);
  r = await api(tChofer, "GET", `/api/choferes/viajes/${id}`);
  check("detalle del chofer → motivo y descripción, sin condiciones", r.data?.motivo === MOTIVO && r.data?.descripcion === DESCRIPCION && !("condiciones_requeridas" in (r.data ?? {})));
  check("detalle del chofer → ventana_inicio_desde / _hasta", ventanaOk(r.data), JSON.stringify({ f: r.data?.fecha_programada, d: r.data?.ventana_inicio_desde, h: r.data?.ventana_inicio_hasta }));
  r = await api(tChofer, "GET", "/api/choferes/viajes?grupo=asignados");
  check("lista del chofer → motivo", Array.isArray(r.data) && r.data.find((v) => v.id_viaje === id)?.motivo === MOTIVO);

  exigir(await api(tChofer, "POST", `/api/choferes/viajes/${id}/confirmar`, { id_vehiculo: vehiculo.id_vehiculo }), 200, "confirmar el viaje");
  r = await api(tChofer, "POST", `/api/choferes/viajes/${id2}/confirmar`, { id_vehiculo: vehiculo.id_vehiculo });
  check("confirmar el viaje con condiciones viejas con un vehículo sin condiciones → 200", r.status === 200);

  // ---- 3. Iniciar, con ubicación simulada ----
  console.log(bold("\n3. Iniciar en el origen"));
  r = await api(tChofer, "POST", `/api/choferes/viajes/${id}/iniciar`, lejos(PARADAS[0]));
  check("iniciar a 1 km del origen → 400 con la distancia", r.status === 400 && /m del origen/.test(r.data?.error));

  sChofer.emit("conductor:ubicacion", { id_viaje: id, ...PARADAS[0], timestamp: Date.now() });
  // El error llega por socket; staging a veces tarda más de un segundo.
  const rechazado = await esperarEvento(eventosChofer, (e) => e.evento === "error" && /no fue iniciado/.test(e.data?.error));
  check('ping GPS antes de iniciar → error "El viaje no fue iniciado"', Boolean(rechazado));

  for (let intento = 0; intento < 18; intento++) {
    r = await api(tChofer, "POST", `/api/choferes/viajes/${id}/iniciar`, cerca(PARADAS[0]));
    if (r.status !== 400 || !/a partir de/.test(r.data?.error)) break;
    console.log(dim("    la ventana todavía no abrió, espero 10 s…"));
    await esperar(10_000);
  }
  check("iniciar a ~20 m del origen → 200 CARGANDO", r.status === 200 && r.data?.estado === "CARGANDO", JSON.stringify(r.data));
  if (r.status !== 200) throw new Error("no se pudo iniciar el viaje");

  // Tarea 5: un solo viaje en curso por chofer (se chequea antes que la ventana).
  r = await api(tChofer, "POST", `/api/choferes/viajes/${id2}/iniciar`, cerca(PARADAS[0]));
  check('iniciar un segundo viaje con otro en curso → 409 "Ya tenes un viaje en curso"', r.status === 409 && /viaje en curso/.test(r.data?.error), JSON.stringify(r.data));
  // Dueño y permisos: con un viaje EN CURSO no se puede desvincular al chofer
  // (desde ningún lado) y no se cancela nada. La vista previa lo anticipa.
  const rutaChofer = `/api/organizaciones/${org.id_organizacion}/choferes/${idConductor}`;
  r = await api(tPyme, "GET", `${rutaChofer}/desvinculacion`);
  check(
    "vista previa de la desvinculación (PyME) → en_curso = el viaje iniciado, el CONFIRMADO en viajes_a_cancelar",
    r.status === 200 && r.data?.en_curso === id && r.data?.viajes_a_cancelar?.includes(id2),
    JSON.stringify(r.data),
  );
  r = await api(tChofer, "GET", `/api/choferes/mis-organizaciones/${org.id_organizacion}/desvinculacion`);
  check("vista previa de la desvinculación (chofer) → mismo en_curso", r.status === 200 && r.data?.en_curso === id, JSON.stringify(r.data));
  r = await api(tPyme, "DELETE", rutaChofer);
  check("desvincular al chofer con un viaje en curso (PyME) → 409 con en_curso", r.status === 409 && r.data?.en_curso === id && /viaje en curso/.test(r.data?.error), JSON.stringify(r.data));
  r = await api(tChofer, "DELETE", `/api/choferes/mis-organizaciones/${org.id_organizacion}`);
  check("desvincularse con un viaje en curso (chofer) → 409 con en_curso", r.status === 409 && r.data?.en_curso === id && /viaje en curso/.test(r.data?.error), JSON.stringify(r.data));
  r = await api(tPyme, "GET", `${rutaViajes}/${id2}`);
  check("el 409 no canceló nada: el segundo viaje sigue CONFIRMADO", r.status === 200 && r.data?.estado === "CONFIRMADO", r.data?.estado);

  r = await api(tPyme, "POST", `${rutaViajes}/${id2}/cancelar`, { motivo: "sim: segundo viaje" });
  check("la PyME cancela el segundo viaje → 200", r.status === 200);

  // ---- 4. Ciclo por parada ----
  console.log(bold("\n4. Parada 1 → parada 2"));
  r = await api(tChofer, "POST", `/api/viajes/${id}/confirmar-parada`, { id_parada: p2.id_parada, ...PARADAS[1] });
  check('confirmar la 2 sin salir de la 1 → 400 "toca Salir"', r.status === 400 && /Salir/.test(r.data?.error));

  r = await api(tChofer, "POST", `/api/choferes/viajes/${id}/salir`);
  check("salir de la 1 → EN_RUTA, viaje_finalizado false", r.status === 200 && r.data?.estado === "EN_RUTA" && r.data?.viaje_finalizado === false);

  r = await api(tChofer, "POST", `/api/choferes/viajes/${id}/salir`);
  check('salir en EN_RUTA → 400 "No estas en ninguna parada"', r.status === 400 && /ninguna parada/.test(r.data?.error));

  await manejar(sChofer, id, PARADAS[0], PARADAS[1]);

  // ultima_posicion: el detalle de la PyME trae el ultimo ping (el de manejar
  // termina en la parada 2), para dibujar el camion sin esperar el proximo.
  r = await api(tPyme, "GET", `${rutaViajes}/${id}`);
  const up = r.data?.ultima_posicion;
  check(
    "detalle de la PyME en curso → ultima_posicion { lat, lng, timestamp } = el último ping",
    r.status === 200 && up && Math.abs(up.lat - PARADAS[1].lat) < 1e-6 && Math.abs(up.lng - PARADAS[1].lng) < 1e-6 && typeof up.timestamp === "number",
    JSON.stringify(up),
  );

  r = await api(tChofer, "POST", `/api/viajes/${id}/confirmar-parada`, { id_parada: p3.id_parada, ...PARADAS[2] });
  check('confirmar la 3 salteando la 2 → 400 "Primero tenes que confirmar la parada 2"', r.status === 400 && /parada 2/.test(r.data?.error));

  r = await api(tChofer, "POST", `/api/viajes/${id}/confirmar-parada`, { id_parada: p2.id_parada, ...lejos(PARADAS[1]) });
  check('confirmar la 2 a 1 km → 400 "Estas a Xm"', r.status === 400 && /Estas a/.test(r.data?.error));

  r = await api(tChofer, "POST", `/api/viajes/${id}/confirmar-parada`, { id_parada: p2.id_parada, ...cerca(PARADAS[1]) });
  check("confirmar la 2 a ~20 m → DESCARGANDO, viaje_finalizado false", r.status === 200 && r.data?.estado === "DESCARGANDO" && r.data?.viaje_finalizado === false);
  // Pedido de mobile #5: el ETA tambien le llega al chofer (al confirmar se recalcula en el acto).
  const etaChofer = await esperarEvento(eventosChofer, (e) => e.evento === "eta:actualizar" && e.data?.id_viaje === id, 15_000);
  check(
    "el chofer recibe eta:actualizar de su viaje (con proxima_parada_id y minutos_restantes)",
    Boolean(etaChofer) && etaChofer.data.proxima_parada_id != null && Number.isFinite(etaChofer.data.minutos_restantes),
    JSON.stringify(etaChofer?.data ?? null),
  );

  console.log(bold("\n5. Parada 2 → parada 3 (la última)"));
  r = await api(tChofer, "POST", `/api/choferes/viajes/${id}/salir`);
  check("salir de la 2 → EN_RUTA", r.status === 200 && r.data?.estado === "EN_RUTA");

  await manejar(sChofer, id, PARADAS[1], PARADAS[2]);

  r = await api(tChofer, "POST", `/api/viajes/${id}/confirmar-parada`, { id_parada: p3.id_parada, ...cerca(PARADAS[2]) });
  check(
    bold("confirmar la ÚLTIMA → DESCARGANDO y viaje_finalizado false (ya no finaliza)"),
    r.status === 200 && r.data?.estado === "DESCARGANDO" && r.data?.viaje_finalizado === false,
    JSON.stringify(r.data),
  );

  r = await api(tPyme, "GET", `${rutaViajes}/${id}`);
  check("la PyME lo ve en DESCARGANDO, no FINALIZADO", r.data?.estado === "DESCARGANDO", `estado=${r.data?.estado}`);
  check("el cierre manual todavía no está habilitado (hay hora prevista de fin)", r.data?.cierre?.cierre_manual_habilitado === false && Boolean(r.data?.cierre?.hora_prevista_fin), JSON.stringify(r.data?.cierre));

  // Tarea 5: la PyME no puede finalizar antes de la hora prevista de fin.
  r = await api(tPyme, "POST", `${rutaViajes}/${id}/finalizar`);
  check('la PyME intenta finalizar antes de la hora prevista → 409 "Todavia no se puede finalizar"', r.status === 409 && /Todavia no se puede finalizar/.test(r.data?.error), JSON.stringify(r.data));

  r = await api(tChofer, "PATCH", `/api/viajes/${id}/estado`, { estado: "EN_RUTA" });
  check("PATCH /api/viajes/:id/estado en viaje de PyME → 400", r.status === 400);

  // ---- 6. Finalizar ----
  console.log(bold("\n6. Salir de la última = finalizar"));
  r = await api(tChofer, "POST", `/api/choferes/viajes/${id}/salir`);
  const fin = r.data ?? {};
  check(bold("salir de la última → FINALIZADO, viaje_finalizado true"), r.status === 200 && fin.estado === "FINALIZADO" && fin.viaje_finalizado === true, JSON.stringify(fin));
  // Precio v2 (Parte E): el chofer NO ve precios de un viaje de PyME.
  check("NO trae precio_real (el chofer no ve precios de viajes de PyME)", !("precio_real" in fin), JSON.stringify(Object.keys(fin)));
  check("trae remito_url", typeof fin.remito_url === "string" && fin.remito_url.length > 0);
  check("trae estimado y real", fin.estimado != null && fin.real != null);
  check("real.distancia_km sale del GPS simulado", typeof fin.real?.distancia_km === "number", `real=${JSON.stringify(fin.real)}`);

  r = await api(tChofer, "POST", `/api/choferes/viajes/${id}/salir`);
  check("salir otra vez → 400 o 409 (no finaliza dos veces)", r.status === 400 || r.status === 409);

  r = await api(tChofer, "POST", `/api/viajes/${id}/confirmar-parada`, { id_parada: p3.id_parada, ...cerca(PARADAS[2]) });
  check("confirmar la última de nuevo → 400", r.status === 400);

  r = await api(tPyme, "POST", `${rutaViajes}/${id}/finalizar`);
  check('la PyME intenta finalizar un viaje ya cerrado → 409 "cerrado por el chofer"', r.status === 409 && /cerrado por el chofer/.test(r.data?.error), JSON.stringify(r.data));

  const antes = eventosChofer.length;
  sChofer.emit("conductor:ubicacion", { id_viaje: id, ...PARADAS[2], timestamp: Date.now() });
  await esperar(2000);
  check("ping GPS con el viaje finalizado → se ignora sin error", !eventosChofer.slice(antes).some((e) => e.evento === "error"));

  r = await api(tPyme, "GET", `${rutaViajes}/${id}`);
  const det = r.data ?? {};
  check("detalle de la PyME → FINALIZADO, cerrado por el CHOFER, completo", det.estado === "FINALIZADO" && det.cierre?.cerrado_por === "CHOFER" && det.cierre?.incompleto === false, JSON.stringify(det.cierre));
  check(
    "la PyME ve el precio medido (precio_real = precio_medido, entero) y precio_pagado_pendiente true",
    VERSIONES_PRECIO.includes(det.version_precio) && Number.isInteger(det.precio_real) && det.precio_real === det.precio_medido && det.precio_medido_desglose?.version === det.version_precio && det.precio_pagado === null && det.precio_pagado_pendiente === true,
    JSON.stringify({ version: det.version_precio, precio_real: det.precio_real, precio_medido: det.precio_medido, pendiente: det.precio_pagado_pendiente }),
  );
  r = await api(tChofer, "GET", `/api/choferes/viajes/${id}`);
  check(
    "el detalle del chofer no trae precios, tarifas ni datos del creador",
    r.status === 200 && !Object.keys(r.data ?? {}).some((k) => /precio|tarifa|peaje/.test(k) && k !== "fecha_corte_precio") && !("creador" in (r.data ?? {})) && !("id_creador" in (r.data ?? {})),
    JSON.stringify(Object.keys(r.data ?? {}).filter((k) => /precio|tarifa|peaje|creador/.test(k))),
  );
  check(
    "las paradas del chofer no traen peajes ni el lugar guardado (lista blanca)",
    r.status === 200 && (r.data?.paradas ?? []).length === 3 &&
      r.data.paradas.every((p) => !Object.keys(p).some((k) => /peaje|precio|lugar/.test(k))),
    JSON.stringify((r.data?.paradas ?? []).flatMap((p) => Object.keys(p).filter((k) => /peaje|precio|lugar/.test(k)))),
  );
  const paradas = det.paradas ?? [];
  check(
    "las 3 paradas tienen llegada_real y salida_real",
    paradas.length === 3 && paradas.every((p) => p.llegada_real && p.salida_real),
    JSON.stringify(paradas.map((p) => ({ orden: p.orden, llegada: p.llegada_real, salida: p.salida_real }))),
  );

  r = await api(tPyme, "GET", `${rutaViajes}/${id}/remito`);
  check("remito disponible para la PyME", r.status === 200);

  // ---- 7. Sockets ----
  console.log(bold("\n7. Eventos"));
  const nombres = eventosPyme.map((e) => e.evento);
  console.log(dim(`    PyME: ${[...new Set(nombres)].map((n) => `${n}×${nombres.filter((x) => x === n).length}`).join("  ")}`));
  const finalizados = eventosPyme.filter((e) => e.evento === "viaje:finalizado" && e.data?.id_viaje === id);
  check("viaje:finalizado llegó a la PyME exactamente una vez", finalizados.length === 1, `llegó ${finalizados.length}`);
  const f = finalizados[0]?.data ?? {};
  check("viaje:finalizado trae estimado, real y paradas", f.estimado && f.real && f.paradas);
  check(
    "viaje:finalizado a la PyME trae precio_real, desglose y version_precio de la misma version (3, o 2) y precio_pagado_pendiente true",
    typeof f.precio_real === "number" && VERSIONES_PRECIO.includes(f.version_precio) && f.desglose?.version === f.version_precio && f.precio_pagado_pendiente === true,
    JSON.stringify({ precio_real: f.precio_real, version: f.version_precio, desglose: f.desglose?.version }),
  );
  check(
    "viaje:finalizado trae cerrado_por CHOFER, incompleto false, paradas_no_visitadas [] y fecha_corte_precio",
    f.cerrado_por === "CHOFER" && f.incompleto === false && Array.isArray(f.paradas_no_visitadas) && f.paradas_no_visitadas.length === 0 && Boolean(f.fecha_corte_precio),
    JSON.stringify({ cerrado_por: f.cerrado_por, incompleto: f.incompleto, paradas_no_visitadas: f.paradas_no_visitadas, fecha_corte_precio: f.fecha_corte_precio }),
  );
  const alChofer = await esperarEvento(eventosChofer, (e) => e.evento === "viaje:finalizado" && e.data?.id_viaje === id);
  check("viaje:finalizado también le llega al chofer, con cerrado_por CHOFER", alChofer?.data?.cerrado_por === "CHOFER");
  check(
    "viaje:finalizado del chofer SIN precio_real ni desglose (si con remito_url)",
    alChofer && !("precio_real" in alChofer.data) && !("desglose" in alChofer.data) && typeof alChofer.data.remito_url === "string",
    JSON.stringify(Object.keys(alChofer?.data ?? {})),
  );

  const estados = eventosPyme
    .filter((e) => e.evento === "viaje:estado_cambiado" && e.data?.id_viaje === id)
    .map((e) => `${e.data?.estado_anterior}→${e.data?.estado_nuevo}`);
  console.log(dim(`    estado_cambiado: ${estados.join("  ")}`));
  const SECUENCIA = ["CONFIRMADO→CARGANDO", "CARGANDO→EN_RUTA", "EN_RUTA→DESCARGANDO", "DESCARGANDO→EN_RUTA", "EN_RUTA→DESCARGANDO"];
  check(
    "viaje:estado_cambiado: la secuencia del contrato (salir de la última NO lo emite, solo viaje:finalizado)",
    JSON.stringify(estados) === JSON.stringify(SECUENCIA),
    estados.join(" "),
  );
  check(
    "viaje:estado_cambiado trae estado_anterior, estado_nuevo e id_parada",
    eventosPyme.filter((e) => e.evento === "viaje:estado_cambiado" && e.data?.id_viaje === id).every((e) => e.data.estado_anterior && e.data.estado_nuevo && e.data.id_parada),
  );
  check("hubo mapa:actualizar (el GPS simulado llegó a la PyME)", nombres.includes("mapa:actualizar"));

  // ---- 8. Push y alertas (capacidad 'push-alertas') ----
  console.log(bold("\n8. Push y alertas"));
  const tokenExpo = (quien) => `ExponentPushToken[sim-${quien}-${sufijo}]`;
  for (const [quien, t] of [["pyme", tPyme], ["chofer", tChofer]]) {
    r = await api(t, "POST", "/api/auth/push-token", { token: tokenExpo(quien), plataforma: "android" });
    check(`POST /api/auth/push-token del ${quien} → 200 { registrado: true }`, r.status === 200 && r.data?.registrado === true, JSON.stringify(r.data));
  }
  r = await api(tChofer, "POST", "/api/auth/push-token", { token: tokenExpo("chofer"), plataforma: "android" });
  check("registrar el mismo token dos veces → 200 (idempotente)", r.status === 200);
  r = await api(tChofer, "POST", "/api/auth/push-token", { token: "fcm:no-es-de-expo" });
  check("token que no es de Expo → 400", r.status === 400);
  r = await api(tPyme, "DELETE", "/api/auth/push-token", { token: tokenExpo("chofer") });
  check("borrar el token de OTRO usuario → 200 { eliminado: false } (no lo toca)", r.status === 200 && r.data?.eliminado === false, JSON.stringify(r.data));
  r = await api(tPyme, "DELETE", "/api/auth/push-token", { token: tokenExpo("pyme") });
  check("DELETE /api/auth/push-token (logout) → 200 { eliminado: true }", r.status === 200 && r.data?.eliminado === true, JSON.stringify(r.data));

  // Un tercer viaje que el chofer rechaza: VIAJE_RECHAZADO en el historial de la PyME.
  const fecha3 = new Date(Date.now() + 90 * 60_000).toISOString();
  const viaje3 = exigir(await api(tPyme, "POST", rutaViajes, cuerpo({ fecha_programada: fecha3 })), 201, "crear el tercer viaje");
  const id3 = viaje3.id_viaje;
  estado.viajes.push(id3);
  exigir(await api(tChofer, "POST", `/api/choferes/viajes/${id3}/rechazar`), 200, "rechazar el tercer viaje");
  const nueva = await esperarEvento(eventosPyme, (e) => e.evento === "alerta:nueva" && e.data?.id_viaje === id3);
  check(
    "alerta:nueva a la sala de viajes de la PyME: tipo VIAJE_RECHAZADO, mensaje sin precio, vista false",
    nueva?.data?.tipo === "VIAJE_RECHAZADO" && typeof nueva.data.mensaje === "string" && !/\$|precio/i.test(nueva.data.mensaje) && nueva.data.vista === false,
    JSON.stringify(nueva?.data ?? null),
  );
  check("alerta:nueva NO le llega al chofer", !eventosChofer.some((e) => e.evento === "alerta:nueva"));
  const rutaAlertas = `/api/organizaciones/${org.id_organizacion}/alertas`;
  r = await api(tPyme, "GET", `${rutaAlertas}?id_viaje=${id3}`);
  const alerta = r.data?.alertas?.[0];
  check(
    "GET alertas?id_viaje= → la alerta del rechazo, no vista, con total y no_vistas",
    r.status === 200 && r.data.total === 1 && alerta?.tipo === "VIAJE_RECHAZADO" && alerta.vista === false && r.data.no_vistas >= 1,
    JSON.stringify(r.data),
  );
  r = await api(tChofer, "GET", rutaAlertas);
  check("el chofer no lee el historial de la PyME → 403", r.status === 403);
  r = await api(tPyme, "GET", `${rutaViajes}/${id3}`);
  check("el detalle del viaje trae alertas_count 1", r.status === 200 && r.data?.alertas_count === 1, JSON.stringify({ alertas_count: r.data?.alertas_count }));
  r = await api(tPyme, "PATCH", `${rutaAlertas}/vistas`, { ids: [alerta?.id_alerta] });
  check("PATCH alertas/vistas { ids } → marcadas 1", r.status === 200 && r.data?.marcadas === 1, JSON.stringify(r.data));
  r = await api(tPyme, "PATCH", `${rutaAlertas}/vistas`, { todas: true });
  check("PATCH alertas/vistas { todas: true } → no_vistas 0", r.status === 200 && r.data?.no_vistas === 0, JSON.stringify(r.data));
  r = await api(tPyme, "GET", `${rutaAlertas}?solo_no_vistas=true`);
  check("GET alertas?solo_no_vistas=true → vacío", r.status === 200 && r.data?.alertas?.length === 0 && r.data.no_vistas === 0, JSON.stringify(r.data));
  r = await api(tPyme, "GET", `/api/organizaciones/${org.id_organizacion}/analytics`);
  check(
    "analytics trae alertas { total, viajes_con_alertas, por_tipo } con el rechazo",
    r.status === 200 && r.data?.alertas?.total >= 1 && r.data.alertas.por_tipo?.VIAJE_RECHAZADO >= 1 && r.data.alertas.viajes_con_alertas >= 1,
    JSON.stringify(r.data?.alertas ?? null),
  );

  console.log(`\nViajes ${id} (finalizado), ${id2} (cancelado) y ${id3} (rechazado), PyME ${org.id_organizacion}.`);
}

let cortado = false;
try {
  await recorrido();
} catch (e) {
  cortado = true;
  console.error(bad("\nCortado:"), e.message);
} finally {
  // La base de staging la usan tambien el front, el e2e y las suites: no puede
  // quedar un viaje vivo. Despues se borran las cuentas (tambien si se corto).
  await cancelarVivos().catch((e) => console.error(bad("No se pudieron cancelar los viajes vivos:"), e.message));
  estado.sockets.forEach((s) => s.close());
  await borrarCuentas().catch((e) => {
    fallos++;
    console.error(bad("No se pudieron borrar las cuentas:"), e.message);
  });
}
const codigo = !cortado && fallos === 0 ? 0 : 1;
if (codigo === 0) console.log(ok("Todo OK."));
else if (fallos > 0) console.log(bad(`${fallos} chequeo(s) fallaron.`));
process.exit(codigo);
