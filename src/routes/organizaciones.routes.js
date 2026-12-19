import { Router } from 'express';
import { verificarToken, requireRol } from '../middlewares/auth.middleware.js';
import {
  requiereMiembro,
  requiereDueno,
  requierePermiso,
  requiereAccesoInvitaciones,
  requireInvitacionesConfiguradas,
} from '../middlewares/organizacion.middleware.js';
import {
  crearOrganizacion,
  obtenerOrganizacion,
  editarOrganizacion,
  listarMiembros,
  cambiarPermisos,
  eliminarMiembro,
  salir,
  transferir,
  historialPermisos,
  crearInvitacion,
  listarInvitaciones,
  revocarInvitacion,
  listarChoferes,
  previaDesvincularChofer,
  desvincularChofer,
} from '../controllers/organizaciones.controller.js';
import {
  crearViaje,
  listarViajes,
  obtenerViaje,
  editarViaje,
  reasignarViaje,
  cancelarViajePyme,
  finalizarViajePyme,
  costoAcumulado,
  remito,
  estimarPrecio,
} from '../controllers/viajes-internos.controller.js';
import * as precioPagado from '../controllers/precio-pagado.controller.js';
import * as lugares from '../controllers/lugares.controller.js';
import * as series from '../controllers/series.controller.js';
import * as alertas from '../controllers/alertas.controller.js';
import { analytics } from '../controllers/analytics.controller.js';
import * as finanzas from '../controllers/finanzas.controller.js';
import * as importacion from '../controllers/importacion.controller.js';
import {
  limitarMaps,
  limitarSeries,
  limitarInvitaciones,
  limitarImportar,
  limitarExportar,
} from '../middlewares/rate-limit.middleware.js';
import { PERMISOS } from '../services/permisos.js';

const { VER_VIAJES, GESTIONAR_VIAJES, ANALYTICS, CHOFERES, FINANZAS } = PERMISOS;

const router = Router();

// PyMEs: solo cuentas CLIENTE (usuario de PyME). DENEGADO POR DEFECTO: cada
// ruta de /:id declara EXACTAMENTE UN requisito (requiereMiembro /
// requiereDueno() / requierePermiso(...) / requiereAccesoInvitaciones), que lee
// membresia y dueño de la base en cada pedido. src/middlewares/requisitos.test.js
// recorre este router y FALLA si una ruta no declara requisito o declara dos.
// La UNICA excepcion es POST / (crear PyME): un CLIENTE huerfano solo puede
// crear una PyME o canjear un codigo (POST /api/invitaciones/canjear).
router.use(verificarToken, requireRol('CLIENTE'));

router.post('/', crearOrganizacion);
router.get('/:id', requiereMiembro, obtenerOrganizacion);
router.put('/:id', requiereDueno(), editarOrganizacion);

// Miembros, permisos y propiedad. Todo lo que cambia algo es del dueño (y se
// re-chequea adentro de la tx con la PyME bloqueada).
router.get('/:id/miembros', requiereMiembro, listarMiembros);
router.put('/:id/miembros/:idUsuario/permisos', requiereDueno(), cambiarPermisos);
router.delete('/:id/miembros/:idUsuario', requiereDueno(), eliminarMiembro);
router.post('/:id/salir', requiereMiembro, salir);
router.post('/:id/transferir', requiereDueno(), transferir);
router.get('/:id/permisos/historial', requiereDueno(), historialPermisos);

// Invitaciones: MIEMBRO -> dueño; CHOFER -> CHOFERES. El tipo lo decide el
// controller / servicio (body al crear, la fila al revocar, filtro al listar).
router.post('/:id/invitaciones', requiereAccesoInvitaciones, requireInvitacionesConfiguradas, limitarInvitaciones, crearInvitacion);
router.get('/:id/invitaciones', requiereAccesoInvitaciones, requireInvitacionesConfiguradas, listarInvitaciones);
router.delete('/:id/invitaciones/:idInv', requiereAccesoInvitaciones, requireInvitacionesConfiguradas, revocarInvitacion);

// Choferes. GESTIONAR_VIAJES tambien los lista (para asignar).
router.get('/:id/choferes', requierePermiso(CHOFERES, GESTIONAR_VIAJES), listarChoferes);
router.get('/:id/choferes/:idConductor/desvinculacion', requierePermiso(CHOFERES), previaDesvincularChofer);
router.delete('/:id/choferes/:idConductor', requierePermiso(CHOFERES), desvincularChofer);

// Analytics: solo agregados (nunca la lista de viajes). No exige VER_VIAJES.
router.get('/:id/analytics', requierePermiso(ANALYTICS), analytics);

