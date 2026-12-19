// IMPORTACION — lee el archivo subido (.xlsx o .csv) a { encabezados, filas }.
//
// - .xlsx con read-excel-file. ANTES de descomprimir se mira el directorio del
//   zip (fflate, sin descomprimir nada) y se rechaza si lo descomprimido pasa
//   IMPORTACION_MAX_DESCOMPRIMIDO_MB (un "zip bomb" de 5 MB puede pesar GB).
// - .csv: UTF-8 (o Windows-1252, lo que guarda Excel en español), separador
//   ; , o tab (el que mas aparece en la primera linea), comillas RFC 4180.
// - .xls (Excel 97-2003) no se soporta: 400 con "guardalo como .xlsx".
// - Fila de encabezados: la primera (de las 15 primeras) con al menos 2 celdas
//   y mayoria de textos. Las filas de datos son las de abajo.
import readExcelFile from 'read-excel-file/node';
import { unzipSync } from 'fflate';
import { TextDecoder } from 'node:util';
import { ErrorNegocio } from '../error-negocio.js';
import { celdaGuardable, esVacio } from './valores.js';

const entero = (v, def) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
};
export const maxFilasImportacion = () => entero(process.env.IMPORTACION_MAX_FILAS, 5000);
export const maxMbImportacion = () => entero(process.env.IMPORTACION_MAX_MB, 5);
const maxDescomprimidoBytes = () => entero(process.env.IMPORTACION_MAX_DESCOMPRIMIDO_MB, 60) * 1024 * 1024;
export const MAX_COLUMNAS = 60;

const esZip = (buf) => buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
const esXlsViejo = (buf) => buf.length > 8 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0;

export function tipoDeArchivo(nombre, buffer) {
  if (esZip(buffer)) return 'xlsx';
  if (esXlsViejo(buffer) || /\.xls$/i.test(nombre ?? '')) return 'xls';
  return 'csv';
}

// Suma lo descomprimido mirando solo el directorio central (no descomprime).
export function verificarZip(buffer, maximo = maxDescomprimidoBytes()) {
  let total = 0;
  let archivos = 0;
  try {
    unzipSync(buffer, {
      filter: (f) => {
        total += f.originalSize;
        archivos += 1;
        return false;
      },
    });
  } catch {
    throw new ErrorNegocio(400, 'El archivo .xlsx esta dañado o no es un Excel valido');
  }
  if (archivos === 0) throw new ErrorNegocio(400, 'El archivo .xlsx esta vacio');
  if (total > maximo) throw new ErrorNegocio(413, 'El Excel es demasiado grande una vez descomprimido');
}

// ─── CSV ─────────────────────────────────────────────────────────────────────

function decodificar(buffer) {
  let texto;
  try {
    texto = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    texto = new TextDecoder('windows-1252').decode(buffer);
  }
  return texto.replace(/^\uFEFF/, '');
}

function separadorDe(texto) {
  const primera = texto.split(/\r?\n/, 1)[0] ?? '';
  const sinComillas = primera.replace(/"[^"]*"/g, '');
  const cuenta = (c) => sinComillas.split(c).length - 1;
  const opciones = [';', ',', '\t'].map((c) => [c, cuenta(c)]).sort((a, b) => b[1] - a[1]);
  return opciones[0][1] > 0 ? opciones[0][0] : ',';
}

export function parsearCsv(texto) {
  const sep = separadorDe(texto);
  const filas = [];
  let fila = [];
  let celda = '';
  let comillas = false;
  for (let i = 0; i < texto.length; i += 1) {
    const ch = texto[i];
    if (comillas) {
      if (ch === '"') {
        if (texto[i + 1] === '"') {
          celda += '"';
          i += 1;
        } else comillas = false;
      } else celda += ch;
    } else if (ch === '"' && celda === '') {
      comillas = true;
    } else if (ch === sep) {
      fila.push(celda);
      celda = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && texto[i + 1] === '\n') i += 1;
      fila.push(celda);
      filas.push(fila);
      fila = [];
      celda = '';
    } else celda += ch;
  }
  if (celda !== '' || fila.length > 0) {
    fila.push(celda);
    filas.push(fila);
  }
  return filas.map((f) => f.map((c) => (c.trim() === '' ? null : c.trim())));
}

