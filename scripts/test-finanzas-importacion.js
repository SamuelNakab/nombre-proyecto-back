// Integracion de FINANZAS, IMPORTAR y EXPORTAR (19-12-2026) contra una base REAL,
// llamando a los servicios (sin server ni Firebase: no hacen falta para esto).
// Corre contra la base de DATABASE_URL (el .env = staging, o una local):
//
//   DATABASE_URL=postgresql://... node scripts/test-finanzas-importacion.js
//
// Crea su propia PyME / usuarios / chofer / viajes con el sufijo -fin-<stamp> y
// BORRA TODO al final (pase lo que pase), y lo verifica. Carreras con RONDAS
// (default 5). Sale con 1 si falla algo.
import 'dotenv/config';
import writeExcelFile from 'write-excel-file/node';
import readExcelFile from 'read-excel-file/node';
import prisma from '../src/config/prisma.js';
import {
  crearProducto,
  editarProducto,
  borrarProducto,
  listarProductos,
  guardarFinanzasViaje,
  obtenerFinanzasViaje,
  borrarFinanzasViaje,
  resumenFinanzas,
} from '../src/services/finanzas.service.js';
import {
  crearImportacion,
  obtenerImportacion,
  actualizarMapeo,
  confirmarImportacion,
  cerrarImportacion,
  listarImportados,
  listarImportaciones,
} from '../src/services/importacion/importacion.service.js';
import { exportarViajes } from '../src/services/exportacion.service.js';

const RONDAS = Number(process.env.RONDAS) || 5;
const STAMP = `-fin-${Date.now()}`;
let fallas = 0;
let oks = 0;
function check(cond, msg, extra) {
  if (cond) {
    oks += 1;
    console.log(`  ✓ ${msg}`);
  } else {
    fallas += 1;
    console.log(`  ✗ ${msg}`, extra === undefined ? '' : JSON.stringify(extra));
  }
}
const estado = async (p) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return e.status ?? `ERR ${e.message}`;
  }
};
const sinIA = async () => null;

const creados = { usuarios: [], orgs: [] };

async function crearUsuario(rol, n) {
  const u = await prisma.usuario.create({
    data: {
      firebase_uid: `uid${STAMP}-${n}`,
      nombre: n === 'chofer' ? 'Juan' : 'Ana',
      apellido: n === 'chofer' ? 'Pérez' : `Test${n}`,
      dni: `9${String(Date.now()).slice(-6)}${creados.usuarios.length}`,
      email: `${n}${STAMP}@fleter.test`,
      rol,
    },
  });
  creados.usuarios.push(u.id_usuario);
  return u;
}

async function crearOrg(n) {
  const org = await prisma.organizacion.create({
    data: { nombre: `PyME ${n}${STAMP}`, cuit: `30${String(Date.now()).slice(-8)}${creados.orgs.length}`, estado: 'ACTIVA' },
  });
  creados.orgs.push(org.id_organizacion);
  return org;
}

async function crearViaje({ id_organizacion, id_cliente, estado: est, fecha, direcciones }) {
  return prisma.viaje.create({
    data: {
      id_organizacion,
      id_cliente,
      estado: est,
      zona: 'CABA',
      fecha_programada: fecha,
      motivo: 'Entrega',
      descripcion: 'Rollos de tela',
      paradas: {
        create: direcciones.map((d, i) => ({ orden: i + 1, direccion: d, latitud: -34.6 - i / 100, longitud: -58.4 })),
      },
    },
  });
}

