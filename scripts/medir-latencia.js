// Mide la latencia del backend DESPLEGADO, para comparar antes / despues de
// mudar la base y el servidor de region.
//
// Uso:
//   node scripts/medir-latencia.js --api <url> [--rondas 5] [--crear]
//
// Login con TEST_USER_EMAIL / TEST_USER_PASSWORD (la cuenta del E2E, que deja
// seed-cuentas-test.js), su PyME (GET /api/auth/me) y un chofer vinculado con
// vehiculo. Cada pedido se repite N rondas EN SERIE y se reporta la primera
// (frio: incluye TLS y la conexion nueva), la mediana y la peor, en ms.
// GET /health no toca la DB: es la referencia de red pura, y la ultima columna
// (mediana - mediana de /health) es lo que tardan el servidor y la base.
//
// Sin --crear no escribe nada (estimar-precio no crea viajes, pero gasta Google:
// n-1 Pro + 1 Enterprise por llamada, salvo cache de peajes). Con --crear, cada
// ronda crea un viaje (motivo "medicion de latencia") y lo cancela; al final se
// cancela cualquiera que haya quedado vivo. Nunca imprime tokens ni secretos.
/* global performance */
import { getToken } from './_firebase-auth.js';

const PATENTE_E2E = 'E2E000';
const PARADAS = [
  { lat: -34.6037, lng: -58.3816, direccion: 'Plaza de Mayo, CABA' },
  { lat: -34.5895, lng: -58.3974, direccion: 'Recoleta, CABA' },
];

function leerArgs(argv) {
  const args = { api: null, rondas: 5, crear: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--api') args.api = argv[++i];
    else if (a === '--rondas') args.rondas = Number(argv[++i]);
    else if (a === '--crear') args.crear = true;
    else throw new Error(`Argumento desconocido: ${a}`);
  }
  if (!args.api) throw new Error('Falta --api <url>');
  args.api = args.api.replace(/\/+$/, '');
  if (!Number.isInteger(args.rondas) || args.rondas < 1 || args.rondas > 50) {
    throw new Error('--rondas tiene que ser un entero entre 1 y 50');
  }
  return args;
}

