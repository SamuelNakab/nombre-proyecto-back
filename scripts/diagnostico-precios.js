// DIAGNOSTICO del precio estimado (SOLO LECTURA). Lista los ultimos viajes con
// precio por snapshot (v2 o v3) de la base del .env (staging) con su desglose y,
// al lado, lo que daria la v3 con los parametros VIGENTES y las mismas entradas.
//
//   node scripts/diagnostico-precios.js            # ultimos 50
//   node scripts/diagnostico-precios.js --n=200
//   node scripts/diagnostico-precios.js --id=123
//
// No escribe nada. Para production: DATABASE_URL=<string directo de main> solo
// para ese comando (nunca en el .env).
import 'dotenv/config';
import prisma from '../src/config/prisma.js';
import { configPrecio } from '../src/config/precio.js';
import { calcularPrecioV3, kmRegreso, pisosEscalera } from '../src/services/precio-v3.js';
import { accesoEfectivo } from '../src/services/precio-entradas.js';

const arg = (nombre) => process.argv.find((a) => a.startsWith(`--${nombre}=`))?.split('=')[1];
const N = Number(arg('n')) > 0 ? Number(arg('n')) : 50;
const ID = Number(arg('id')) > 0 ? Number(arg('id')) : null;
const $ = (n) => (n == null ? '-' : `$${Math.round(n).toLocaleString('es-AR')}`);

const p = configPrecio();
const viajes = await prisma.viaje.findMany({
  where: { version_precio: { in: [2, 3] }, id_organizacion: { not: null }, ...(ID ? { id_viaje: ID } : {}) },
  orderBy: { id_viaje: 'desc' },
  take: N,
  select: {
    id_viaje: true,
    fecha_programada: true,
    version_precio: true,
    precio_estimado: true,
    precio_estimado_desglose: true,
    precio_parametros: true,
    paradas: { orderBy: { orden: 'asc' }, select: { latitud: true, longitud: true, acceso: true, pisos: true } },
  },
});

const filas = [];
for (const v of viajes) {
  const e = v.precio_parametros?.entradas;
  const d = v.precio_estimado_desglose ?? {};
  if (!e) continue;
  const entradasV3 = {
    ...e,
    km_regreso: e.km_regreso ?? kmRegreso(v.paradas, e.km_ida, p.PRECIO_V3_FACTOR_RUTA),
    pisos_escalera: e.pisos_escalera ?? pisosEscalera(v.paradas, accesoEfectivo),
  };
  const v3 = calcularPrecioV3(entradasV3, p);
  filas.push({ v, e, d, v3, diferencia: (v.precio_estimado ?? 0) - v3.total });
}

console.log(`Viajes: ${filas.length} (v2 o v3, de la base del .env)\n`);
for (const { v, e, d, v3 } of filas) {
  console.log(
    `#${v.id_viaje} v${v.version_precio} ${v.fecha_programada?.toISOString().slice(0, 10)} ${e.servicio} ` +
      `paradas=${e.cantidad_paradas} km=${Number(e.km_ida).toFixed(1)} horas=${Number(e.horas).toFixed(2)} ` +
      `prov=${e.provincia ? 'si' : 'no'} FA=${e.factura_a ? 'si' : 'no'} peajes=${$(e.peajes)}`
  );
  if (v.version_precio === 2) {
    console.log(
      `   v2: ${d.regimen} tiempo=${$(d.tiempo)} distancia=${$(d.distancia)} paradas=${$(d.monto_paradas_extra)} ` +
        `prov=${$(d.recargo_provincia)} escalera=${$(d.recargo_escalera)} iva=${$(d.iva)} total=${$(v.precio_estimado)}`
    );
  } else {
    console.log(`   v3: ${d.regimen} tiempo=${$(d.tiempo)} distancia=${$(d.distancia)} total=${$(v.precio_estimado)}`);
  }
  const x = v3.desglose;
  console.log(
    `   v3 vigente: ${x.regimen} tiempo=${$(x.tiempo)} distancia=${$(x.distancia)} (regreso ${x.km_regreso.toFixed(1)} km) ` +
      `ayud=${$(x.costo_ayudantes)} esc=${$(x.recargo_escalera)} iva=${$(x.iva)} total=${$(v3.total)}`
  );
}

const v2 = filas.filter((f) => f.v.version_precio === 2);
if (v2.length) {
  const suma = (k) => v2.reduce((s, f) => s + (f.d[k] ?? 0), 0);
  const top = [...v2].sort((a, b) => b.diferencia - a.diferencia).slice(0, 10);
  console.log(`\nResumen de los ${v2.length} viajes v2:`);
  console.log(`  cobro fijo por paradas: ${$(suma('monto_paradas_extra'))}`);
  console.log(`  regimen DISTANCIA: ${v2.filter((f) => f.d.regimen === 'DISTANCIA').length} viajes`);
  console.log(`  con el minimo de horas: ${v2.filter((f) => f.d.horas_facturables === f.d.parametros?.minimo_horas).length} viajes`);
  console.log(`  total v2 ${$(v2.reduce((s, f) => s + f.v.precio_estimado, 0))} vs v3 ${$(v2.reduce((s, f) => s + f.v3.total, 0))}`);
  console.log('\nLos 10 con mayor diferencia (v2 - v3):');
  for (const f of top) console.log(`  #${f.v.id_viaje}: v2 ${$(f.v.precio_estimado)} -> v3 ${$(f.v3.total)} (${$(f.diferencia)})`);
}

await prisma.$disconnect();
