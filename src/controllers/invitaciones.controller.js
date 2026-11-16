import { z } from 'zod';
import { responderErrorNegocio } from '../services/error-negocio.js';
import { canjearCodigo } from '../services/invitacion.service.js';
import { consumirIntentoCanje, ipDelRequest } from '../services/rate-limit-canje.service.js';
import { sincronizarSalasMiembro } from '../sockets/salas.js';
import { io } from '../sockets/index.js';
import { responder400 } from '../services/errores-validacion.js';

const schemaCanje = z.object({
  codigo: z.string({ error: 'codigo es requerido' }).min(1, 'codigo es requerido'),
});

// POST /api/invitaciones/canjear
// Orden: 503 sin secreto (middleware) -> 429 rate limit -> 400 body ->
// errores explicitos del estado del usuario -> "Codigo invalido" uniforme.
// El rate limit va ANTES de validar el body: un intento con basura cuenta igual.
export async function canjear(req, res) {
  const { permitido, retryAfter } = await consumirIntentoCanje({
    id_usuario: req.usuario.id_usuario,
    ip: ipDelRequest(req),
  });
  if (!permitido) {
    if (retryAfter) res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({ error: 'Demasiados intentos. Proba de nuevo en unos minutos' });
  }

  const parsed = schemaCanje.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);

  try {
    const resultado = await canjearCodigo({ usuario: req.usuario, codigo: parsed.data.codigo });
    // Un nuevo MIEMBRO entra a la sala de la PyME (eventos y tracking de sus
    // viajes) SOLO si sus permisos lo dejan (VER_VIAJES). El chofer no: recibe
    // lo suyo por su sala personal.
    if (resultado.tipo === 'MIEMBRO') {
      await sincronizarSalasMiembro(io, req.usuario.id_usuario, resultado.organizacion.id_organizacion);
    }
    return res.status(200).json(resultado);
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}