function crearCliente(api, token) {
  return async function pedir(method, path, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const t0 = performance.now();
    const res = await fetch(`${api}${path}`, {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const texto = await res.text();
    const ms = performance.now() - t0;
    let data = null;
    try {
      data = texto ? JSON.parse(texto) : null;
    } catch {
      /* sin cuerpo JSON */
    }
    return { status: res.status, data, ms };
  };
}

function mediana(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function resumen(nombre, tiempos) {
  return {
    nombre,
    frio: tiempos[0],
    mediana: mediana(tiempos),
    peor: Math.max(...tiempos),
  };
}

// Corre `fn` N veces en serie; cada llamada devuelve { status, ms }. Un status
// distinto del esperado corta (medir errores no sirve para comparar).
async function medir(nombre, rondas, esperado, fn) {
  const tiempos = [];
  for (let i = 0; i < rondas; i++) {
    const r = await fn(i);
    if (r.status !== esperado) {
      const detalle = r.data?.error ? `: ${r.data.error}` : '';
      throw new Error(`${nombre} respondio ${r.status} (esperaba ${esperado})${detalle}`);
    }
    tiempos.push(r.ms);
  }
  process.stdout.write(`  ✓ ${nombre} (${rondas} rondas)\n`);
  return resumen(nombre, tiempos);
}

function imprimirTabla(filas, referencia) {
  const f = (n) => (n === null ? '-' : String(Math.round(n)));
  const encabezado = ['pedido', 'frio', 'mediana', 'peor', 'mediana - /health'];
  const datos = filas.map((r) => [
    r.nombre,
    f(r.frio),
    f(r.mediana),
    f(r.peor),
    r === referencia ? '(referencia)' : f(r.mediana - referencia.mediana),
  ]);
  const anchos = encabezado.map((h, i) => Math.max(h.length, ...datos.map((d) => d[i].length)));
  const linea = (cols) =>
    cols.map((c, i) => (i === 0 ? c.padEnd(anchos[i]) : c.padStart(anchos[i]))).join(' | ');
  console.log(linea(encabezado));
  console.log(anchos.map((a) => '-'.repeat(a)).join('-|-'));
  for (const d of datos) console.log(linea(d));
}

async function main() {
  const args = leerArgs(process.argv.slice(2));
  const email = process.env.TEST_USER_EMAIL;
  const password = process.env.TEST_USER_PASSWORD;
  if (!email || !password) throw new Error('Faltan TEST_USER_EMAIL / TEST_USER_PASSWORD en el .env');

  const anonimo = crearCliente(args.api, null);
  const health = await anonimo('GET', '/health');
  if (health.status !== 200) throw new Error(`/health respondio ${health.status}`);
  console.log(`API:     ${args.api}`);
  console.log(`Deploy:  version ${health.data?.version ?? '(null: local o sin RAILWAY_GIT_COMMIT_SHA)'}`);
  console.log(`Capac.:  ${(health.data?.capacidades ?? []).join(', ') || '-'}`);
  console.log(`Rondas:  ${args.rondas}${args.crear ? ' (con --crear)' : ''}\n`);

  // El token no se imprime nunca: solo vive en el header del cliente.
  const pedir = crearCliente(args.api, await getToken(email, password));

  const me = await pedir('GET', '/api/auth/me');
  if (me.status !== 200) throw new Error(`/api/auth/me respondio ${me.status}`);
  const idOrg = me.data?.organizacion?.id_organizacion;
  if (!idOrg) {
    console.error('El usuario de prueba no tiene PyME (correr scripts/seed-cuentas-test.js). Corto.');
    process.exit(1);
  }
  const choferes = await pedir('GET', `/api/organizaciones/${idOrg}/choferes`);
  if (choferes.status !== 200) throw new Error(`listar choferes respondio ${choferes.status}`);
  const conVehiculo = (choferes.data ?? []).filter((c) => c.vehiculos?.length > 0);
  const chofer =
    conVehiculo.find((c) => c.vehiculos.some((v) => v.patente === PATENTE_E2E)) ?? conVehiculo[0];
  if (!chofer) {
    console.error('La PyME no tiene un chofer vinculado con vehiculo (correr scripts/seed-cuentas-test.js). Corto.');
    process.exit(1);
  }
  console.log(`PyME ${idOrg}, chofer ${chofer.id_conductor}\n`);

  const base = `/api/organizaciones/${idOrg}`;
  const filas = [];
  const creados = new Set();
  const cancelados = new Set();

  try {
    // /health va primero con su propia conexion fria: el "frio" de cada pedido
    // es su primera llamada, pero la conexion TLS ya quedo abierta por /health
    // y el login (undici reusa keep-alive), salvo que el server la haya cerrado.
    const referencia = await medir('GET /health', args.rondas, 200, () => anonimo('GET', '/health'));
    filas.push(referencia);

    filas.push(await medir('GET /api/auth/me', args.rondas, 200, () => pedir('GET', '/api/auth/me')));

    let idViaje = null;
    filas.push(
      await medir('GET viajes (lista)', args.rondas, 200, async () => {
        const r = await pedir('GET', `${base}/viajes`);
        if (idViaje === null && Array.isArray(r.data) && r.data.length > 0) idViaje = r.data[0].id_viaje;
        return r;
      })
    );

    if (idViaje !== null) {
      filas.push(
        await medir('GET viajes/:idViaje', args.rondas, 200, () => pedir('GET', `${base}/viajes/${idViaje}`))
      );
    } else {
      console.log('  - GET viajes/:idViaje salteado: la PyME no tiene viajes');
    }

    filas.push(await medir('GET analytics', args.rondas, 200, () => pedir('GET', `${base}/analytics`)));

    filas.push(
      await medir('POST estimar-precio', args.rondas, 200, () =>
        pedir('POST', `${base}/viajes/estimar-precio`, { paradas: PARADAS })
      )
    );

    if (args.crear) {
      const tCrear = [];
      const tCancelar = [];
      for (let i = 0; i < args.rondas; i++) {
        const crear = await pedir('POST', `${base}/viajes`, {
          id_conductor: chofer.id_conductor,
          fecha_programada: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
          motivo: 'medicion de latencia',
          descripcion: 'medicion de latencia (scripts/medir-latencia.js)',
          paradas: PARADAS,
        });
        if (crear.status !== 201) {
          throw new Error(`POST viajes respondio ${crear.status}${crear.data?.error ? `: ${crear.data.error}` : ''}`);
        }
        creados.add(crear.data.id_viaje);
        tCrear.push(crear.ms);

        const cancelar = await pedir('POST', `${base}/viajes/${crear.data.id_viaje}/cancelar`, {
          motivo: 'medicion de latencia',
        });
        if (cancelar.status !== 200) {
          throw new Error(`POST cancelar respondio ${cancelar.status}${cancelar.data?.error ? `: ${cancelar.data.error}` : ''}`);
        }
        cancelados.add(crear.data.id_viaje);
        tCancelar.push(cancelar.ms);
      }
      process.stdout.write(`  ✓ POST viajes + cancelar (${args.rondas} rondas)\n`);
      filas.push(resumen('POST viajes (crear)', tCrear));
      filas.push(resumen('POST viajes/:id/cancelar', tCancelar));
    }

    console.log(`\nLatencia en ms — ${args.api} — version ${health.data?.version ?? 'null'}\n`);
    imprimirTabla(filas, referencia);
  } finally {
    // Nada vivo en la DB compartida: se cancela lo que haya quedado.
    for (const id of creados) {
      if (cancelados.has(id)) continue;
      const r = await pedir('POST', `${base}/viajes/${id}/cancelar`, { motivo: 'medicion de latencia: limpieza' });
      if (r.status === 200) cancelados.add(id);
      console.log(`  limpieza: viaje ${id} -> cancelar ${r.status}`);
    }
    if (creados.size > 0) {
      console.log(`\nViajes creados: ${[...creados].join(', ')} (todos cancelados: ${creados.size === cancelados.size ? 'si' : 'ver limpieza'})`);
    }
  }
}

main().catch((e) => {
  console.error(`\n💥 ${e.message}`);
  process.exit(1);
});
