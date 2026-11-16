// Test de DUEÑO Y PERMISOS de una PyME.
//
// NO pega contra :3000: levanta su propio server efimero (3981) con el
// marketplace apagado y los peajes de Google apagados (sin llamadas Enterprise).
//
// Casos:
//   1. MATRIZ: cada ruta de /api/organizaciones/:id con el dueño, un miembro sin
//      permisos, uno por cada permiso y un NO miembro. Permitido = cualquier
//      status distinto de 403 (los cuerpos son invalidos o los ids no existen a
//      proposito: no se escribe nada ni se llama a Google); denegado = 403 con el
//      mensaje EXACTO. Mas: datos fiscales y contacto solo para quien corresponde,
//      al dueño no se le cambian permisos, valores desconocidos, ruta de rol
//      borrada, admin y chofer.
//   2. Invitaciones: con permisos elegidos, con los por defecto (VER_VIAJES +
//      ANALYTICS) y una VIEJA sin permisos (NULL en la base) -> membresia SIN
//      permisos (fail-closed). Listado filtrado por tipo.
//   3. Quitar VER_VIAJES: corta el REST en el proximo pedido y los DOS sockets del
//      usuario dejan de recibir eventos al instante; los dos reciben
//      organizacion:permisos_actualizados. Devolverlo los vuelve a sumar.
//   4. Ciclo completo de un viaje: un miembro sin VER_VIAJES (ANALYTICS y uno sin
//      permisos) no recibe NINGUN evento de viajes (chequeo recursivo), el dueño
//      si.
//   5. Analytics sin VER_VIAJES: completo y sin id_viaje / origen / destino en
//      ningun nivel; con VER_VIAJES vienen en los fletes extremos.
//   6. Propiedad: transferir con 5 rondas concurrentes (siempre exactamente un
//      dueño y un RESPONSABLE), transferir vs cambiar permisos, el dueño no se va,
//      el admin reasigna, dueño huerfano resuelto UNA vez con 2 pedidos a la vez.
//   7. Historial de cada accion (dueño), paginado; un miembro -> 403.
//   8. Desvinculacion segura: vista previa desde los dos lados y 409 con viaje en
//      curso desde los dos lados; cancelado el en curso, desvincula.
//
// Acepta numeros de caso: node scripts/test-permisos.js 6 8   (el setup corre
// siempre). Sirve para el protocolo de reversion (ver CLAUDE.md, "Dueño y
// permisos"): sacar un guard y ver su caso en rojo.
//   node scripts/test-permisos.js --restos [--borrar]
//
// LIMPIEZA: borra TODO lo que crea (_limpieza.js, patron -prm-) y lo verifica.
// La DB esta compartida con produccion.
import 'dotenv/config';
import { io as ioClient } from 'socket.io-client';
import prisma from '../src/config/prisma.js';
import redis from '../src/config/redis.js';
import { conServer } from './_server-efimero.js';
import { crearRegistro } from './_limpieza.js';
import { restos } from './restos.js';
import { getToken as loginFirebase, exigirAdminTest } from './_firebase-auth.js';

// El CASO 1b importa el router (src/) en ESTE proceso: sin esto, un SENTRY_DSN
// del .env local inicializaria Sentry en el proceso del test.
process.env.SENTRY_DSN = '';

const PUERTO = 3981;
const RONDAS = Number(process.env.RONDAS) || 5;

const ENV_BASE = {
  RESERVA_BARRIDO_ARRANQUE: '0',
  VENCIMIENTO_BARRIDO_ARRANQUE: '0',
  CIERRE_BARRIDO_ARRANQUE: '0',
  ANTICIPACION_MINIMA_MINUTOS: '0',
  VENTANA_INICIO_ANTES_MINUTOS: '60',
  VENTANA_INICIO_DESPUES_MINUTOS: '90',
  MARKETPLACE_HABILITADO: 'false',
  CALIFICACIONES_HABILITADAS: 'false',
  INVITACION_INTENTOS_MAX: '1000',
  RADIO_CONFIRMACION_METROS: '50',
  PEAJES_GOOGLE_HABILITADO: 'false',
  MAX_ORGANIZACIONES_POR_USUARIO: '1',
};

const SOLO = process.argv.slice(2).map(Number).filter(Number.isFinite);
const correr = (n) => SOLO.length === 0 || SOLO.includes(n);

const S = String(Date.now());
const PASS = 'test123456';
const LIC = '2030-01-01T00:00:00.000Z';
const ID_NO_EXISTE = 2147483000;

const ORIGEN = { lat: -34.6037, lng: -58.3816, direccion: 'Plaza de Mayo, CABA' };
const DESTINO = { lat: -34.5895, lng: -58.3974, direccion: 'Recoleta, CABA' };

const MSG = {
  NO_MIEMBRO: 'No perteneces a esta PyME',
  DUENO: 'Solo el dueño de la PyME puede hacer esto',
  VER: 'No tenés permiso para ver los viajes de esta PyME',
  GEST: 'No tenés permiso para gestionar los viajes de esta PyME',
  ANALYTICS: 'No tenés permiso para ver los analytics de esta PyME',
  CHOFERES: 'No tenés permiso para gestionar los choferes de esta PyME',
  DUENO_NO_SE_VA: 'Sos el dueño de esta PyME: transferí la propiedad antes de irte.',
  EN_CURSO_PYME: 'El chofer tiene un viaje en curso: cancelalo o esperá a que termine para desvincularlo.',
  EN_CURSO_CHOFER: 'Tenés un viaje en curso con esta PyME: terminalo antes de desvincularte.',
};

const emailsCreados = [];
const orgsCreadas = new Set();
const viajesCreados = new Set();
const sockets = [];

// -- Helpers ----------------------------------------------------------------

const pasos = [];
function paso(nombre, ok, detalle = '') {
  pasos.push({ nombre, ok: Boolean(ok), detalle });
  console.log(`  ${ok ? '✅' : '❌'} ${nombre}${detalle ? '  →  ' + detalle : ''}`);
}
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const titulo = (t) => console.log(`\n-- ${t} ${'-'.repeat(Math.max(0, 60 - t.length))}\n`);
const getToken = (email, password = PASS) => loginFirebase(email, password);
const ADMIN_TEST = exigirAdminTest();

let BASE = `http://localhost:${PUERTO}`;

async function api(method, path, body, token, base = BASE) {
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      ...(body !== undefined && body !== null ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    return { status: 0, data: { error: `fetch fallo: ${e.message}` }, crudo: '' };
  }
  const crudo = await res.text();
  let data;
  try {
    data = JSON.parse(crudo);
  } catch {
    data = { error: `Respuesta no-JSON (${res.status})` };
  }
  return { status: res.status, data, crudo };
}
const r2s = (r) => `${r.status} ${r.crudo.slice(0, 180)}`;

const MULT = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
function cuitValido(n) {
  for (let k = 0; ; k++) {
    const base = '30' + String((Number(S.slice(-6)) * 100 + n * 7 + k + 31) % 1e8).padStart(8, '0');
    const suma = MULT.reduce((a, m, i) => a + m * Number(base[i]), 0);
    const dv = 11 - (suma % 11);
    if (dv === 10) continue;
    return base + (dv === 11 ? 0 : dv);
  }
}