// Viajes INTERNOS de la PyME (Paso 2). Scoping por req.id_organizacion: un viaje
// de otra PyME da 404. VER_VIAJES lee; GESTIONAR_VIAJES (que incluye VER) cambia.
router.post('/:id/viajes', requierePermiso(GESTIONAR_VIAJES), limitarMaps, crearViaje);
// Precio v2: el mismo calculo que crear, sin crear nada (llama a Google: MAPS).
router.post('/:id/viajes/estimar-precio', requierePermiso(GESTIONAR_VIAJES), limitarMaps, estimarPrecio);
// Feedback del precio pagado (precio v2, Parte D). pendientes va ANTES de
// /:idViaje para que "precio-pagado" nunca se lea como un id.
router.get('/:id/viajes/precio-pagado/pendientes', requierePermiso(VER_VIAJES), precioPagado.pendientes);
router.get('/:id/viajes', requierePermiso(VER_VIAJES), listarViajes);
router.get('/:id/viajes/:idViaje', requierePermiso(VER_VIAJES), obtenerViaje);
router.put('/:id/viajes/:idViaje', requierePermiso(GESTIONAR_VIAJES), limitarMaps, editarViaje);
router.post('/:id/viajes/:idViaje/reasignar', requierePermiso(GESTIONAR_VIAJES), reasignarViaje);
router.post('/:id/viajes/:idViaje/cancelar', requierePermiso(GESTIONAR_VIAJES), cancelarViajePyme);
// Tarea 5: finalizar a mano un viaje cuyo chofer no toco "Salir" en la ultima parada.
router.post('/:id/viajes/:idViaje/finalizar', requierePermiso(GESTIONAR_VIAJES), finalizarViajePyme);
router.get('/:id/viajes/:idViaje/costo-acumulado', requierePermiso(VER_VIAJES), costoAcumulado);
router.get('/:id/viajes/:idViaje/remito', requierePermiso(VER_VIAJES), remito);
router.get('/:id/viajes/:idViaje/precio-pagado', requierePermiso(VER_VIAJES), precioPagado.obtener);
router.put('/:id/viajes/:idViaje/precio-pagado', requierePermiso(GESTIONAR_VIAJES), precioPagado.guardar);

// Finanzas (19-12-2026): la plata que mueve cada viaje, el catalogo de productos
// y el resumen (que parte del producto es flete). TODO con FINANZAS.
router.get('/:id/viajes/:idViaje/finanzas', requierePermiso(FINANZAS), finanzas.obtenerViaje);
router.put('/:id/viajes/:idViaje/finanzas', requierePermiso(FINANZAS), finanzas.guardarViaje);
router.delete('/:id/viajes/:idViaje/finanzas', requierePermiso(FINANZAS), finanzas.borrarViaje);
router.get('/:id/finanzas', requierePermiso(FINANZAS), finanzas.resumen);
router.get('/:id/productos', requierePermiso(FINANZAS), finanzas.listar);
router.post('/:id/productos', requierePermiso(FINANZAS), finanzas.crear);
router.put('/:id/productos/:idProducto', requierePermiso(FINANZAS), finanzas.editar);
router.delete('/:id/productos/:idProducto', requierePermiso(FINANZAS), finanzas.borrar);

// Exportar a Excel (VER_VIAJES; la plata de la mercaderia solo con FINANZAS) e
// importar desde Excel (GESTIONAR_VIAJES). plantilla va ANTES de /:idImp.
router.get('/:id/exportar', requierePermiso(VER_VIAJES), limitarExportar, importacion.exportar);
router.get('/:id/viajes-importados', requierePermiso(VER_VIAJES), importacion.importados);
router.get('/:id/importaciones/plantilla', requierePermiso(GESTIONAR_VIAJES), importacion.plantilla);
router.post('/:id/importaciones', requierePermiso(GESTIONAR_VIAJES), limitarImportar, importacion.subirArchivo, importacion.crear);
router.get('/:id/importaciones', requierePermiso(GESTIONAR_VIAJES), importacion.listar);
router.get('/:id/importaciones/:idImp', requierePermiso(GESTIONAR_VIAJES), importacion.obtener);
router.put('/:id/importaciones/:idImp/mapeo', requierePermiso(GESTIONAR_VIAJES), importacion.mapeo);
router.post('/:id/importaciones/:idImp/confirmar', requierePermiso(GESTIONAR_VIAJES), importacion.confirmar);
router.delete('/:id/importaciones/:idImp', requierePermiso(GESTIONAR_VIAJES), importacion.cerrar);

// Lugares guardados (Paso 4). Un lugar de otra PyME da 404. Borrar es soft delete.
router.get('/:id/lugares', requierePermiso(VER_VIAJES), lugares.listar);
router.post('/:id/lugares', requierePermiso(GESTIONAR_VIAJES), lugares.crear);
router.put('/:id/lugares/:idLugar', requierePermiso(GESTIONAR_VIAJES), lugares.editar);
router.delete('/:id/lugares/:idLugar', requierePermiso(GESTIONAR_VIAJES), lugares.borrar);

// Series de viajes (Paso 4). Crear genera TODOS los viajes de la ventana (todo o
// nada); cancelar no toca los viajes creados.
router.post('/:id/series', requierePermiso(GESTIONAR_VIAJES), limitarSeries, series.crear);
router.get('/:id/series', requierePermiso(VER_VIAJES), series.listar);
router.get('/:id/series/:idSerie', requierePermiso(VER_VIAJES), series.obtener);
router.post('/:id/series/:idSerie/cancelar', requierePermiso(GESTIONAR_VIAJES), series.cancelar);

// Historial de alertas (desvios, paradas largas, rechazados, vencidos, por
// vencer...). Los mismos que reciben los eventos de viajes: dueño o VER_VIAJES.
router.get('/:id/alertas', requierePermiso(VER_VIAJES), alertas.listar);
router.patch('/:id/alertas/vistas', requierePermiso(VER_VIAJES), alertas.marcar);

export default router;
