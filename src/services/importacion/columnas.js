// IMPORTACION — los campos de Fleter y el mapeo de columnas (PURO, sin DB).
//
// Un mapeo es { campo: indice_de_columna | null }. Lo arma la IA (ia.js) o, si
// no hay IA, mapeoPorReglas con los sinonimos de abajo; la PyME lo puede
// corregir a mano. Todo campo es OPCIONAL: lo que el archivo no trae queda null.
//
// montos: true = solo se importa si quien sube tiene el permiso FINANZAS.

import { normalizarNombre } from './valores.js';

export const CAMPOS_IMPORTACION = Object.freeze([
  {
    campo: 'fecha',
    tipo: 'fecha',
    descripcion: 'Fecha del viaje (dia de salida). Puede traer la hora.',
    sinonimos: ['fecha', 'fecha viaje', 'fecha del viaje', 'fecha salida', 'fecha de salida', 'dia', 'fecha carga', 'fecha de carga', 'fecha envio', 'fecha de envio', 'date'],
  },
  {
    campo: 'hora',
    tipo: 'hora',
    descripcion: 'Hora de salida, si viene en una columna aparte.',
    sinonimos: ['hora', 'hora salida', 'hora de salida', 'horario', 'hora de carga'],
  },
  {
    campo: 'origen',
    tipo: 'texto',
    descripcion: 'Lugar o direccion de salida (donde se carga).',
    sinonimos: ['origen', 'desde', 'salida', 'lugar de salida', 'lugar salida', 'direccion origen', 'direccion de origen', 'punto de partida', 'partida', 'retiro', 'lugar de carga', 'domicilio de carga', 'deposito'],
  },
  {
    campo: 'destino',
    tipo: 'texto',
    descripcion: 'Lugar o direccion de llegada (donde se entrega).',
    sinonimos: ['destino', 'hasta', 'llegada', 'lugar de llegada', 'lugar llegada', 'direccion destino', 'direccion de destino', 'entrega', 'lugar de entrega', 'direccion de entrega', 'domicilio de entrega', 'descarga', 'lugar de descarga'],
  },
  {
    campo: 'paradas_intermedias',
    tipo: 'texto',
    descripcion: 'Paradas intermedias del recorrido, en texto.',
    sinonimos: ['paradas', 'paradas intermedias', 'escalas', 'recorrido', 'puntos intermedios'],
  },
  {
    campo: 'empresa_logistica',
    tipo: 'texto',
    descripcion: 'Empresa de logistica o transporte que hizo el flete.',
    sinonimos: ['empresa de logistica', 'logistica', 'empresa logistica', 'transporte', 'transportista', 'empresa de transporte', 'empresa transporte', 'fletero', 'proveedor', 'proveedor flete', 'proveedor de flete', 'expreso'],
  },
  {
    campo: 'chofer',
    tipo: 'texto',
    descripcion: 'Nombre del chofer.',
    sinonimos: ['chofer', 'conductor', 'camionero', 'nombre chofer', 'nombre del chofer', 'fletero nombre'],
  },
  {
    campo: 'patente',
    tipo: 'texto',
    descripcion: 'Patente (dominio) del vehiculo.',
    sinonimos: ['patente', 'dominio', 'matricula', 'patente vehiculo', 'vehiculo patente'],
  },
  {
    campo: 'motivo',
    tipo: 'texto',
    descripcion: 'Motivo o tipo de viaje (por ejemplo: entrega a cliente, reposicion).',
    sinonimos: ['motivo', 'tipo de viaje', 'tipo viaje', 'concepto'],
  },
  {
    campo: 'descripcion',
    tipo: 'texto',
    descripcion: 'Descripcion de la carga o del viaje.',
    sinonimos: ['descripcion', 'detalle', 'detalle de la carga', 'descripcion de la carga', 'carga', 'mercaderia', 'productos'],
  },
  {
    campo: 'distancia_km',
    tipo: 'numero',
    descripcion: 'Distancia recorrida en kilometros.',
    sinonimos: ['km', 'kms', 'kilometros', 'distancia', 'distancia km', 'km recorridos'],
  },
  {
    campo: 'flete',
    tipo: 'monto',
    descripcion: 'Lo que se pago por el flete (precio del viaje), en pesos.',
    sinonimos: ['flete', 'costo flete', 'costo del flete', 'precio flete', 'precio del flete', 'valor flete', 'valor del flete', 'importe flete', 'monto flete', 'pago flete', 'tarifa', 'precio', 'importe', 'costo', 'costo envio', 'costo de envio'],
  },
  {
    campo: 'mercaderia_venta',
    tipo: 'monto',
    montos: true,
    descripcion: 'Valor de la mercaderia transportada a precio de venta, en pesos.',
    sinonimos: ['valor mercaderia', 'valor de la mercaderia', 'valor carga', 'valor de la carga', 'valor venta', 'valor de venta', 'venta', 'total venta', 'importe venta', 'monto mercaderia', 'valor declarado', 'valor factura', 'monto factura'],
  },
  {
    campo: 'mercaderia_costo',
    tipo: 'monto',
    montos: true,
    descripcion: 'Lo que le costo a la empresa la mercaderia transportada, en pesos.',
    sinonimos: ['costo mercaderia', 'costo de la mercaderia', 'costo carga', 'costo de la carga', 'costo producto', 'costo productos', 'costo de los productos'],
  },
  {
    campo: 'estado',
    tipo: 'texto',
    descripcion: 'Estado del viaje en el sistema anterior (entregado, pendiente...).',
    sinonimos: ['estado', 'situacion', 'status', 'estado del viaje'],
  },
  {
    campo: 'notas',
    tipo: 'texto',
    descripcion: 'Observaciones o comentarios.',
    sinonimos: ['notas', 'nota', 'observaciones', 'observacion', 'obs', 'comentarios', 'comentario'],
  },
]);