let nUsuario = 0;
async function nuevoUsuario(tipo, etiqueta) {
  nUsuario++;
  const email = `${etiqueta}-prm-${S}-${nUsuario}@test.com`.toLowerCase();
  const datos = {
    nombre: etiqueta,
    apellido: 'Prm',
    dni: S.slice(-7) + String(nUsuario).padStart(2, '0'),
    email,
    contrasena: PASS,
    telefono: `+54911${S.slice(-4)}${String(nUsuario).padStart(4, '0')}`,
    ...(tipo === 'conductor' ? { nro_licencia: `LPR${nUsuario}${S.slice(-4)}`, licencia_vencimiento: LIC } : {}),
  };
  emailsCreados.push(email);
  const r = await api('POST', tipo === 'cliente' ? '/api/auth/registro-cliente' : '/api/auth/registro-conductor', datos);
  if (r.status !== 201) throw new Error(`registro ${tipo} ${email} fallo: ${r2s(r)}`);
  const token = await getToken(email);
  const u = await prisma.usuario.findUnique({ where: { email }, include: { conductor: true } });
  return { email, token, id_usuario: u.id_usuario, id_conductor: u.conductor?.id_conductor ?? null, nombre: etiqueta };
}
async function nuevosUsuarios(tipo, etiquetas) {
  const out = [];
  for (let i = 0; i < etiquetas.length; i += 4) {
    out.push(...(await Promise.all(etiquetas.slice(i, i + 4).map((e) => nuevoUsuario(tipo, e)))));
  }
  return out;
}

async function crearOrgOk(u, nombre, cuit) {
  const r = await api('POST', '/api/organizaciones', { nombre, cuit }, u.token);
  if (r.status !== 201) throw new Error(`crear PyME fallo: ${r2s(r)}`);
  orgsCreadas.add(r.data.id_organizacion);
  return r.data.id_organizacion;
}
const invitar = (u, idOrg, tipo, permisos) =>
  api('POST', `/api/organizaciones/${idOrg}/invitaciones`, { tipo, ...(permisos !== undefined ? { permisos } : {}) }, u.token);
async function invitarOk(u, idOrg, tipo, permisos) {
  const r = await invitar(u, idOrg, tipo, permisos);
  if (r.status !== 201) throw new Error(`invitar ${tipo} fallo: ${r2s(r)}`);
  return r.data;
}
const canjear = (u, codigo) => api('POST', '/api/invitaciones/canjear', { codigo }, u.token);
async function canjearOk(u, codigo) {
  const r = await canjear(u, codigo);
  if (r.status !== 200) throw new Error(`canje fallo: ${r2s(r)}`);
  return r.data;
}
async function sumarMiembro(dueno, idOrg, u, permisos) {
  return canjearOk(u, (await invitarOk(dueno, idOrg, 'MIEMBRO', permisos)).codigo);
}
const vincular = async (dueno, idOrg, k) => canjearOk(k, (await invitarOk(dueno, idOrg, 'CHOFER')).codigo);

let nPatente = 0;
async function vehiculoOk(k) {
  nPatente++;
  const r = await api(
    'POST',
    '/api/conductores/mis-vehiculos',
    { patente: `P${S.slice(-4)}${String(nPatente).padStart(2, '0')}`, marca: 'Fiat', modelo: 'Fiorino', anio: 2020, color: 'Blanco', tipo_vehiculo: 'Utilitario', condiciones: [] },
    k.token
  );
  if (r.status !== 201) throw new Error(`vehiculo fallo: ${r2s(r)}`);
  return r.data.id_vehiculo;
}

const setPermisos = (actor, idOrg, idUsuario, permisos) =>
  api('PUT', `/api/organizaciones/${idOrg}/miembros/${idUsuario}/permisos`, { permisos }, actor.token);
const transferir = (actor, idOrg, idUsuario) =>
  api('POST', `/api/organizaciones/${idOrg}/transferir`, { id_usuario: idUsuario }, actor.token);
const salir = (u, idOrg) => api('POST', `/api/organizaciones/${idOrg}/salir`, null, u.token);
const duenoDe = async (id) => (await prisma.organizacion.findUnique({ where: { id_organizacion: id }, select: { id_dueno: true } })).id_dueno;
const responsables = (id) => prisma.miembroOrganizacion.count({ where: { id_organizacion: id, activo: true, rol: 'RESPONSABLE' } });
const membresia = (id_organizacion, id_usuario) =>
  prisma.miembroOrganizacion.findFirst({ where: { id_organizacion, id_usuario, activo: true } });
const hoyLocal = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
const enMin = (n) => new Date(Date.now() + n * 60000).toISOString();

async function crearViajeOk(u, idOrg, k) {
  const r = await api(
    'POST',
    `/api/organizaciones/${idOrg}/viajes`,
    { id_conductor: k.id_conductor, fecha_programada: enMin(2), motivo: 'Test permisos', descripcion: 'Prueba', paradas: [ORIGEN, DESTINO] },
    u.token
  );
  if (r.status !== 201) throw new Error(`crear viaje fallo: ${r2s(r)}`);
  viajesCreados.add(r.data.id_viaje);
  return r.data.id_viaje;
}
async function okOFalla(promesa, que) {
  const r = await promesa;
  if (r.status !== 200) throw new Error(`${que} fallo: ${r2s(r)}`);
  return r;
}
const confirmar = (k, id, id_vehiculo) => api('POST', `/api/choferes/viajes/${id}/confirmar`, { id_vehiculo }, k.token);
const iniciar = (k, id) => api('POST', `/api/choferes/viajes/${id}/iniciar`, { lat: ORIGEN.lat, lng: ORIGEN.lng }, k.token);
const salirParada = (k, id) => api('POST', `/api/choferes/viajes/${id}/salir`, null, k.token);
const cancelarPyme = (u, idOrg, id) => api('POST', `/api/organizaciones/${idOrg}/viajes/${id}/cancelar`, {}, u.token);

// Busca CLAVES en cualquier nivel de un JSON.
function clavesProfundas(obj, acc = new Set()) {
  if (Array.isArray(obj)) obj.forEach((x) => clavesProfundas(x, acc));
  else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      acc.add(k);
      clavesProfundas(v, acc);
    }
  }
  return acc;
}

// -- Sockets ------------------------------------------------------------------

function conectar(token) {
  return new Promise((resolve, reject) => {
    const s = ioClient(BASE, { auth: { token: 'Bearer ' + token }, reconnection: false });
    s.on('connect', () => resolve(s));
    s.on('connect_error', (e) => reject(new Error(`Socket connect_error: ${e.message}`)));
    setTimeout(() => reject(new Error('Timeout al conectar socket (8s)')), 8000);
  });
}
async function espia(token) {
  const socket = await conectar(token);
  sockets.push(socket);
  const eventos = [];
  socket.onAny((ev, d) => eventos.push({ ev, d }));
  return { socket, eventos };
}
// Todo lo que un miembro sin VER_VIAJES NO puede recibir.
const EVENTO_DE_VIAJES = /^(viaje|mapa|costo|eta|alerta|ruta|parada|serie):/;
const eventosDeViajes = (esp) =>
  esp.eventos.filter((e) => EVENTO_DE_VIAJES.test(e.ev) || clavesProfundas(e.d).has('id_viaje'));
