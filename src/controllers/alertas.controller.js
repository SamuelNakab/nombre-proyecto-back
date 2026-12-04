// HTTP del historial de alertas de la PyME y de los tokens de push.
//
// - GET   /api/organizaciones/:id/alertas         (VER_VIAJES)
// - PATCH /api/organizaciones/:id/alertas/vistas  (VER_VIAJES): "vista" es POR USUARIO
// - POST / DELETE /api/auth/push-token            (cualquier usuario autenticado)
import { z } from 'zod';
import prisma from '../config/prisma.js';
import { responderErrorNegocio } from '../services/error-negocio.js';
import { responder400 } from '../services/errores-validacion.js';
import { ID_MAX } from '../services/id-param.js';
import { listarAlertas, marcarVistas } from '../services/alertas.service.js';
import { TIPOS_ALERTA } from '../services/notificaciones-reglas.js';
import { esTokenExpo } from '../services/push.service.js';

const manejar = (fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
};

const idPositivo = z.coerce.number().int().min(1).max(ID_MAX);

const schemaListar = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  solo_no_vistas: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  id_viaje: idPositivo.optional(),
  tipo: z.enum(TIPOS_ALERTA, { error: `tipo invalido. Valores validos: ${TIPOS_ALERTA.join(', ')}` }).optional(),
});

// GET /api/organizaciones/:id/alertas
export const listar = manejar(async (req, res) => {
  const parsed = schemaListar.safeParse(req.query ?? {});
  if (!parsed.success) return responder400(res, parsed);
  return res.status(200).json(await listarAlertas(req.id_organizacion, req.usuario.id_usuario, parsed.data));
});

const schemaVistas = z
  .object({
    ids: z.array(idPositivo).min(1).max(500).optional(),
    todas: z.literal(true).optional(),
  })
  .refine((d) => (d.ids ? 1 : 0) + (d.todas ? 1 : 0) === 1, {
    message: 'Mandá ids (lista de id_alerta) o todas: true, no las dos',
  });

// PATCH /api/organizaciones/:id/alertas/vistas
export const marcar = manejar(async (req, res) => {
  const parsed = schemaVistas.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  return res.status(200).json(await marcarVistas(req.id_organizacion, req.usuario.id_usuario, parsed.data));
});

// ─── Tokens de push (Expo) ───────────────────────────────────────────────────

const maxTokensPorUsuario = () => {
  const n = Number(process.env.PUSH_MAX_TOKENS_POR_USUARIO);
  return Number.isInteger(n) && n > 0 ? n : 10;
};

const schemaToken = z.object({
  token: z
    .string({ error: 'token es requerido' })
    .refine(esTokenExpo, 'token invalido: tiene que ser un ExponentPushToken[...] de Expo'),
  plataforma: z.enum(['ios', 'android', 'web'], { error: 'plataforma invalida: ios, android o web' }).optional(),
});

async function guardarToken(id_usuario, token, plataforma) {
  const datos = { id_usuario, plataforma: plataforma ?? null };
  try {
    return await prisma.pushToken.upsert({ where: { token }, create: { token, ...datos }, update: datos });
  } catch (err) {
    // Dos registros del mismo token a la vez: el segundo INSERT choca con el
    // unique. Ya existe: se actualiza.
    if (err.code === 'P2002') return prisma.pushToken.update({ where: { token }, data: datos });
    throw err;
  }
}

// POST /api/auth/push-token { token, plataforma? }
// La app lo manda cada vez que abre (y al iniciar sesion): si el token cambio, se
// actualiza solo. Un token es de UN usuario: si otra cuenta lo registra en el
// mismo celular, pasa a esa cuenta. Tope PUSH_MAX_TOKENS_POR_USUARIO (10): se
// borran los mas viejos.
export const registrarPushToken = manejar(async (req, res) => {
  const parsed = schemaToken.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  const { id_usuario } = req.usuario;
  await guardarToken(id_usuario, parsed.data.token, parsed.data.plataforma);

  const sobrantes = await prisma.pushToken.findMany({
    where: { id_usuario },
    orderBy: [{ actualizado_en: 'desc' }, { id_push_token: 'desc' }],
    skip: maxTokensPorUsuario(),
    select: { id_push_token: true },
  });
  if (sobrantes.length > 0) {
    await prisma.pushToken.deleteMany({ where: { id_push_token: { in: sobrantes.map((t) => t.id_push_token) } } });
  }
  return res.status(200).json({ registrado: true });
});

// DELETE /api/auth/push-token { token } — al cerrar sesion. Idempotente.
export const eliminarPushToken = manejar(async (req, res) => {
  const parsed = z.object({ token: z.string({ error: 'token es requerido' }).min(1) }).safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  const r = await prisma.pushToken.deleteMany({ where: { token: parsed.data.token, id_usuario: req.usuario.id_usuario } });
  return res.status(200).json({ eliminado: r.count > 0 });
});