async function main() {
  console.log(`Base: ${new URL(process.env.DATABASE_URL).host} — sufijo ${STAMP}`);

  // ─── Preparacion ───────────────────────────────────────────────────────────
  const uPyme = await crearUsuario('CLIENTE', 'pyme');
  const cliente = await prisma.cliente.create({ data: { id_usuario: uPyme.id_usuario } });
  const org = await crearOrg('A');
  const otra = await crearOrg('B');
  const uChofer = await crearUsuario('CONDUCTOR', 'chofer');
  const conductor = await prisma.conductor.create({ data: { id_usuario: uChofer.id_usuario } });
  const vehiculo = await prisma.vehiculo.create({
    data: { id_conductor: conductor.id_conductor, patente: `T${String(Date.now()).slice(-6)}`, marca: 'Ford', modelo: 'Transit', anio: 2020, color: 'Blanco', tipo_vehiculo: 'UTILITARIO' },
  });
  await prisma.vinculoChofer.create({ data: { id_organizacion: org.id_organizacion, id_conductor: conductor.id_conductor } });
  const fecha = new Date('2026-12-02T13:00:00Z');
  const v1 = await crearViaje({ id_organizacion: org.id_organizacion, id_cliente: cliente.id_cliente, estado: 'FINALIZADO', fecha, direcciones: ['Depósito Avellaneda', 'Cliente Lanús'] });
  const v2 = await crearViaje({ id_organizacion: org.id_organizacion, id_cliente: cliente.id_cliente, estado: 'ASIGNADO', fecha, direcciones: ['A', 'B'] });
  const vOtra = await crearViaje({ id_organizacion: otra.id_organizacion, id_cliente: cliente.id_cliente, estado: 'FINALIZADO', fecha, direcciones: ['X', 'Y'] });
  await prisma.precioPagadoViaje.create({ data: { id_viaje: v1.id_viaje, monto: 60000, incluye_iva: false, id_usuario: uPyme.id_usuario } });
  const O = org.id_organizacion;
  const U = uPyme.id_usuario;

  // ─── Catalogo ──────────────────────────────────────────────────────────────
  console.log('\nCATALOGO');
  const remera = await crearProducto({ id_organizacion: O, id_usuario: U, datos: { nombre: '  Remera   básica ', unidad: 'unidad', costo_unitario: 3000, precio_venta_unitario: 8000 } });
  check(remera.nombre === 'Remera básica', 'nombre normalizado', remera.nombre);
  check((await estado(crearProducto({ id_organizacion: O, id_usuario: U, datos: { nombre: 'REMERA BÁSICA' } }))) === 400, 'nombre repetido (sin mayusculas) -> 400');
  check((await estado(crearProducto({ id_organizacion: otra.id_organizacion, id_usuario: U, datos: { nombre: 'Remera básica' } }))) === 200, 'el mismo nombre en OTRA PyME vale');
  for (let r = 1; r <= RONDAS; r += 1) {
    const nombre = `Buzo ${r}`;
    const res = await Promise.all(Array.from({ length: 4 }, () => estado(crearProducto({ id_organizacion: O, id_usuario: U, datos: { nombre } }))));
    const activos = await prisma.productoCatalogo.count({ where: { id_organizacion: O, activo: true, nombre } });
    check(res.filter((s) => s === 200).length === 1 && activos === 1, `ronda ${r}: 4 altas simultaneas del mismo nombre -> 1 sola`, res);
  }
  const editado = await editarProducto({ id_organizacion: O, id_producto: remera.id_producto, datos: { precio_venta_unitario: 8500.555 } });
  check(editado.precio_venta_unitario === 8500.56, 'editar redondea a centavos', editado.precio_venta_unitario);
  const tmp = await crearProducto({ id_organizacion: O, id_usuario: U, datos: { nombre: 'Temporal' } });
  await borrarProducto({ id_organizacion: O, id_usuario: U, id_producto: tmp.id_producto });
  check(!(await listarProductos(O)).some((p) => p.id_producto === tmp.id_producto), 'borrado no se lista');
  check((await estado(crearProducto({ id_organizacion: O, id_usuario: U, datos: { nombre: 'Temporal' } }))) === 200, 'un nombre borrado se puede volver a usar');
  check((await estado(editarProducto({ id_organizacion: otra.id_organizacion, id_producto: remera.id_producto, datos: { unidad: 'x' } }))) === 404, 'producto de otra PyME -> 404');

  // ─── Finanzas de un viaje ──────────────────────────────────────────────────
  console.log('\nFINANZAS DE UN VIAJE');
  const sinNada = await obtenerFinanzasViaje(O, v2.id_viaje);
  check(sinNada.finanzas === null && sinNada.flete_pendiente === true, 'viaje sin finanzas ni precio pagado');
  const t1 = await guardarFinanzasViaje({ id_organizacion: O, id_viaje: v1.id_viaje, id_usuario: U, datos: { modo: 'TOTAL', mercaderia_venta: 1200000, mercaderia_costo: 500000 } });
  check(t1.creado === true && t1.finanzas.porcentaje_flete_sobre_venta === 5 && t1.finanzas.porcentaje_flete_sobre_ganancia === 8.57, 'TOTAL: % sobre venta 5 y sobre ganancia 8.57', t1.finanzas);
  const p1 = await guardarFinanzasViaje({
    id_organizacion: O,
    id_viaje: v1.id_viaje,
    id_usuario: U,
    datos: { modo: 'PRODUCTOS', productos: [{ id_producto: remera.id_producto, cantidad: 100 }, { nombre: 'Rollo de tela', unidad: 'rollo', cantidad: 10, costo_unitario: 20000, precio_venta_unitario: 40000 }] },
  });
  check(p1.creado === false && p1.finanzas.ediciones === 1, 'el segundo guardado reemplaza (ediciones 1)', { creado: p1.creado, ed: p1.finanzas.ediciones });
  check(p1.finanzas.mercaderia_venta === 100 * 8500.56 + 400000, 'PRODUCTOS: toma el precio del catalogo y suma', p1.finanzas.mercaderia_venta);
  check(p1.finanzas.productos[0].nombre === 'Remera básica' && p1.finanzas.productos[0].flete_asignado > 0, 'renglon del catalogo con snapshot y flete repartido');
  await editarProducto({ id_organizacion: O, id_producto: remera.id_producto, datos: { nombre: 'Remera premium' } });
  check((await obtenerFinanzasViaje(O, v1.id_viaje)).finanzas.productos[0].nombre === 'Remera básica', 'editar el producto NO cambia el viaje (snapshot)');
  check((await estado(guardarFinanzasViaje({ id_organizacion: O, id_viaje: v1.id_viaje, id_usuario: U, datos: { modo: 'PRODUCTOS', productos: [{ nombre: 'Sin precio', cantidad: 1 }] } }))) === 400, 'renglon sin precio de venta -> 400');
  const productoOtra = await prisma.productoCatalogo.findFirst({ where: { id_organizacion: otra.id_organizacion } });
  check((await estado(guardarFinanzasViaje({ id_organizacion: O, id_viaje: v1.id_viaje, id_usuario: U, datos: { modo: 'PRODUCTOS', productos: [{ id_producto: productoOtra.id_producto, cantidad: 1, precio_venta_unitario: 1 }] } }))) === 400, 'producto de otra PyME -> 400');
  check((await estado(obtenerFinanzasViaje(O, vOtra.id_viaje))) === 404, 'viaje de otra PyME -> 404');

  for (let r = 1; r <= RONDAS; r += 1) {
    const cuerpos = [1, 2, 3, 4].map((n) => ({ modo: 'PRODUCTOS', productos: Array.from({ length: n }, (_, i) => ({ nombre: `P${n}-${i}`, cantidad: 1, precio_venta_unitario: 100 })) }));
    const res = await Promise.all(cuerpos.map((datos) => estado(guardarFinanzasViaje({ id_organizacion: O, id_viaje: v2.id_viaje, id_usuario: U, datos }))));
    const renglones = await prisma.productoViaje.findMany({ where: { id_viaje: v2.id_viaje } });
    const grupos = new Set(renglones.map((x) => x.nombre.split('-')[0]));
    const fila = await prisma.finanzasViaje.findUnique({ where: { id_viaje: v2.id_viaje } });
    const n = [...grupos][0]?.slice(1);
    check(
      res.every((s) => s === 200) && grupos.size === 1 && renglones.length === Number(n) && fila.mercaderia_venta === Number(n) * 100,
      `ronda ${r}: 4 guardados simultaneos -> quedan los renglones de UNO solo, coherentes con los montos`,
      { res, grupos: [...grupos], renglones: renglones.length, venta: fila?.mercaderia_venta }
    );
  }
  await borrarFinanzasViaje({ id_organizacion: O, id_viaje: v2.id_viaje });
  check((await prisma.productoViaje.count({ where: { id_viaje: v2.id_viaje } })) === 0, 'borrar finanzas borra los renglones');
  check((await estado(borrarFinanzasViaje({ id_organizacion: O, id_viaje: v2.id_viaje }))) === 404, 'borrar de nuevo -> 404');

  // ─── Importacion ───────────────────────────────────────────────────────────
  console.log('\nIMPORTACION');
  const xlsx = await writeExcelFile([
    { sheet: 'Notas', data: [[{ value: 'Planilla de la empresa' }]] },
    {
      sheet: 'Fletes 2026',
      data: [
        ['Día', 'Sale de', 'Llega a', 'Transportista', 'Chofer', 'Dominio', 'Pago al fletero', 'Valor mercadería', 'Remito'].map((value) => ({ value })),
        [{ value: new Date(Date.UTC(2026, 11, 3, 9, 0)), type: Date, format: 'dd/mm/yyyy hh:mm' }, { value: 'Depósito Avellaneda' }, { value: 'Cliente Quilmes' }, { value: 'Expreso Sur' }, { value: 'Juan Perez' }, { value: vehiculo.patente }, { value: 45000, type: Number }, { value: 900000, type: Number }, { value: 'R-1' }],
        [{ value: '04/12/2026' }, { value: 'Depósito' }, { value: 'Cliente Lomas' }, null, null, { value: vehiculo.patente.toLowerCase() }, { value: '38.500' }, { value: 'mucho' }, { value: 'R-2' }],
        [null, null, null, null, null, null, null, null, null],
        [null, null, null, null, { value: 'Solo nombre' }, null, { value: '1000' }, null, null],
      ],
    },
  ]).toBuffer();
  const prev = await crearImportacion({ id_organizacion: O, id_usuario: U, archivo: { buffer: xlsx, nombre: 'fletes.xlsx' }, conMontos: true, mapeoIA: sinIA });
  check(prev.estado === 'PREVIA' && prev.fuente_mapeo === 'REGLAS' && prev.hoja === 'Fletes 2026', 'PREVIA con reglas, en la hoja con datos', { estado: prev.estado, f: prev.fuente_mapeo, hoja: prev.hoja });
  check(prev.mapeo.origen == null && prev.mapeo.empresa_logistica === 3 && prev.mapeo.chofer === 4 && prev.mapeo.patente === 5, 'reglas: transportista, chofer y dominio; "Sale de" no lo reconoce', prev.mapeo);
  const corregido = await actualizarMapeo({
    id_organizacion: O,
    id_importacion: prev.id_importacion,
    conMontos: true,
    datos: { mapeo: { ...prev.mapeo, fecha: 0, origen: 1, destino: 2, flete: 6, mercaderia_venta: 7 } },
  });
  check(corregido.fuente_mapeo === 'MANUAL' && corregido.filas_validas === 2 && corregido.errores_total === 2, 'mapeo corregido a mano: 2 filas validas y 2 errores (monto basura + fila sin datos)', { v: corregido.filas_validas, e: corregido.errores });
  check(corregido.choferes_asociados === 2, 'chofer por nombre (sin tildes) y por patente', corregido.choferes_asociados);
  check(corregido.muestra[0].extras?.Remito === 'R-1', 'Remito queda en extras', corregido.muestra[0].extras);
  check((await estado(actualizarMapeo({ id_organizacion: O, id_importacion: prev.id_importacion, conMontos: true, datos: { mapeo: { origen: 1, destino: 1 } } }))) === 400, 'una columna a dos campos -> 400');
  const relectura = await obtenerImportacion({ id_organizacion: O, id_importacion: prev.id_importacion, conMontos: true });
  check(relectura.mapeo.origen === 1 && relectura.columnas.length === 9, 'GET de la PREVIA guarda el mapeo corregido');
  const conf = await Promise.all([1, 2].map(() => estado(confirmarImportacion({ id_organizacion: O, id_importacion: prev.id_importacion, conMontos: true }))));
  const registros = await prisma.viajeImportado.findMany({ where: { id_importacion: prev.id_importacion }, orderBy: { fila: 'asc' } });
  check(conf.filter((s) => s === 200).length === 1 && conf.includes(409) && registros.length === 2, 'dos confirmar a la vez: uno 200, otro 409 y UNA sola tanda de registros', { conf, n: registros.length });
  check(registros[0].fecha.toISOString() === '2026-12-03T12:00:00.000Z' && registros[0].flete === 45000 && registros[0].mercaderia_venta === 900000, 'fecha del Excel en hora AR y montos', { f: registros[0].fecha, fl: registros[0].flete });
  check(registros[0].id_conductor === conductor.id_conductor && registros[1].id_vehiculo === vehiculo.id_vehiculo, 'chofer / vehiculo asociados');
  check(registros[1].flete === 38500 && registros[1].mercaderia_venta === null, '"38.500" = 38500; "mucho" -> null');
  const imp = await prisma.importacion.findUnique({ where: { id_importacion: prev.id_importacion } });
  check(imp.estado === 'CONFIRMADA' && imp.datos === null, 'CONFIRMADA y sin las filas crudas guardadas');
  const lista = await listarImportados({ id_organizacion: O, query: { desde: '2026-12-01', hasta: '2026-12-31' }, conMontos: false });
  check(lista.total === 2 && lista.registros[0].mercaderia_venta === undefined && lista.registros[0].flete != null, 'lista sin FINANZAS: sin mercaderia, con flete', lista.registros[0]);
  check(lista.registros.every((r) => r.importado === true), 'marcados como importados');
  const listaOtra = await listarImportados({ id_organizacion: otra.id_organizacion, query: {}, conMontos: true });
  check(listaOtra.total === 0, 'otra PyME no ve los importados');
  const sinMontos = await crearImportacion({ id_organizacion: O, id_usuario: U, archivo: { buffer: xlsx, nombre: 'f.xlsx' }, hoja: 'Fletes 2026', conMontos: false, mapeoIA: async () => ({ mapeo: { ...corregido.mapeo }, formato_fecha: 'DMY' }) });
  check(sinMontos.fuente_mapeo === 'IA' && sinMontos.montos_omitidos === true && sinMontos.muestra[0].mercaderia_venta === undefined, 'subida sin FINANZAS: la mercaderia se omite (y se avisa)');
  const desc = await cerrarImportacion({ id_organizacion: O, id_importacion: sinMontos.id_importacion, id_usuario: U });
  check(desc.estado === 'DESCARTADA', 'descartar una PREVIA');
  check((await estado(confirmarImportacion({ id_organizacion: O, id_importacion: sinMontos.id_importacion, conMontos: true }))) === 409, 'confirmar una descartada -> 409');
  const csv = Buffer.from('Fecha;Origen;Destino;Flete\n05/12/2026;A;B;10.000\n', 'utf8');
  const prevCsv = await crearImportacion({ id_organizacion: O, id_usuario: U, archivo: { buffer: csv, nombre: 'f.csv' }, conMontos: true, mapeoIA: sinIA });
  await confirmarImportacion({ id_organizacion: O, id_importacion: prevCsv.id_importacion, conMontos: true });
  const deshecha = await cerrarImportacion({ id_organizacion: O, id_importacion: prevCsv.id_importacion, id_usuario: U });
  check(deshecha.estado === 'DESHECHA' && deshecha.registros_borrados === 1, 'deshacer una CONFIRMADA borra sus registros');
  check((await listarImportaciones(O)).length === 3, 'historial de importaciones');
  check((await estado(crearImportacion({ id_organizacion: O, id_usuario: U, archivo: { buffer: Buffer.from('basura sin titulos\n1\n'), nombre: 'x.csv' }, conMontos: true, mapeoIA: sinIA }))) === 400, 'archivo sin titulos -> 400');

  // ─── Resumen ───────────────────────────────────────────────────────────────
  console.log('\nRESUMEN');
  const res = await resumenFinanzas({ id_organizacion: O, query: { desde: '2026-12-01', hasta: '2026-12-31' } });
  check(res.cantidades.con_flete === 2 && res.cantidades.importados === 1, 'cuenta el viaje FINALIZADO con precio pagado y el importado con mercaderia', res.cantidades);
  check(res.totales.flete === 60000 + 45000, 'flete total = pagado + importado', res.totales.flete);
  check(res.por_producto.length === 2 && res.por_producto.some((p) => p.flete_por_unidad != null), 'por producto con flete por unidad');
  check(res.por_periodo.length > 0 && res.rango.desde === '2026-12-01', 'por periodo y rango');
  const resOtra = await resumenFinanzas({ id_organizacion: otra.id_organizacion, query: { desde: '2026-12-01', hasta: '2026-12-31' } });
  check(resOtra.cantidades.con_mercaderia === 0, 'el resumen de otra PyME no ve nada de esta');

  // ─── Exportar ──────────────────────────────────────────────────────────────
  console.log('\nEXPORTAR');
  const conF = await exportarViajes({ id_organizacion: O, query: { desde: '2026-12-01', hasta: '2026-12-31', importados: true }, conFinanzas: true });
  const hojas = await readExcelFile(conF.buffer);
  const nombres = hojas.map((h) => h.sheet);
  check(JSON.stringify(nombres) === JSON.stringify(['Viajes', 'Paradas', 'Productos', 'Importados']), 'con FINANZAS: 4 hojas', nombres);
  const viajesHoja = hojas[0].data;
  check(viajesHoja.length === 3 && viajesHoja[0].includes('% flete sobre venta'), 'Viajes: 2 viajes + titulos, con columnas de finanzas');
  const fila1 = viajesHoja.find((f) => f[0] === v1.id_viaje);
  check(fila1 && fila1[viajesHoja[0].indexOf('Flete pagado')] === 60000 && fila1[viajesHoja[0].indexOf('Origen')] === 'Depósito Avellaneda', 'fila del viaje con flete pagado y origen');
  check(new Date(fila1[1]).toISOString() === '2026-12-02T10:00:00.000Z', 'fecha en hora de Buenos Aires (13:00Z -> 10:00)', fila1[1]);
  check(hojas[2].data.length === 3, 'Productos: 2 renglones');
  const sinF = await exportarViajes({ id_organizacion: O, query: { importados: false }, conFinanzas: false });
  const hojasSin = await readExcelFile(sinF.buffer);
  check(JSON.stringify(hojasSin.map((h) => h.sheet)) === JSON.stringify(['Viajes', 'Paradas']), 'sin FINANZAS y sin importados: 2 hojas');
  check(!hojasSin[0].data[0].some((t) => /Mercader|ganancia/i.test(t)), 'sin FINANZAS: ninguna columna de mercaderia');
  check((await estado(exportarViajes({ id_organizacion: O, query: { desde: '2026-13-01' }, conFinanzas: false }))) === 400, 'fecha invalida -> 400');
}

