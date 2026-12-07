// Suscripcion de las PyMEs desde el panel admin (piloto, 07-12-2026).
//   GET /api/admin/organizaciones                     lista con su suscripcion
//   GET /api/admin/organizaciones/:id/suscripcion     estado + historial
//   PUT /api/admin/organizaciones/:id/suscripcion     { estado, hasta?, nota? }
// Los protege el router de admin (token no revocado + ADMIN + ADMIN_PERMITIDOS).
import { z } from 'zod';
import prisma from '../config/prisma.js';
import { io } from '../sockets/index.js';
import { salaViajesOrganizacion } from '../sockets/salas.js';
import { responder400 } from '../services/errores-validacion.js';
import { idParam } from '../services/id-param.js';
import { responderErrorNegocio } from '../services/error-negocio.js';
import { localAUtc } from '../services/serie-fechas.js';
import { resumenSuscripcion } from '../services/suscripcion-reglas.js';
import {
  SELECT_SUSCRIPCION,
  cambiarSuscripcionAdmin,
  historialSuscripcion,
  listarOrganizacionesAdmin,
} from '../services/suscripcion.service.js';

const ESTADOS = ['TRIAL', 'ACTIVA', 'SUSPENDIDA'];

// "2027-01-31" = hasta el FIN de ese dia en Buenos Aires (23:59:59); tambien
// acepta un instante ISO completo. null / ausente = sin fecha.
export function parsearHasta(valor) {
  if (valor == null) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(valor);
  if (m) {
    const [anio, mes, dia] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const d = localAUtc({ anio, mes, dia, hora: 23, minuto: 59, segundo: 59 });
    // 2027-02-31 -> otra fecha: invalida
    const vuelta = new Date(Date.UTC(anio, mes - 1, dia));
    if (vuelta.getUTCMonth() !== mes - 1) return undefined;
    return d;
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(valor)) return undefined;
  const d = new Date(valor);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

export const schemaCambioSuscripcion = z.object({
  estado: z.enum(ESTADOS, { error: 'estado tiene que ser TRIAL, ACTIVA o SUSPENDIDA' }),
  hasta: z
    .string({ error: 'hasta tiene que ser una fecha (AAAA-MM-DD)' })
    .nullable()
    .optional()
    .refine((v) => v == null || parsearHasta(v) !== undefined, 'hasta tiene que ser una fecha valida (AAAA-MM-DD)'),
  nota: z.string().trim().max(500, 'nota puede tener como máximo 500 caracteres').optional(),
});

const schemaLista = z.object({
  estado: z.enum(ESTADOS, { error: 'estado tiene que ser TRIAL, ACTIVA o SUSPENDIDA' }).optional(),
  q: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export async function listarOrganizaciones(req, res) {
  const parsed = schemaLista.safeParse(req.query ?? {});
  if (!parsed.success) return responder400(res, parsed);
  return res.json(await listarOrganizacionesAdmin(parsed.data));
}

export async function obtenerSuscripcion(req, res) {
  const id_organizacion = idParam(req.params.id);
  if (!id_organizacion) return res.status(400).json({ error: 'id de PyME invalido' });
  const org = await prisma.organizacion.findUnique({
    where: { id_organizacion },
    select: { ...SELECT_SUSCRIPCION, nombre: true },
  });
  if (!org) return res.status(404).json({ error: 'PyME no encontrada' });
  return res.json({
    id_organizacion,
    nombre: org.nombre,
    suscripcion: resumenSuscripcion(org),
    historial: await historialSuscripcion(id_organizacion),
  });
}

export async function cambiarSuscripcion(req, res) {
  const id_organizacion = idParam(req.params.id);
  if (!id_organizacion) return res.status(400).json({ error: 'id de PyME invalido' });
  const parsed = schemaCambioSuscripcion.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  try {
    const r = await cambiarSuscripcionAdmin({
      id_organizacion,
      id_admin: req.usuario.id_usuario,
      estado: parsed.data.estado,
      hasta: parsearHasta(parsed.data.hasta ?? null),
      nota: parsed.data.nota ?? null,
    });
    // La web / app refrescan el cartel sin recargar.
    io?.to(salaViajesOrganizacion(id_organizacion)).emit('organizacion:suscripcion_actualizada', r);
    return res.json(r);
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}