async function esperarEvento(esp, pred, ms = 5000) {
  const limite = Date.now() + ms;
  while (Date.now() < limite) {
    if (esp.eventos.some(pred)) return true;
    await esperar(100);
  }
  return false;
}
async function ping(esp, id_viaje, pos) {
  esp.socket.emit('conductor:ubicacion', { id_viaje, lat: pos.lat, lng: pos.lng, timestamp: Date.now() });
  await esperar(700);
}

// -- Limpieza -----------------------------------------------------------------

async function limpiar() {
  for (const s of sockets) s.disconnect();
  const reg = crearRegistro(`-prm-${S}-`);
  emailsCreados.forEach(reg.email);
  orgsCreadas.forEach(reg.org);
  viajesCreados.forEach(reg.viaje);
  return (await reg.limpiar()).ok;
}

// -- CASO 1: matriz -------------------------------------------------------------

// req: MIEMBRO | DUENO | VER | GEST | ANALYTICS | CHOFERES | CHOF_O_GEST | INV_MIEMBRO | INV_CHOFER
function permitido(actor, req) {
  const p = new Set(actor.efectivos);
  switch (req) {
    case 'MIEMBRO': return true;
    case 'DUENO': case 'INV_MIEMBRO': return actor.dueno;
    case 'VER': return actor.dueno || p.has('VER_VIAJES');
    case 'GEST': return actor.dueno || p.has('GESTIONAR_VIAJES');
    case 'ANALYTICS': return actor.dueno || p.has('ANALYTICS');
    case 'CHOFERES': case 'INV_CHOFER': return actor.dueno || p.has('CHOFERES');
    case 'CHOF_O_GEST': return actor.dueno || p.has('CHOFERES') || p.has('GESTIONAR_VIAJES');
    default: throw new Error(req);
  }
}
const mensajeDe = (req) =>
  ({ DUENO: MSG.DUENO, INV_MIEMBRO: MSG.DUENO, VER: MSG.VER, GEST: MSG.GEST, ANALYTICS: MSG.ANALYTICS, CHOFERES: MSG.CHOFERES, INV_CHOFER: MSG.CHOFERES, CHOF_O_GEST: MSG.CHOFERES })[req];

function rutasMatriz(A) {
  const X = ID_NO_EXISTE;
  const v = `/api/organizaciones/${A}`;
  return [
    ['GET', v, null, 'MIEMBRO'],
    ['PUT', v, {}, 'DUENO'],
    ['GET', `${v}/miembros`, null, 'MIEMBRO'],
    ['PUT', `${v}/miembros/${X}/permisos`, { permisos: [] }, 'DUENO'],
    ['DELETE', `${v}/miembros/${X}`, null, 'DUENO'],
    ['POST', `${v}/transferir`, { id_usuario: X }, 'DUENO'],
    ['GET', `${v}/permisos/historial`, null, 'DUENO'],
    ['POST', `${v}/invitaciones`, { tipo: 'MIEMBRO', permisos: ['NO_EXISTE'] }, 'INV_MIEMBRO'],
    ['POST', `${v}/invitaciones`, { tipo: 'CHOFER', permisos: [] }, 'INV_CHOFER'],
    ['GET', `${v}/invitaciones`, null, 'INV_CHOFER'],
    ['DELETE', `${v}/invitaciones/${X}`, null, 'INV_CHOFER'],
    ['GET', `${v}/choferes`, null, 'CHOF_O_GEST'],
    ['GET', `${v}/choferes/${X}/desvinculacion`, null, 'CHOFERES'],
    ['DELETE', `${v}/choferes/${X}`, null, 'CHOFERES'],
    ['GET', `${v}/analytics`, null, 'ANALYTICS'],
    ['POST', `${v}/viajes`, {}, 'GEST'],
    ['POST', `${v}/viajes/estimar-precio`, {}, 'GEST'],
    ['GET', `${v}/viajes/precio-pagado/pendientes`, null, 'VER'],
    ['GET', `${v}/viajes`, null, 'VER'],
    ['GET', `${v}/viajes/${X}`, null, 'VER'],
    ['PUT', `${v}/viajes/${X}`, {}, 'GEST'],
    ['POST', `${v}/viajes/${X}/reasignar`, {}, 'GEST'],
    ['POST', `${v}/viajes/${X}/cancelar`, {}, 'GEST'],
    ['POST', `${v}/viajes/${X}/finalizar`, null, 'GEST'],
    ['GET', `${v}/viajes/${X}/costo-acumulado`, null, 'VER'],
    ['GET', `${v}/viajes/${X}/remito`, null, 'VER'],
    ['GET', `${v}/viajes/${X}/precio-pagado`, null, 'VER'],
    ['PUT', `${v}/viajes/${X}/precio-pagado`, {}, 'GEST'],
    ['GET', `${v}/lugares`, null, 'VER'],
    ['POST', `${v}/lugares`, {}, 'GEST'],
    ['PUT', `${v}/lugares/${X}`, {}, 'GEST'],
    ['DELETE', `${v}/lugares/${X}`, null, 'GEST'],
    ['POST', `${v}/series`, {}, 'GEST'],
    ['GET', `${v}/series`, null, 'VER'],
    ['GET', `${v}/series/${X}`, null, 'VER'],
    ['POST', `${v}/series/${X}/cancelar`, null, 'GEST'],
  ];
}