// Un error que no se arregla probando la hoja siguiente (archivo demasiado grande).
const fatal = (err) => Object.assign(err, { fatal: true });

// ─── Encabezados ─────────────────────────────────────────────────────────────

export function detectarEncabezados(filasCrudas) {
  const limite = Math.min(filasCrudas.length, 15);
  for (let r = 0; r < limite; r += 1) {
    const celdas = (filasCrudas[r] ?? []).filter((c) => !esVacio(c));
    const textos = celdas.filter((c) => typeof c === 'string' && !/^[\d.,\s$-]+$/.test(c));
    if (celdas.length >= 2 && textos.length * 2 >= celdas.length) return r;
  }
  return -1;
}

export function armarTabla(filasCrudas) {
  const r = detectarEncabezados(filasCrudas);
  if (r < 0) {
    throw new ErrorNegocio(400, 'No encontramos la fila de títulos: la primera fila tiene que tener los nombres de las columnas');
  }
  let ancho = 0;
  for (const f of filasCrudas) {
    for (let i = (f?.length ?? 0) - 1; i >= 0; i -= 1) {
      if (!esVacio(f[i])) {
        ancho = Math.max(ancho, i + 1);
        break;
      }
    }
  }
  if (ancho > MAX_COLUMNAS) throw fatal(new ErrorNegocio(400, `El archivo tiene mas de ${MAX_COLUMNAS} columnas`));
  const encabezados = Array.from({ length: ancho }, (_, i) => {
    const h = filasCrudas[r][i];
    return esVacio(h) ? '' : String(h instanceof Date ? h.toISOString().slice(0, 10) : h).trim().slice(0, 100);
  });
  const filas = [];
  for (let k = r + 1; k < filasCrudas.length; k += 1) {
    const f = filasCrudas[k] ?? [];
    const celdas = Array.from({ length: ancho }, (_, i) => celdaGuardable(f[i] ?? null));
    if (celdas.every(esVacio)) continue;
    filas.push({ numero: k + 1, celdas });
  }
  const max = maxFilasImportacion();
  if (filas.length > max) {
    throw fatal(new ErrorNegocio(400, `El archivo tiene ${filas.length} filas: el maximo por importacion es ${max}. Dividilo en partes.`));
  }
  if (filas.length === 0) throw new ErrorNegocio(400, 'El archivo no tiene filas con datos debajo de los títulos');
  return { encabezados, filas };
}

// -> { hoja, hojas, encabezados, filas }
export async function leerArchivo({ buffer, nombre, hoja }) {
  const tipo = tipoDeArchivo(nombre, buffer);
  if (tipo === 'xls') {
    throw new ErrorNegocio(400, 'Los .xls (Excel 97-2003) no se pueden leer: abrilo en Excel y guardalo como .xlsx o .csv');
  }
  if (tipo === 'csv') {
    const texto = decodificar(buffer);
    if (texto.includes('\u0000')) throw new ErrorNegocio(400, 'El archivo no es un Excel (.xlsx) ni un CSV');
    return { hoja: null, hojas: [], ...armarTabla(parsearCsv(texto)) };
  }

  verificarZip(buffer);
  let hojas;
  try {
    hojas = await readExcelFile(buffer);
  } catch {
    throw new ErrorNegocio(400, 'No se pudo leer el Excel: revisá que sea un .xlsx valido');
  }
  const nombres = hojas.map((h) => h.sheet);
  if (hoja != null) {
    const elegida = hojas.find((h) => h.sheet === hoja);
    if (!elegida) throw new ErrorNegocio(400, `El Excel no tiene una hoja llamada "${hoja}"`);
    return { hoja: elegida.sheet, hojas: nombres, ...armarTabla(elegida.data) };
  }
  // La primera hoja que tenga titulos y datos.
  let primerError = null;
  for (const h of hojas) {
    try {
      return { hoja: h.sheet, hojas: nombres, ...armarTabla(h.data) };
    } catch (err) {
      if (!(err instanceof ErrorNegocio) || err.fatal) throw err;
      primerError ??= err;
    }
  }
  throw primerError ?? new ErrorNegocio(400, 'El Excel no tiene datos');
}