export const NOMBRES_CAMPOS = CAMPOS_IMPORTACION.map((c) => c.campo);
const POR_CAMPO = new Map(CAMPOS_IMPORTACION.map((c) => [c.campo, c]));
export const campoDe = (nombre) => POR_CAMPO.get(nombre) ?? null;

export const normalizarEncabezado = (h) => normalizarNombre(h).replace(/\bnro\b|\bn°|\bnum\b/g, 'numero');

// Puntaje de un encabezado para un campo: exacto 1000 + largo; contenido como
// palabras enteras = largo del sinonimo; nada = 0.
function puntaje(encabezado, sinonimos) {
  let mejor = 0;
  for (const s of sinonimos) {
    if (encabezado === s) return 1000 + s.length;
    if (` ${encabezado} `.includes(` ${s} `)) mejor = Math.max(mejor, s.length);
  }
  return mejor;
}

// Mapeo por sinonimos. Cada columna va a lo sumo a UN campo y cada campo toma
// a lo sumo UNA columna (la de mayor puntaje).
export function mapeoPorReglas(encabezados) {
  const candidatos = [];
  encabezados.forEach((h, indice) => {
    const e = normalizarEncabezado(h ?? '');
    if (!e) return;
    for (const c of CAMPOS_IMPORTACION) {
      const p = puntaje(e, c.sinonimos);
      if (p > 0) candidatos.push({ campo: c.campo, indice, p });
    }
  });
  candidatos.sort((a, b) => b.p - a.p || a.indice - b.indice);
  const mapeo = Object.fromEntries(NOMBRES_CAMPOS.map((c) => [c, null]));
  const usadas = new Set();
  for (const { campo, indice } of candidatos) {
    if (mapeo[campo] != null || usadas.has(indice)) continue;
    mapeo[campo] = indice;
    usadas.add(indice);
  }
  return mapeo;
}

// Valida un mapeo (de la IA o de la PyME). Devuelve { mapeo } normalizado (todos
// los campos, null los que faltan) o { error }. Reglas: solo campos conocidos;
// indices enteros dentro de las columnas; una columna no puede ir a dos campos
// (excepto fecha y hora, que pueden compartir la columna de "fecha y hora").
export function validarMapeo(entrada, cantidadColumnas) {
  if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) return { error: 'mapeo debe ser un objeto' };
  const mapeo = Object.fromEntries(NOMBRES_CAMPOS.map((c) => [c, null]));
  const porColumna = new Map();
  for (const [campo, indice] of Object.entries(entrada)) {
    if (!POR_CAMPO.has(campo)) return { error: `Campo desconocido en el mapeo: ${campo}` };
    if (indice == null) continue;
    if (!Number.isInteger(indice) || indice < 0 || indice >= cantidadColumnas) {
      return { error: `La columna del campo ${campo} no existe en el archivo` };
    }
    const otros = porColumna.get(indice) ?? [];
    const permitido = otros.every((o) => (o === 'fecha' && campo === 'hora') || (o === 'hora' && campo === 'fecha'));
    if (!permitido) return { error: `La columna ${indice + 1} esta asignada a dos campos (${otros[0]} y ${campo})` };
    porColumna.set(indice, [...otros, campo]);
    mapeo[campo] = indice;
  }
  return { mapeo };
}

export const hayMapeoUtil = (mapeo) => ['fecha', 'origen', 'destino'].some((c) => mapeo[c] != null);