async function caso1(ctx) {
  titulo('CASO 1: matriz de permisos (cada ruta x cada actor)');
  const { A, actores, NOM } = ctx;
  const rutas = rutasMatriz(A);
  let fallas = [];
  let checks = 0;
  for (const [m, p, body, req] of rutas) {
    const rs = await Promise.all([...actores, NOM].map((a) => api(m, p, body, a.token)));
    actores.forEach((a, i) => {
      checks++;
      const r = rs[i];
      if (permitido(a, req)) {
        if (r.status === 403 || r.status === 401 || r.status === 0 || r.status >= 500) fallas.push(`${a.nombre} ${m} ${p}: esperaba permitido, ${r2s(r)}`);
      } else if (r.status !== 403 || r.data.error !== mensajeDe(req)) {
        fallas.push(`${a.nombre} ${m} ${p}: esperaba 403 "${mensajeDe(req)}", ${r2s(r)}`);
      }
    });
    checks++;
    const rn = rs[actores.length];
    if (rn.status !== 403 || rn.data.error !== MSG.NO_MIEMBRO) fallas.push(`NO_MIEMBRO ${m} ${p}: ${r2s(rn)}`);
  }
  paso(`CASO 1a: ${rutas.length} rutas x ${actores.length + 1} actores (${checks} checks), permitido o 403 con el mensaje exacto`, fallas.length === 0, fallas.slice(0, 6).join(' ‖ '));

  // Los requisitos de la matriz tienen que coincidir con las rutas reales: si
  // alguien agrega una ruta, el unit test del router la exige con requisito,
  // y aca se cuenta que la matriz no se quede corta.
  const { default: router } = await import('../src/routes/organizaciones.routes.js');
  const reales = router.stack.filter((c) => c.route).flatMap((c) => Object.keys(c.route.methods).map((mm) => `${mm.toUpperCase()} ${c.route.path}`));
  const normal = (k) => k.replace(/:[a-zA-Z]+/g, ':x').replace(/\/$/, '');
  const cubiertas = new Set(
    rutas.map(([m, p]) => normal(`${m} ${p.replace(`/api/organizaciones/${A}`, '/:id').replace(/\/2147483000/g, '/:x')}`))
  );
  const faltan = reales.filter((k) => k !== 'POST /' && k !== 'POST /:id/salir').filter((k) => !cubiertas.has(normal(k)));
  paso('CASO 1b: la matriz cubre TODAS las rutas del router (salvo crear y salir, que van aparte)', faltan.length === 0, faltan.join(', '));

  const { D, M0, MV, MG } = ctx;
  const [gD, gG, g0, gV] = await Promise.all([D, MG, M0, MV].map((u) => api('GET', `/api/organizaciones/${A}`, null, u.token)));
  paso(
    'CASO 1c: GET /:id → todos ven nombre, dueño, es_dueno y mis_permisos; CUIT solo el dueño y GESTIONAR_VIAJES',
    gD.data.cuit && gG.data.cuit && !('cuit' in g0.data) && !('cuit' in gV.data) && g0.data.dueno?.id_usuario === D.id_usuario &&
      gD.data.es_dueno === true && gD.data.mi_rol === 'RESPONSABLE' && g0.data.es_dueno === false && g0.data.mi_rol === 'MIEMBRO' &&
      JSON.stringify(g0.data.mis_permisos) === '[]' && JSON.stringify(gG.data.mis_permisos) === '["VER_VIAJES","GESTIONAR_VIAJES"]',
    `${r2s(g0)}`
  );
  const [lD, l0] = await Promise.all([D, M0].map((u) => api('GET', `/api/organizaciones/${A}/miembros`, null, u.token)));
  paso(
    'CASO 1d: miembros → email y telefono SOLO para el dueño; permisos de cada uno para todos',
    lD.data.every((m) => 'email' in m && 'telefono' in m) && l0.data.every((m) => !('email' in m) && !('telefono' in m) && Array.isArray(m.permisos)) &&
      l0.data.find((m) => m.id_usuario === MG.id_usuario)?.permisos_efectivos.includes('VER_VIAJES'),
    r2s(l0)
  );
  const alDueno = await setPermisos(D, A, D.id_usuario, []);
  paso('CASO 1e: al dueño no se le cambian los permisos → 400', alDueno.status === 400 && /dueño/.test(alDueno.data.error), r2s(alDueno));
  const desconocido = await setPermisos(D, A, M0.id_usuario, ['VER_VIAJES', 'ADMIN']);
  const sinLista = await setPermisos(D, A, M0.id_usuario, null);
  paso('CASO 1f: permisos con un valor desconocido / sin lista → 400', desconocido.status === 400 && /Permiso desconocido/.test(desconocido.data.error) && sinLista.status === 400, `${r2s(desconocido)} | ${sinLista.status}`);
  const rol = await api('PUT', `/api/organizaciones/${A}/miembros/${M0.id_usuario}/rol`, { rol: 'RESPONSABLE' }, D.token);
  paso('CASO 1g: la ruta de rol ya no existe → 404', rol.status === 404, r2s(rol));
  const invChoferConPermisos = await invitar(D, A, 'CHOFER', ['VER_VIAJES']);
  paso('CASO 1h: permisos en una invitacion de CHOFER → 400', invChoferConPermisos.status === 400, r2s(invChoferConPermisos));
  const adminNo = await api('PUT', `/api/admin/organizaciones/${A}/dueno`, { id_usuario: M0.id_usuario }, D.token);
  paso('CASO 1i: PUT /api/admin/organizaciones/:id/dueno sin ser ADMIN → 403', adminNo.status === 403, r2s(adminNo));
  const previaCliente = await api('GET', `/api/choferes/mis-organizaciones/${A}/desvinculacion`, null, D.token);
  const previaNoVinc = await api('GET', `/api/choferes/mis-organizaciones/${A}/desvinculacion`, null, ctx.K9.token);
  paso('CASO 1j: vista previa del chofer → 403 a un CLIENTE, 404 a un chofer no vinculado', previaCliente.status === 403 && previaNoVinc.status === 404, `${previaCliente.status} ${previaNoVinc.status}`);
  const salirDueno = await salir(D, A);
  paso('CASO 1k: POST /salir del dueño → 409 con el mensaje', salirDueno.status === 409 && salirDueno.data.error === MSG.DUENO_NO_SE_VA, r2s(salirDueno));
}

// -- CASO 2: invitaciones -------------------------------------------------------

