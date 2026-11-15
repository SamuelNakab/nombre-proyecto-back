import { z } from 'zod';
import { responderErrorNegocio } from '../services/error-negocio.js';
import { responder400 } from '../services/errores-validacion.js';
import { obtenerAnalytics } from '../services/analytics.service.js';
import { tienePermiso, PERMISOS } from '../services/permisos.js';
import { io } from '../sockets/index.js';

// Fechas y agrupacion se validan en analytics-rango (mensajes propios); aca solo
// que lleguen como texto una vez.
const texto = (campo) => z.string({ error: `${campo} debe ser texto` }).optional();
const schemaQuery = z.object({
  desde: texto('desde'),
  hasta: texto('hasta'),
  agrupar: texto('agrupar'),
});

// GET /api/organizaciones/:id/analytics?desde=&hasta=&agrupar=
// Requisito ANALYTICS (no exige VER_VIAJES). Los fletes extremos traen id_viaje,
// origen y destino SOLO si el que pide puede ver viajes.
export async function analytics(req, res) {
  const parsed = schemaQuery.safeParse(req.query ?? {});
  if (!parsed.success) return responder400(res, parsed);
  try {
    const cuerpo = await obtenerAnalytics({
      io,
      id_organizacion: req.id_organizacion,
      query: parsed.data,
      conDetalle: tienePermiso(req.acceso, PERMISOS.VER_VIAJES),
    });
    return res.status(200).json(cuerpo);
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}
