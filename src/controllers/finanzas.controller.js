// HTTP de FINANZAS (19-12-2026): Zod + respuesta. La logica vive en
// finanzas.service.js. Todas las rutas exigen el permiso FINANZAS (el dueño lo
// tiene siempre); requierePermiso deja req.id_organizacion.
import { z } from 'zod';
import { responderErrorNegocio } from '../services/error-negocio.js';
import { responder400 } from '../services/errores-validacion.js';
import { idParam, ID_MAX } from '../services/id-param.js';
import { MAX_RENGLONES, MONTO_MAXIMO } from '../services/finanzas-reglas.js';
import {
  listarProductos,
  crearProducto,
  editarProducto,
  borrarProducto,
  obtenerFinanzasViaje,
  guardarFinanzasViaje,
  borrarFinanzasViaje,
  resumenFinanzas,
} from '../services/finanzas.service.js';

// ─── Schemas ─────────────────────────────────────────────────────────────────

const monto = (campo) =>
  z
    .number({ error: `${campo} debe ser un número` })
    .min(0, `${campo} no puede ser negativo`)
    .max(MONTO_MAXIMO, `${campo} es demasiado grande`);
const nombre = z
  .string({ error: 'nombre es requerido' })
  .trim()
  .min(1, 'nombre es requerido')
  .max(120, 'nombre puede tener como maximo 120 caracteres');
const unidad = z
  .string({ error: 'unidad debe ser texto' })
  .trim()
  .min(1, 'unidad no puede estar vacia')
  .max(30, 'unidad puede tener como maximo 30 caracteres')
  .nullable()
  .optional();

const schemaProducto = z.object({
  nombre,
  unidad,
  costo_unitario: monto('costo_unitario').nullable().optional(),
  precio_venta_unitario: monto('precio_venta_unitario').nullable().optional(),
});
const schemaEditarProducto = z
  .object({
    nombre: nombre.optional(),
    unidad,
    costo_unitario: monto('costo_unitario').nullable().optional(),
    precio_venta_unitario: monto('precio_venta_unitario').nullable().optional(),
  })
  .refine((d) => Object.values(d).some((v) => v !== undefined), {
    message: 'Mandá al menos un campo para editar (nombre, unidad, costo_unitario o precio_venta_unitario)',
  });

const renglon = z.object({
  id_producto: z
    .number({ error: 'id_producto debe ser un número' })
    .int('id_producto invalido')
    .positive('id_producto invalido')
    .max(ID_MAX, 'id_producto invalido')
    .optional(),
  nombre: nombre.optional(),
  unidad,
  cantidad: z
    .number({ error: 'cantidad es requerida' })
    .positive('cantidad tiene que ser mayor a 0')
    .max(1e9, 'cantidad es demasiado grande'),
  costo_unitario: monto('costo_unitario').nullable().optional(),
  precio_venta_unitario: monto('precio_venta_unitario').optional(),
});

const schemaFinanzas = z.discriminatedUnion(
  'modo',
  [
    z.object({
      modo: z.literal('TOTAL'),
      mercaderia_venta: monto('mercaderia_venta'),
      mercaderia_costo: monto('mercaderia_costo').nullable().optional(),
    }),
    z.object({
      modo: z.literal('PRODUCTOS'),
      productos: z
        .array(renglon, { error: 'productos debe ser una lista' })
        .min(1, 'Cargá al menos un producto')
        .max(MAX_RENGLONES, `Un viaje puede tener como maximo ${MAX_RENGLONES} productos`),
    }),
  ],
  { error: 'modo debe ser TOTAL o PRODUCTOS' }
);

const texto = (campo) => z.string({ error: `${campo} debe ser texto` }).optional();
const schemaQuery = z.object({ desde: texto('desde'), hasta: texto('hasta'), agrupar: texto('agrupar') });

// ─── Helpers ─────────────────────────────────────────────────────────────────

const manejar = (fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
};

function idDe(req, res, param, mensaje) {
  const n = idParam(req.params[param]);
  if (n) return n;
  res.status(400).json({ error: mensaje });
  return null;
}

// ─── Catalogo ────────────────────────────────────────────────────────────────

// GET /api/organizaciones/:id/productos
export const listar = manejar(async (req, res) => res.status(200).json(await listarProductos(req.id_organizacion)));

// POST /api/organizaciones/:id/productos
export const crear = manejar(async (req, res) => {
  const parsed = schemaProducto.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  const p = await crearProducto({ id_organizacion: req.id_organizacion, id_usuario: req.usuario.id_usuario, datos: parsed.data });
  return res.status(201).json(p);
});

// PUT /api/organizaciones/:id/productos/:idProducto
export const editar = manejar(async (req, res) => {
  const id_producto = idDe(req, res, 'idProducto', 'id de producto invalido');
  if (!id_producto) return;
  const parsed = schemaEditarProducto.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  return res.status(200).json(await editarProducto({ id_organizacion: req.id_organizacion, id_producto, datos: parsed.data }));
});

// DELETE /api/organizaciones/:id/productos/:idProducto (soft delete)
export const borrar = manejar(async (req, res) => {
  const id_producto = idDe(req, res, 'idProducto', 'id de producto invalido');
  if (!id_producto) return;
  return res
    .status(200)
    .json(await borrarProducto({ id_organizacion: req.id_organizacion, id_usuario: req.usuario.id_usuario, id_producto }));
});

// ─── Finanzas de un viaje ────────────────────────────────────────────────────

// GET /api/organizaciones/:id/viajes/:idViaje/finanzas
export const obtenerViaje = manejar(async (req, res) => {
  const id_viaje = idDe(req, res, 'idViaje', 'id de viaje invalido');
  if (!id_viaje) return;
  return res.status(200).json(await obtenerFinanzasViaje(req.id_organizacion, id_viaje));
});

// PUT /api/organizaciones/:id/viajes/:idViaje/finanzas (reemplaza todo)
export const guardarViaje = manejar(async (req, res) => {
  const id_viaje = idDe(req, res, 'idViaje', 'id de viaje invalido');
  if (!id_viaje) return;
  const parsed = schemaFinanzas.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  const { creado, ...cuerpo } = await guardarFinanzasViaje({
    id_organizacion: req.id_organizacion,
    id_viaje,
    id_usuario: req.usuario.id_usuario,
    datos: parsed.data,
  });
  return res.status(creado ? 201 : 200).json(cuerpo);
});

// DELETE /api/organizaciones/:id/viajes/:idViaje/finanzas
export const borrarViaje = manejar(async (req, res) => {
  const id_viaje = idDe(req, res, 'idViaje', 'id de viaje invalido');
  if (!id_viaje) return;
  return res.status(200).json(await borrarFinanzasViaje({ id_organizacion: req.id_organizacion, id_viaje }));
});

// ─── Resumen ─────────────────────────────────────────────────────────────────

// GET /api/organizaciones/:id/finanzas?desde=&hasta=&agrupar=
export const resumen = manejar(async (req, res) => {
  const parsed = schemaQuery.safeParse(req.query ?? {});
  if (!parsed.success) return responder400(res, parsed);
  return res.status(200).json(await resumenFinanzas({ id_organizacion: req.id_organizacion, query: parsed.data }));
});

// Exportado para los tests unitarios.
export const SCHEMAS = { schemaProducto, schemaEditarProducto, schemaFinanzas };