async function caso2(ctx) {
  titulo('CASO 2: invitaciones con permisos');
  const { A, D, MC, nuevos } = ctx;
  const [IE, ID_, IV] = nuevos;
  const elegida = await invitarOk(D, A, 'MIEMBRO', ['CHOFERES', 'GESTIONAR_VIAJES']);
  paso('CASO 2a: la respuesta de crear trae los permisos elegidos (normalizados)', JSON.stringify(elegida.permisos) === '["GESTIONAR_VIAJES","CHOFERES"]', JSON.stringify(elegida));
  const canjeE = await canjearOk(IE, elegida.codigo);
  const mE = await membresia(A, IE.id_usuario);
  paso(
    'CASO 2b: canjear la elegida → membresia con esos permisos y respuesta con mis_permisos efectivos',
    JSON.stringify(mE.permisos) === '["GESTIONAR_VIAJES","CHOFERES"]' && mE.permisos_actualizados_en !== null &&
      JSON.stringify(canjeE.organizacion.mis_permisos) === '["VER_VIAJES","GESTIONAR_VIAJES","CHOFERES"]' && canjeE.organizacion.es_dueno === false,
    JSON.stringify(canjeE.organizacion)
  );
  const porDefecto = await invitarOk(D, A, 'MIEMBRO');
  await canjearOk(ID_, porDefecto.codigo);
  const mD = await membresia(A, ID_.id_usuario);
  paso('CASO 2c: sin permisos en el body → VER_VIAJES + ANALYTICS', JSON.stringify(mD.permisos) === '["VER_VIAJES","ANALYTICS"]', JSON.stringify(mD.permisos));
  // Invitacion VIEJA (la creo el codigo de prod: sin permisos; NULL en la base).
  const vieja = await invitarOk(D, A, 'MIEMBRO', ['GESTIONAR_VIAJES']);
  await prisma.$executeRaw`UPDATE invitaciones SET permisos = NULL WHERE id_invitacion = ${vieja.id_invitacion}`;
  await canjearOk(IV, vieja.codigo);
  const mV = await membresia(A, IV.id_usuario);
  const verViajes = await api('GET', `/api/organizaciones/${A}/viajes`, null, IV.token);
  const verOrg = await api('GET', `/api/organizaciones/${A}`, null, IV.token);
  paso(
    'CASO 2d: invitacion vieja sin permisos (NULL) → membresia SIN permisos: 403 en viajes, GET /:id con mis_permisos []',
    JSON.stringify(mV.permisos) === '[]' && verViajes.status === 403 && verOrg.status === 200 && JSON.stringify(verOrg.data.mis_permisos) === '[]',
    `${JSON.stringify(mV.permisos)} ${verViajes.status} ${verOrg.status}`
  );
  // Fila de miembro con permisos NULL (la columna lo acepta): sin permisos.
  await prisma.$executeRaw`UPDATE miembros_organizacion SET permisos = NULL WHERE id_miembro = ${mD.id_miembro}`;
  const conNull = await api('GET', `/api/organizaciones/${A}/viajes`, null, ID_.token);
  const orgNull = await api('GET', `/api/organizaciones/${A}`, null, ID_.token);
  paso('CASO 2e: membresia con permisos NULL en la base → sin permisos (403 en viajes)', conNull.status === 403 && JSON.stringify(orgNull.data.mis_permisos) === '[]', `${conNull.status} ${JSON.stringify(orgNull.data.mis_permisos)}`);
  await invitarOk(D, A, 'CHOFER');
  const pendiente = await invitarOk(D, A, 'MIEMBRO', ['ANALYTICS']);
  const [lD, lC] = await Promise.all([D, MC].map((u) => api('GET', `/api/organizaciones/${A}/invitaciones`, null, u.token)));
  const deMiembro = lD.data.find((i) => i.id_invitacion === pendiente.id_invitacion);
  paso(
    'CASO 2f: listado → el dueño ve MIEMBRO (con permisos) y CHOFER; CHOFERES solo CHOFER',
    lD.status === 200 && deMiembro && JSON.stringify(deMiembro.permisos) === '["ANALYTICS"]' && lD.data.some((i) => i.tipo === 'CHOFER') &&
      lC.status === 200 && lC.data.length > 0 && lC.data.every((i) => i.tipo === 'CHOFER' && !('permisos' in i)),
    `dueño=${lD.data.map((i) => i.tipo)} choferes=${lC.data.map((i) => i.tipo)}`
  );
  const revMiembro = await api('DELETE', `/api/organizaciones/${A}/invitaciones/${pendiente.id_invitacion}`, null, MC.token);
  paso('CASO 2g: CHOFERES no revoca una de MIEMBRO → 403 "Solo el dueño"', revMiembro.status === 403 && revMiembro.data.error === MSG.DUENO, r2s(revMiembro));
}

// -- CASO 3: quitar VER_VIAJES ----------------------------------------------------

async function caso3(ctx) {
  titulo('CASO 3: quitar VER_VIAJES corta REST y socket al instante (2 sockets)');
  const { A, D, MV, K1 } = ctx;
  const s1 = await espia(MV.token);
  const s2 = await espia(MV.token);
  await esperar(500);
  const id1 = await crearViajeOk(D, A, K1);
  const llegaron = await Promise.all([s1, s2].map((s) => esperarEvento(s, (e) => e.ev === 'viaje:asignado' && e.d?.id_viaje === id1)));
  paso('CASO 3a: con VER_VIAJES los dos sockets reciben viaje:asignado', llegaron.every(Boolean), String(llegaron));

  const corte = await setPermisos(D, A, MV.id_usuario, ['ANALYTICS']);
  const avisos = await Promise.all(
    [s1, s2].map((s) => esperarEvento(s, (e) => e.ev === 'organizacion:permisos_actualizados' && JSON.stringify(e.d?.permisos) === '["ANALYTICS"]'))
  );
  paso('CASO 3b: el dueño le quita VER_VIAJES → 200 y los dos sockets reciben permisos_actualizados', corte.status === 200 && avisos.every(Boolean), `${r2s(corte)} | ${avisos}`);
  const rest = await api('GET', `/api/organizaciones/${A}/viajes`, null, MV.token);
  paso('CASO 3c: el REST se corta en el proximo pedido → 403', rest.status === 403 && rest.data.error === MSG.VER, r2s(rest));
  const antes = [s1.eventos.length, s2.eventos.length];
  await okOFalla(cancelarPyme(D, A, id1), 'cancelar');
  await esperar(1500);
  const nuevos = [s1, s2].map((s, i) => s.eventos.slice(antes[i]).filter((e) => EVENTO_DE_VIAJES.test(e.ev)));
  paso('CASO 3d: un cambio del viaje despues del corte → NINGUN evento en ninguno de los dos sockets', nuevos.every((n) => n.length === 0), nuevos.map((n) => n.map((e) => e.ev).join(',')).join(' | '));
  const s3 = await espia(MV.token);
  await esperar(500);
  const id2 = await crearViajeOk(D, A, K1);
  await esperar(1500);
  paso('CASO 3e: un socket nuevo (conectado sin VER_VIAJES) tampoco entra a la sala', !s3.eventos.some((e) => e.d?.id_viaje === id2), s3.eventos.map((e) => e.ev).join(','));
  const vuelve = await setPermisos(D, A, MV.id_usuario, ['VER_VIAJES', 'ANALYTICS']);
  await esperar(300);
  await okOFalla(cancelarPyme(D, A, id2), 'cancelar');
  const vuelven = await Promise.all([s1, s2, s3].map((s) => esperarEvento(s, (e) => e.ev === 'viaje:cancelado' && e.d?.id_viaje === id2)));
  paso('CASO 3f: devolverle VER_VIAJES lo vuelve a sumar en los tres sockets', vuelve.status === 200 && vuelven.every(Boolean), String(vuelven));
}

// -- CASO 4: ciclo completo sin VER_VIAJES ----------------------------------------

async function caso4(ctx) {
  titulo('CASO 4: ciclo completo — un miembro sin VER_VIAJES no recibe NADA de viajes');
  const { A, D, MA, M0, K1, vK1 } = ctx;
  const [sD, sA, s0, sK] = await Promise.all([D, MA, M0, K1].map((u) => espia(u.token)));
  await esperar(500);
  const id = await crearViajeOk(D, A, K1);
  await okOFalla(confirmar(K1, id, vK1), 'confirmar');
  await okOFalla(iniciar(K1, id), 'iniciar');
  await ping(sK, id, ORIGEN);
  await okOFalla(salirParada(K1, id), 'salir 1');
  await ping(sK, id, DESTINO);
  const paradas = await prisma.parada.findMany({ where: { id_viaje: id }, orderBy: { orden: 'asc' } });
  await okOFalla(
    api('POST', `/api/viajes/${id}/confirmar-parada`, { id_parada: paradas[1].id_parada, lat: DESTINO.lat, lng: DESTINO.lng }, K1.token),
    'confirmar parada 2'
  );
  await okOFalla(salirParada(K1, id), 'salir ultima');
  ctx.finalizado = id;
  const finD = await esperarEvento(sD, (e) => e.ev === 'viaje:finalizado' && e.d?.id_viaje === id, 6000);
  await esperar(1000);
  const delDueno = new Set(sD.eventos.filter((e) => EVENTO_DE_VIAJES.test(e.ev)).map((e) => e.ev));
  paso('CASO 4a: control positivo — el dueño recibe el ciclo (asignado, confirmado, estado_cambiado, mapa, finalizado)', finD && ['viaje:asignado', 'viaje:confirmado', 'viaje:estado_cambiado', 'mapa:actualizar', 'viaje:finalizado'].every((e) => delDueno.has(e)), [...delDueno].join(','));
  const deA = eventosDeViajes(sA);
  const de0 = eventosDeViajes(s0);
  paso(
    'CASO 4b: ANALYTICS y sin permisos → CERO eventos de viajes (ni id_viaje en ningun payload, recursivo)',
    deA.length === 0 && de0.length === 0,
    `analytics=${deA.map((e) => e.ev).join(',')} sin=${de0.map((e) => e.ev).join(',')}`
  );
}