async function limpiar() {
  const orgs = creados.orgs;
  const viajes = (await prisma.viaje.findMany({ where: { id_organizacion: { in: orgs } }, select: { id_viaje: true } })).map((v) => v.id_viaje);
  await prisma.parada.deleteMany({ where: { id_viaje: { in: viajes } } });
  await prisma.viaje.deleteMany({ where: { id_viaje: { in: viajes } } });
  await prisma.vinculoChofer.deleteMany({ where: { id_organizacion: { in: orgs } } });
  await prisma.organizacion.deleteMany({ where: { id_organizacion: { in: orgs } } });
  const conductores = await prisma.conductor.findMany({ where: { id_usuario: { in: creados.usuarios } }, select: { id_conductor: true } });
  await prisma.vehiculo.deleteMany({ where: { id_conductor: { in: conductores.map((c) => c.id_conductor) } } });
  await prisma.conductor.deleteMany({ where: { id_usuario: { in: creados.usuarios } } });
  await prisma.cliente.deleteMany({ where: { id_usuario: { in: creados.usuarios } } });
  await prisma.usuario.deleteMany({ where: { id_usuario: { in: creados.usuarios } } });
  const quedan = await Promise.all([
    prisma.organizacion.count({ where: { id_organizacion: { in: orgs } } }),
    prisma.usuario.count({ where: { id_usuario: { in: creados.usuarios } } }),
    prisma.productoCatalogo.count({ where: { id_organizacion: { in: orgs } } }),
    prisma.importacion.count({ where: { id_organizacion: { in: orgs } } }),
    prisma.viajeImportado.count({ where: { id_organizacion: { in: orgs } } }),
    prisma.finanzasViaje.count({ where: { id_viaje: { in: viajes } } }),
    prisma.productoViaje.count({ where: { id_viaje: { in: viajes } } }),
  ]);
  check(quedan.every((n) => n === 0), 'LIMPIEZA: no quedo nada de lo creado por el test', quedan);
}

try {
  await main();
} catch (err) {
  fallas += 1;
  console.error('ERROR inesperado:', err);
} finally {
  try {
    await limpiar();
  } catch (err) {
    fallas += 1;
    console.error('ERROR al limpiar:', err);
  }
  await prisma.$disconnect();
  console.log(`\n${oks} OK, ${fallas} fallas`);
  process.exit(fallas > 0 ? 1 : 0);
}
