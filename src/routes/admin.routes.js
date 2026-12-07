import { Router } from 'express';
import { verificarTokenRevocable, requireRol, requireAdminPermitido } from '../middlewares/auth.middleware.js';
import {
  listarUsuarios,
  obtenerUsuario,
  listarViajes,
  obtenerViaje,
  obtenerEstadisticas,
  cancelarViaje,
  reasignarDueno,
  regenerarRemito,
} from '../controllers/admin.controller.js';
import { datasetPrecios } from '../controllers/admin-precios.controller.js';
import { listarOrganizaciones, obtenerSuscripcion, cambiarSuscripcion } from '../controllers/admin-suscripcion.controller.js';

const router = Router();

// Todos los endpoints admin requieren token valido Y NO REVOCADO (checkRevoked:
// deshabilitar a alguien en Firebase lo corta en el acto) + rol ADMIN + estar en
// ADMIN_PERMITIDOS si la variable existe (ver auth.middleware.js).
router.use(verificarTokenRevocable, requireRol('ADMIN'), requireAdminPermitido);

router.get('/usuarios', listarUsuarios);
router.get('/usuarios/:id', obtenerUsuario);
router.get('/viajes', listarViajes);
router.get('/viajes/:id', obtenerViaje);
router.get('/estadisticas', obtenerEstadisticas);
router.post('/viajes/:id/cancelar', cancelarViaje);
// Si R2 fallo al cerrar el viaje (y los reintentos): vuelve a subir el remito.
router.post('/viajes/:id/remito', regenerarRemito);
// Precio v2: dataset para recalibrar (viajes v2 finalizados), JSON o CSV.
router.get('/precios/dataset', datasetPrecios);
// Dueño y permisos: el admin pone de dueño a un miembro ACTIVO (misma atomicidad
// que transferir). Requisito: el requireRol('ADMIN') del router entero.
router.put('/organizaciones/:id/dueno', reasignarDueno);
// Suscripcion del piloto: buscar PyMEs, ver y cambiar su prueba / estado.
router.get('/organizaciones', listarOrganizaciones);
router.get('/organizaciones/:id/suscripcion', obtenerSuscripcion);
router.put('/organizaciones/:id/suscripcion', cambiarSuscripcion);

export default router;