// -- CASO 5: analytics -------------------------------------------------------------

async function caso5(ctx) {
  titulo('CASO 5: analytics sin VER_VIAJES');
  const { A, D, MA, MV } = ctx;
  const hoy = hoyLocal();
  const q = `?desde=${hoy}&hasta=${hoy}`;
  const [rA, rD, rV] = await Promise.all([MA, D, MV].map((u) => api('GET', `/api/organizaciones/${A}/analytics${q}`, null, u.token)));
  const claves = clavesProfundas(rA.data);
  const enDb = await prisma.viaje.count({ where: { id_organizacion: A, fecha_programada: { gte: new Date(Date.now() - 36 * 3600e3) } } });
  paso(
    'CASO 5a: ANALYTICS sin VER_VIAJES → 200 completo',
    rA.status === 200 && rA.data.finalizados >= 1 && rA.data.solicitados === enDb && Array.isArray(rA.data.evolucion) && rA.data.flete_mas_caro?.monto >= 0 &&
      rA.data.gasto_por_zona && rA.data.periodo_anterior && rA.data.rango.agrupar === 'dia',
    r2s(rA)
  );
  paso(
    'CASO 5b: y en NINGUN lugar de la respuesta aparece id_viaje, origen ni destino',
    !claves.has('id_viaje') && !claves.has('origen') && !claves.has('destino'),
    [...claves].filter((k) => /viaje|origen|destino/.test(k)).join(',')
  );
  paso(
    'CASO 5c: con VER_VIAJES (dueño y un miembro con VER_VIAJES + ANALYTICS) los fletes extremos traen id_viaje, origen y destino',
    rD.status === 200 && rD.data.flete_mas_caro?.id_viaje && typeof rD.data.flete_mas_caro.origen === 'string' && 'destino' in rD.data.flete_mas_barato &&
      rV.status === 200 && rV.data.flete_mas_caro?.id_viaje === rD.data.flete_mas_caro.id_viaje,
    `${JSON.stringify(rD.data.flete_mas_caro)} | MV ${rV.status}`
  );
  const mal = await api('GET', `/api/organizaciones/${A}/analytics?desde=2026-11-10&hasta=2026-11-01`, null, MA.token);
  const todo = await api('GET', `/api/organizaciones/${A}/analytics?hasta=${hoy}`, null, MA.token);
  paso('CASO 5d: desde > hasta → 400; "Todo" (sin desde) → periodo_anterior null', mal.status === 400 && todo.status === 200 && todo.data.rango.todo === true && todo.data.periodo_anterior === null, `${r2s(mal)} | ${todo.status}`);
}

// -- CASO 6: propiedad ---------------------------------------------------------------

async function caso6(ctx) {
  const { T1, T2, T3, C } = ctx;
  titulo(`CASO 6: transferir en carrera (${RONDAS} rondas) y dueño huerfano`);
  let ok = true;
  const det = [];
  for (let r = 0; r < RONDAS; r++) {
    const rs = await Promise.all([transferir(T1, C, T2.id_usuario), transferir(T1, C, T3.id_usuario)]);
    const ganadores = rs.filter((x) => x.status === 200);
    const perdedor = rs.find((x) => x.status !== 200);
    const dueno = await duenoDe(C);
    const resp = await responsables(C);
    const exT1 = await membresia(C, T1.id_usuario);
    const coherente = ganadores.length === 1 && [409, 403].includes(perdedor?.status) && [T2.id_usuario, T3.id_usuario].includes(dueno) && resp === 1 &&
      exT1.rol === 'MIEMBRO' && exT1.permisos.length === 4;
    ok &&= coherente;
    det.push(`r${r + 1}:${rs.map((x) => x.status).join(',')}/resp=${resp}`);
    const nuevo = dueno === T2.id_usuario ? T2 : T3;
    const back = await transferir(nuevo, C, T1.id_usuario);
    if (back.status !== 200) throw new Error(`devolver la propiedad fallo: ${r2s(back)}`);
  }
  paso('CASO 6a: dos transferencias a la vez → exactamente una gana; siempre un dueño y un RESPONSABLE; el anterior con todos los permisos', ok, det.join(' '));

  // Transferir vs cambiar permisos del dueño saliente: nunca un cambio de permisos
  // hecho por alguien que YA no era dueño.
  let ok2 = true;
  const det2 = [];
  for (let r = 0; r < RONDAS; r++) {
    const rs = await Promise.all([transferir(T1, C, T2.id_usuario), setPermisos(T1, C, T3.id_usuario, r % 2 ? ['ANALYTICS'] : ['VER_VIAJES'])]);
    const hist = await prisma.historialPermisoOrganizacion.findMany({
      where: { id_organizacion: C, id_actor: T1.id_usuario, accion: { in: ['TRANSFERIR', 'PERMISOS'] } },
      orderBy: { id_historial: 'desc' },
      take: 3,
    });
    const iPerm = hist.findIndex((h) => h.accion === 'PERMISOS');
    const iTr = hist.findIndex((h) => h.accion === 'TRANSFERIR');
    // Si los dos dieron 200, el PERMISOS tiene que ser ANTERIOR a la transferencia.
    const coherente = rs[0].status === 200 && (rs[1].status !== 200 || (iPerm > iTr && iTr >= 0)) && [200, 403, 409].includes(rs[1].status);
    ok2 &&= coherente;
    det2.push(`r${r + 1}:${rs.map((x) => x.status).join(',')}`);
    const back = await transferir(T2, C, T1.id_usuario);
    if (back.status !== 200) throw new Error(`devolver la propiedad fallo: ${r2s(back)}`);
  }
  paso('CASO 6b: transferir vs cambiar permisos → el que perdio la propiedad no cambia permisos despues', ok2, det2.join(' '));

  const irse = await salir(T1, C);
  const autoSacar = await api('DELETE', `/api/organizaciones/${C}/miembros/${T1.id_usuario}`, null, T1.token);
  paso('CASO 6c: el dueño no se puede ir ni sacarse → 409 con el mensaje', irse.status === 409 && irse.data.error === MSG.DUENO_NO_SE_VA && autoSacar.status === 409, `${irse.status} ${autoSacar.status}`);

  const tokenAdmin = await loginFirebase(ADMIN_TEST.email, ADMIN_TEST.password);
  const reasig = await api('PUT', `/api/admin/organizaciones/${C}/dueno`, { id_usuario: T2.id_usuario }, tokenAdmin);
  const exT1 = await membresia(C, T1.id_usuario);
  const yaEs = await api('PUT', `/api/admin/organizaciones/${C}/dueno`, { id_usuario: T2.id_usuario }, tokenAdmin);
  const noMiembro = await api('PUT', `/api/admin/organizaciones/${C}/dueno`, { id_usuario: ctx.D.id_usuario }, tokenAdmin);
  const noExiste = await api('PUT', `/api/admin/organizaciones/${ID_NO_EXISTE}/dueno`, { id_usuario: T2.id_usuario }, tokenAdmin);
  paso(
    'CASO 6d: el admin reasigna el dueño → 200; el anterior queda miembro con todos; ya es dueño / no miembro → 400; PyME inexistente → 404',
    reasig.status === 200 && (await duenoDe(C)) === T2.id_usuario && exT1.rol === 'MIEMBRO' && exT1.permisos.length === 4 && (await responsables(C)) === 1 &&
      yaEs.status === 400 && noMiembro.status === 400 && noExiste.status === 404,
    `${r2s(reasig)} | ${yaEs.status} ${noMiembro.status} ${noExiste.status}`
  );
  await okOFalla(api('PUT', `/api/admin/organizaciones/${C}/dueno`, { id_usuario: T1.id_usuario }, tokenAdmin), 'admin devuelve');

  // Dueño huerfano: el codigo viejo de prod puede dejar id_dueno null. Dos
  // pedidos a la vez → se resuelve UNA vez (una fila DUENO_PEREZOSO), al
  // RESPONSABLE activo mas antiguo.
  let ok3 = true;
  const det3 = [];
  for (let r = 0; r < 3; r++) {
    await prisma.organizacion.update({ where: { id_organizacion: C }, data: { id_dueno: null } });
    const antes = await prisma.historialPermisoOrganizacion.count({ where: { id_organizacion: C, accion: 'DUENO_PEREZOSO' } });
    const rs = await Promise.all([T2, T3].map((u) => api('GET', `/api/organizaciones/${C}`, null, u.token)));
    const despues = await prisma.historialPermisoOrganizacion.count({ where: { id_organizacion: C, accion: 'DUENO_PEREZOSO' } });
    const dueno = await duenoDe(C);
    const c = rs.every((x) => x.status === 200 && x.data.dueno?.id_usuario === T1.id_usuario) && despues - antes === 1 && dueno === T1.id_usuario;
    ok3 &&= c;
    det3.push(`r${r + 1}:${rs.map((x) => x.status)}/filas+${despues - antes}`);
  }
  paso('CASO 6e: dueño huerfano + 2 pedidos simultaneos → resuelto una sola vez, al RESPONSABLE mas antiguo', ok3, det3.join(' '));
  // Sin RESPONSABLE activo: el miembro activo mas antiguo.
  await prisma.organizacion.update({ where: { id_organizacion: C }, data: { id_dueno: null } });
  await prisma.miembroOrganizacion.updateMany({ where: { id_organizacion: C, activo: true }, data: { rol: 'MIEMBRO' } });
  const r4 = await api('GET', `/api/organizaciones/${C}`, null, T3.token);
  paso('CASO 6f: sin RESPONSABLE → el miembro activo mas antiguo (y la columna rol queda coherente)', r4.status === 200 && (await duenoDe(C)) === T1.id_usuario && (await responsables(C)) === 1, r2s(r4));
}

