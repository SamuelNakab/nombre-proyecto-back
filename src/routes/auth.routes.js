import { Router } from 'express';
import {
  verificarToken,
  verificarTokenRevocable,
  tokenFirebaseOpcional,
  requireAutenticacionReciente,
} from '../middlewares/auth.middleware.js';
import { requireMarketplace } from '../middlewares/flags.middleware.js';
import {
  registrarCliente,
  registrarConductor,
  registrarGerente,
  login,
  getMe,
  actualizarPerfil,
  eliminarMiCuenta,
} from '../controllers/auth.controller.js';
import { limitarRegistro } from '../middlewares/rate-limit.middleware.js';
import { registrarPushToken, eliminarPushToken } from '../controllers/alertas.controller.js';

const router = Router();

// Con Authorization: Bearer <ID token> = registro con token (Google / Apple /
// cualquier proveedor de Firebase); sin header, el de email + contrasena.
router.post('/registro-cliente', limitarRegistro, tokenFirebaseOpcional, registrarCliente);
router.post('/registro-conductor', limitarRegistro, tokenFirebaseOpcional, registrarConductor);
// El gerente es del marketplace: con el flag en false el registro queda cerrado.
router.post('/registro-gerente', requireMarketplace, limitarRegistro, registrarGerente);
router.post('/login', verificarToken, login);
router.get('/me', verificarToken, getMe);
router.put('/perfil', verificarToken, actualizarPerfil);
// Irreversible: token no revocado (checkRevoked) y sesion iniciada hace poco.
router.delete('/cuenta', verificarTokenRevocable, requireAutenticacionReciente, eliminarMiCuenta);
// Tokens de push de Expo (varios celulares por usuario). Cualquier rol.
router.post('/push-token', verificarToken, registrarPushToken);
router.delete('/push-token', verificarToken, eliminarPushToken);

export default router;
