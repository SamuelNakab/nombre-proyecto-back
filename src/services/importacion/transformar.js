// IMPORTACION — filas crudas + mapeo -> registros de Fleter (PURO, sin DB).
//
// - Una fila TODA vacia se saltea (filas_vacias).
// - Un valor que no se entiende (fecha o monto mal escrito) deja ESE campo en
//   null y suma un error de la fila; la fila se importa igual.
// - Una fila sin fecha, origen ni destino no se importa (no seria un viaje).
// - Las columnas que no corresponden a ningun campo van a `extras`
//   ({ encabezado: valor }) para no perder nada.
// - Montos de mercaderia (campos con montos: true): solo si quien sube tiene
//   FINANZAS; si no, se descartan y montos_omitidos = true.
// - Chofer y patente se buscan entre los choferes VINCULADOS a la PyME: si
//   coinciden se guardan id_conductor / id_vehiculo; el texto queda igual.

import { CAMPOS_IMPORTACION, campoDe } from './columnas.js';
import {
  esVacio,
  celdaComoTexto,
  parsearTexto,
  parsearMonto,
  parsearNumero,
  parsearFecha,
  parsearHora,
  instanteLocal,
  normalizarPatente,
  normalizarNombre,
} from './valores.js';

const LARGO_MAXIMO = {
  origen: 300,
  destino: 300,
  paradas_intermedias: 1000,
  empresa_logistica: 120,
  chofer: 120,
  patente: 15,
  motivo: 120,
  descripcion: 500,
  estado: 60,
  notas: 1000,
};

// choferes = [{ id_conductor, nombre, apellido, vehiculos: [{ id_vehiculo, patente }] }]
export function indiceChoferes(choferes) {
  const porNombre = new Map();
  const porPatente = new Map();
  const agregar = (mapa, clave, valor) => {
    if (!clave) return;
    const previo = mapa.get(clave);
    // Dos choferes con el mismo nombre = ambiguo: no se asocia ninguno.
    mapa.set(clave, previo && previo.id_conductor !== valor.id_conductor ? { ambiguo: true } : valor);
  };
  for (const c of choferes) {
    const n = normalizarNombre(c.nombre);
    const a = normalizarNombre(c.apellido);
    agregar(porNombre, normalizarNombre(`${n} ${a}`), { id_conductor: c.id_conductor });
    agregar(porNombre, normalizarNombre(`${a} ${n}`), { id_conductor: c.id_conductor });
    for (const v of c.vehiculos ?? []) {
      agregar(porPatente, normalizarPatente(v.patente), { id_conductor: c.id_conductor, id_vehiculo: v.id_vehiculo });
    }
  }
  return { porNombre, porPatente };
}

function asociar(indice, chofer, patente) {
  const porNombre = chofer ? indice.porNombre.get(normalizarNombre(chofer)) : null;
  const porPatente = patente ? indice.porPatente.get(normalizarPatente(patente)) : null;
  const id_conductor = porNombre && !porNombre.ambiguo ? porNombre.id_conductor : null;
  let id_vehiculo = null;
  let conductorDePatente = null;
  if (porPatente && !porPatente.ambiguo) {
    id_vehiculo = porPatente.id_vehiculo;
    conductorDePatente = porPatente.id_conductor;
  }
  // Sin nombre de chofer y con la patente de un chofer vinculado: el chofer es
  // el dueño del vehiculo. Con un nombre que no coincide, no se adivina.
  return {
    id_conductor: id_conductor ?? (chofer ? null : conductorDePatente),
    id_vehiculo,
  };
}

function parsearCampo(def, celda, formatoFecha) {
  switch (def.tipo) {
    case 'fecha':
      return parsearFecha(celda, formatoFecha);
    case 'hora':
      return parsearHora(celda);
    case 'monto':
      return parsearMonto(celda);
    case 'numero':
      return parsearNumero(celda);
    default:
      return parsearTexto(celda, LARGO_MAXIMO[def.campo] ?? 500);
  }
}