// -- CASO 7: historial -----------------------------------------------------------------

async function caso7(ctx) {
  titulo('CASO 7: historial de permisos');
  const { T1, T2, T3, T4, C } = ctx;
  await okOFalla(setPermisos(T1, C, T3.id_usuario, ['GESTIONAR_VIAJES']), 'permisos');
  await okOFalla(api('DELETE', `/api/organizaciones/${C}/miembros/${T3.id_usuario}`, null, T1.token), 'sacar');
  await okOFalla(salir(T4, C), 'irse');
  const h = await api('GET', `/api/organizaciones/${C}/permisos/historial?limit=100`, null, T1.token);
  const acciones = new Set(h.data.items?.map((i) => i.accion));
  // TRANSFERIR / REASIGNAR_ADMIN / DUENO_PEREZOSO los genera el CASO 6.
  const esperadas = ['CREAR', 'INVITAR', 'CANJE', 'PERMISOS', 'SACAR', 'IRSE', ...(correr(6) ? ['TRANSFERIR', 'REASIGNAR_ADMIN', 'DUENO_PEREZOSO'] : [])];
  paso(`CASO 7a: una fila por cada accion (${esperadas.length})`, h.status === 200 && esperadas.every((a) => acciones.has(a)), [...acciones].join(','));
  const perm = h.data.items?.find((i) => i.accion === 'PERMISOS' && i.afectado?.id_usuario === T3.id_usuario);
  const sacar = h.data.items?.find((i) => i.accion === 'SACAR');
  paso(
    'CASO 7b: antes / despues con es_dueno y permisos efectivos; actor y afectado con nombre',
    perm && JSON.stringify(perm.despues) === '{"es_dueno":false,"permisos":["VER_VIAJES","GESTIONAR_VIAJES"]}' && perm.actor?.nombre === T1.nombre &&
      sacar && sacar.despues === null && sacar.antes?.es_dueno === false,
    JSON.stringify(perm)
  );
  const pag = await api('GET', `/api/organizaciones/${C}/permisos/historial?limit=2&page=2`, null, T1.token);
  paso('CASO 7c: paginado', pag.status === 200 && pag.data.items.length === 2 && pag.data.page === 2 && pag.data.total === h.data.total, `${pag.data.total}`);
  const miembro = await api('GET', `/api/organizaciones/${C}/permisos/historial`, null, T2.token);
  paso('CASO 7d: un miembro (aun con todos los permisos) → 403 "Solo el dueño"', miembro.status === 403 && miembro.data.error === MSG.DUENO, r2s(miembro));
}

// -- CASO 8: desvinculacion --------------------------------------------------------------

