// HTTP de los LUGARES GUARDADOS de una PyME (Paso 4): Zod + respuesta. La logica
// vive en lugar.service.js. Rutas bajo /api/organizaciones/:id/lugares: leer con
// VER_VIAJES, crear / editar / borrar con GESTIONAR_VIAJES (requierePermiso deja
// req.id_organizacion). Un lugar de otra PyME
// da 404, igual que uno que no existe.
import { z } from 'zod';
import { responderErrorNegocio } from '../services/error-negocio.js';
import { listarLugares, crearLugar, editarLugar, borrarLugar } from '../services/lugar.service.js';
import { responder400 } from '../services/errores-validacion.js';
import { idParam } from '../services/id-param.js';
import { schemaAcceso, schemaPisos, faltanPisos, MENSAJE_PISOS } from '../services/viaje-validacion.js';

const nombre = z
  .string({ error: 'nombre es requerido' })
  .trim()
  .min(1, 'nombre es requerido')
  .max(80, 'nombre puede tener como maximo 80 caracteres');
const direccion = z
  .string({ error: 'direccion es requerida' })
  .trim()
  .min(1, 'direccion es requerida')
  .max(300, 'direccion puede tener como maximo 300 caracteres');
const lat = z.number({ error: 'lat es requerido' }).min(-90, 'lat invalida').max(90, 'lat invalida');
const lng = z.number({ error: 'lng es requerido' }).min(-180, 'lng invalida').max(180, 'lng invalida');

// Precio v2: acceso y pisos POR DEFECTO de las paradas que usen el lugar.
// Opcionales; null = no declarado. pisos obligatorio con ESCALERA / ASCENSOR
// (al editar se valida el estado resultante en el service).
const acceso_por_defecto = schemaAcceso.nullable().optional();
const pisos_por_defecto = schemaPisos.nullable().optional();

const schemaCrear = z
  .object({ nombre, direccion, lat, lng, acceso_por_defecto, pisos_por_defecto })
  .refine((d) => !faltanPisos(d.acceso_por_defecto, d.pisos_por_defecto), { message: MENSAJE_PISOS });
const schemaEditar = z
  .object({
    nombre: nombre.optional(),
    direccion: direccion.optional(),
    lat: lat.optional(),
    lng: lng.optional(),
    acceso_por_defecto,
    pisos_por_defecto,
  })
  .refine((d) => Object.values(d).some((v) => v !== undefined), {
    message: 'Mandá al menos un campo para editar (nombre, direccion, lat o lng)',
  });

const manejar = (fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
};

function idLugarDe(req, res) {
  const n = idParam(req.params.idLugar);
  if (n) return n;
  res.status(400).json({ error: 'id de lugar invalido' });
  return null;
}

// GET /api/organizaciones/:id/lugares
export const listar = manejar(async (req, res) => res.status(200).json(await listarLugares(req.id_organizacion)));

// POST /api/organizaciones/:id/lugares
export const crear = manejar(async (req, res) => {
  const parsed = schemaCrear.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  const lugar = await crearLugar({
    id_organizacion: req.id_organizacion,
    id_usuario: req.usuario.id_usuario,
    datos: parsed.data,
  });
  return res.status(201).json(lugar);
});

// PUT /api/organizaciones/:id/lugares/:idLugar
export const editar = manejar(async (req, res) => {
  const id_lugar = idLugarDe(req, res);
  if (!id_lugar) return;
  const parsed = schemaEditar.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  return res
    .status(200)
    .json(await editarLugar({ id_organizacion: req.id_organizacion, id_lugar, datos: parsed.data }));
});

// DELETE /api/organizaciones/:id/lugares/:idLugar (soft delete)
export const borrar = manejar(async (req, res) => {
  const id_lugar = idLugarDe(req, res);
  if (!id_lugar) return;
  return res.status(200).json(
    await borrarLugar({ id_organizacion: req.id_organizacion, id_usuario: req.usuario.id_usuario, id_lugar })
  );
});