// filas = [{ numero, celdas }] (numero = fila del archivo, 1-based).
export function transformarFilas({
  encabezados,
  filas,
  mapeo,
  formatoFecha = 'DMY',
  incluyeMontos,
  choferes = [],
  maxErrores = 200,
}) {
  const indice = indiceChoferes(choferes);
  const mapeados = Object.entries(mapeo).filter(([, i]) => i != null);
  const columnasMapeadas = new Set(mapeados.map(([, i]) => i));
  const montosOmitidos = !incluyeMontos && mapeados.some(([c]) => campoDe(c)?.montos);

  const registros = [];
  const errores = [];
  let erroresTotal = 0;
  let filasVacias = 0;
  let filasSinDatos = 0;
  const error = (fila, campo, mensaje) => {
    erroresTotal += 1;
    if (errores.length < maxErrores) errores.push({ fila, campo, error: mensaje });
  };

  for (const { numero, celdas } of filas) {
    if (celdas.every(esVacio)) {
      filasVacias += 1;
      continue;
    }
    const v = {};
    for (const [campo, i] of mapeados) {
      const def = campoDe(campo);
      if (def.montos && !incluyeMontos) continue;
      const celda = celdas[i];
      const r = parsearCampo(def, celda, formatoFecha);
      if (r.error) error(numero, campo, `${encabezados[i] || `Columna ${i + 1}`}: "${celdaComoTexto(celda)}" ${r.error}`);
      v[campo] = r.valor ?? null;
    }

    const fecha = instanteLocal(v.fecha ?? null, v.hora ?? null);
    if (!fecha && !v.origen && !v.destino) {
      filasSinDatos += 1;
      error(numero, null, 'La fila no tiene fecha, origen ni destino: no se importa');
      continue;
    }

    const extras = {};
    celdas.forEach((celda, i) => {
      if (columnasMapeadas.has(i) || esVacio(celda)) return;
      extras[encabezados[i] || `Columna ${i + 1}`] = celdaComoTexto(celda);
    });

    registros.push({
      fila: numero,
      fecha,
      origen: v.origen ?? null,
      destino: v.destino ?? null,
      paradas_intermedias: v.paradas_intermedias ?? null,
      empresa_logistica: v.empresa_logistica ?? null,
      chofer: v.chofer ?? null,
      patente: v.patente ?? null,
      motivo: v.motivo ?? null,
      descripcion: v.descripcion ?? null,
      distancia_km: v.distancia_km ?? null,
      estado_original: v.estado ?? null,
      notas: v.notas ?? null,
      flete: v.flete ?? null,
      mercaderia_venta: v.mercaderia_venta ?? null,
      mercaderia_costo: v.mercaderia_costo ?? null,
      extras: Object.keys(extras).length > 0 ? extras : null,
      ...asociar(indice, v.chofer, v.patente),
    });
  }

  return {
    registros,
    errores,
    errores_total: erroresTotal,
    filas_vacias: filasVacias,
    filas_sin_datos: filasSinDatos,
    montos_omitidos: montosOmitidos,
  };
}

// Las columnas del archivo con su campo asignado y un ejemplo (la primera celda
// no vacia), para la pantalla de revision.
export function describirColumnas(encabezados, filas, mapeo) {
  const campoPorColumna = new Map();
  for (const [campo, i] of Object.entries(mapeo)) {
    if (i == null) continue;
    campoPorColumna.set(i, [...(campoPorColumna.get(i) ?? []), campo]);
  }
  return encabezados.map((encabezado, i) => {
    const ejemplo = filas.find((f) => !esVacio(f.celdas[i]))?.celdas[i];
    return {
      indice: i,
      encabezado: encabezado || `Columna ${i + 1}`,
      campos: campoPorColumna.get(i) ?? [],
      ejemplo: ejemplo === undefined ? null : celdaComoTexto(ejemplo),
    };
  });
}

export const CAMPOS_PUBLICOS = CAMPOS_IMPORTACION.map(({ campo, tipo, descripcion, montos }) => ({
  campo,
  tipo,
  descripcion,
  requiere_finanzas: Boolean(montos),
}));