async function caso8(ctx) {
  titulo('CASO 8: desvinculacion segura');
  const { A, D, MC, MV, K2, vK2 } = ctx;
  const enCurso = await crearViajeOk(D, A, K2);
  const asignado = await crearViajeOk(D, A, K2);
  await okOFalla(confirmar(K2, enCurso, vK2), 'confirmar');
  await okOFalla(iniciar(K2, enCurso), 'iniciar');
  const previaPyme = await api('GET', `/api/organizaciones/${A}/choferes/${K2.id_conductor}/desvinculacion`, null, MC.token);
  const previaChofer = await api('GET', `/api/choferes/mis-organizaciones/${A}/desvinculacion`, null, K2.token);
  const esperado = { viajes_a_cancelar: [asignado], en_curso: enCurso, series_a_borrar: [] };
  paso(
    'CASO 8a: vista previa desde la PyME (CHOFERES) y desde el chofer → { viajes_a_cancelar, en_curso, series_a_borrar }',
    previaPyme.status === 200 && JSON.stringify(previaPyme.data) === JSON.stringify(esperado) && JSON.stringify(previaChofer.data) === JSON.stringify(esperado),
    `${r2s(previaPyme)} | ${previaChofer.crudo}`
  );
  const previaSinPermiso = await api('GET', `/api/organizaciones/${A}/choferes/${K2.id_conductor}/desvinculacion`, null, MV.token);
  paso('CASO 8b: sin CHOFERES → 403', previaSinPermiso.status === 403 && previaSinPermiso.data.error === MSG.CHOFERES, r2s(previaSinPermiso));
  const dPyme = await api('DELETE', `/api/organizaciones/${A}/choferes/${K2.id_conductor}`, null, MC.token);
  const dChofer = await api('DELETE', `/api/choferes/mis-organizaciones/${A}`, null, K2.token);
  const vinculo = await prisma.vinculoChofer.count({ where: { id_organizacion: A, id_conductor: K2.id_conductor, activo: true } });
  const estados = await prisma.viaje.findMany({ where: { id_viaje: { in: [enCurso, asignado] } }, select: { id_viaje: true, estado: true } });
  paso(
    'CASO 8c: con un viaje en curso → 409 { error, en_curso } desde los DOS lados, con su mensaje, y no se toca nada',
    dPyme.status === 409 && dPyme.data.error === MSG.EN_CURSO_PYME && dPyme.data.en_curso === enCurso &&
      dChofer.status === 409 && dChofer.data.error === MSG.EN_CURSO_CHOFER && dChofer.data.en_curso === enCurso &&
      vinculo === 1 && estados.every((v) => v.estado !== 'CANCELADO'),
    `${r2s(dPyme)} | ${r2s(dChofer)} | ${estados.map((v) => v.estado)}`
  );
  await okOFalla(cancelarPyme(D, A, enCurso), 'cancelar en curso');
  const previa2 = await api('GET', `/api/choferes/mis-organizaciones/${A}/desvinculacion`, null, K2.token);
  const ok = await api('DELETE', `/api/organizaciones/${A}/choferes/${K2.id_conductor}`, null, MC.token);
  const previa3 = await api('GET', `/api/choferes/mis-organizaciones/${A}/desvinculacion`, null, K2.token);
  paso(
    'CASO 8d: cancelado el en curso → vista previa sin en_curso, desvincular 200 con el asignado cancelado; despues la vista previa da 404',
    previa2.data.en_curso === null && ok.status === 200 && JSON.stringify(ok.data.viajes_cancelados) === JSON.stringify([asignado]) && previa3.status === 404,
    `${previa2.crudo} | ${r2s(ok)} | ${previa3.status}`
  );
}

// -- Main ------------------------------------------------------------------------

async function main() {
  if (process.argv.includes('--restos')) {
    const ok = await restos({ solo: ['-prm-'], borrarTodo: process.argv.includes('--borrar') });
    return ok;
  }
  console.log('\n╔══════════════════════════════════════════════╗');
  console.log('║      TEST DUEÑO Y PERMISOS — FLETER          ║');
  console.log('╚══════════════════════════════════════════════╝\n');
  if (!process.env.INVITACION_SECRETO) throw new Error('Falta INVITACION_SECRETO en el .env local');

  let limpio = false;
  try {
    await conServer(ENV_BASE, PUERTO, async (base) => {
      BASE = base;
      titulo('SETUP');
      const [D, M0, MV, MG, MA, MC, NOM, IE, ID_, IV, T1, T2, T3, T4] = await nuevosUsuarios('cliente', [
        'Duen', 'Sinp', 'Ver', 'Gest', 'Anal', 'Chof', 'Otro', 'InvE', 'InvD', 'InvV', 'Tra1', 'Tra2', 'Tra3', 'Tra4',
      ]);
      const [K1, K2, K9] = await nuevosUsuarios('conductor', ['Cho1', 'Cho2', 'Cho9']);
      const A = await crearOrgOk(D, `PyME Permisos ${S}`, cuitValido(1));
      await crearOrgOk(NOM, `PyME Otra ${S}`, cuitValido(2));
      await sumarMiembro(D, A, M0, []);
      await sumarMiembro(D, A, MV, ['VER_VIAJES']);
      await sumarMiembro(D, A, MG, ['GESTIONAR_VIAJES']);
      await sumarMiembro(D, A, MA, ['ANALYTICS']);
      await sumarMiembro(D, A, MC, ['CHOFERES']);
      const vK1 = await vehiculoOk(K1);
      const vK2 = await vehiculoOk(K2);
      await vincular(D, A, K1);
      await vincular(D, A, K2);
      // PyME C para la propiedad (asi la A no cambia de dueño).
      const C = await crearOrgOk(T1, `PyME Propiedad ${S}`, cuitValido(3));
      for (const t of [T2, T3, T4]) await sumarMiembro(T1, C, t, ['VER_VIAJES']);
      const actor = (u, dueno, efectivos) => ({ ...u, dueno, efectivos });
      const actores = [
        actor(D, true, []),
        actor(M0, false, []),
        actor(MV, false, ['VER_VIAJES']),
        actor(MG, false, ['VER_VIAJES', 'GESTIONAR_VIAJES']),
        actor(MA, false, ['ANALYTICS']),
        actor(MC, false, ['CHOFERES']),
      ];
      console.log(`  ${nUsuario} usuarios, PyMEs A=${A} C=${C}`);
      const ctx = { D, M0, MV, MG, MA, MC, NOM, K1, K2, K9, vK1, vK2, A, C, T1, T2, T3, T4, actores, nuevos: [IE, ID_, IV] };

      if (correr(1)) await caso1(ctx);
      if (correr(2)) await caso2(ctx);
      if (correr(3)) await caso3(ctx);
      if (correr(4)) await caso4(ctx);
      if (correr(5)) await caso5(ctx);
      if (correr(6)) await caso6(ctx);
      if (correr(7)) await caso7(ctx);
      if (correr(8)) await caso8(ctx);
    });
  } finally {
    try {
      limpio = await limpiar();
    } catch (e) {
      console.error('  ⚠️  la limpieza fallo:', e.message);
    }
  }
  paso('LIMPIEZA: no quedo nada de lo creado por el test', limpio, '');

  const ok = pasos.filter((p) => p.ok).length;
  const fallaron = pasos.filter((p) => !p.ok);
  console.log('\n╔══════════════════════════════════════════════╗');
  console.log('║                  RESUMEN                     ║');
  console.log('╚══════════════════════════════════════════════╝\n');
  console.log(`  ${ok}/${pasos.length} checks pasaron`);
  if (fallaron.length > 0) {
    console.log('\n  Fallaron:');
    fallaron.forEach((p) => console.log(`    ❌ ${p.nombre}${p.detalle ? ': ' + p.detalle : ''}`));
  }
  return fallaron.length === 0;
}

main()
  .then(async (ok) => {
    await prisma.$disconnect().catch(() => {});
    await redis.quit().catch(() => {});
    process.exit(ok ? 0 : 1);
  })
  .catch(async (e) => {
    console.error('\n💥 Error inesperado:', e.message, e.stack);
    try {
      await limpiar();
    } catch {
      /* ya se intento */
    }
    await prisma.$disconnect().catch(() => {});
    await redis.quit().catch(() => {});
    process.exit(1);
  });
