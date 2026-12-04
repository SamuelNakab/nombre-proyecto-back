import admin from '../config/firebase.js';
import prisma from '../config/prisma.js';

// checkRevoked (solo admin): verifyIdToken(token, true) consulta a Firebase si el
// token fue revocado o la cuenta deshabilitada. Sin eso, deshabilitar a alguien en
// Firebase no lo corta hasta que vence su token (hasta 1 h). Cuesta una llamada a
// Firebase por pedido: se usa solo en /api/admin. Mismo 401 que un token vencido.
function crearVerificarToken({ checkRevoked = false } = {}) {
  return async function verificar(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Token no proporcionado' });
    }

    const token = authHeader.slice(7);
    let decoded;
    try {
      decoded = checkRevoked
        ? await admin.auth().verifyIdToken(token, true)
        : await admin.auth().verifyIdToken(token);
    } catch (err) {
      // Con checkRevoked, verifyIdToken consulta a Firebase: si Firebase no
      // responde (sin codigo auth/*) NO es un token invalido -> manejador global
      // (5xx + Sentry), no un 401 que lo disfrace.
      if (checkRevoked && !String(err?.code ?? '').startsWith('auth/')) throw err;
      return res.status(401).json({ error: 'Token invalido o expirado' });
    }
    return cargarUsuario(decoded, req, res, next);
  };
}

export const verificarToken = crearVerificarToken();
export const verificarTokenRevocable = crearVerificarToken({ checkRevoked: true });

// Registro con token (login con Google / Apple / cualquier proveedor de
// Firebase): el front crea la cuenta en Firebase y manda el ID token. Si NO hay
// Authorization sigue el registro de siempre (email + contrasena en el body). Si
// hay, el token tiene que ser valido (401 si no) y queda en req.tokenFirebase; el
// usuario TODAVIA no existe en la base, por eso no pasa por cargarUsuario.
export async function tokenFirebaseOpcional(req, res, next) {
  const authHeader = req.headers.authorization;
  if (authHeader == null || authHeader === '') return next();
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token invalido o expirado' });
  }
  try {
    req.tokenFirebase = await admin.auth().verifyIdToken(authHeader.slice(7));
  } catch {
    return res.status(401).json({ error: 'Token invalido o expirado' });
  }
  next();
}

// Re-autenticacion reciente para acciones irreversibles (borrar la cuenta):
// auth_time del token (cuando el usuario puso la contrasena o eligio la cuenta de
// Google / Apple, NO cuando se refresco el token) dentro de REAUTENTICAR_SEGUNDOS
// (default 300). Si no, 401 { codigo: 'REAUTENTICAR' }: el front le pide que
// vuelva a iniciar sesion y reintenta. Va despues de verificarToken*.
export const CODIGO_REAUTENTICAR = 'REAUTENTICAR';

export function reautenticarSegundos(env = process.env) {
  const n = Number(env.REAUTENTICAR_SEGUNDOS);
  return Number.isFinite(n) && n > 0 ? n : 300;
}

export function autenticacionReciente(decoded, ahoraMs = Date.now(), maxSeg = reautenticarSegundos()) {
  const t = Number(decoded?.auth_time);
  if (!Number.isFinite(t)) return false;
  return ahoraMs / 1000 - t <= maxSeg;
}

export function requireAutenticacionReciente(req, res, next) {
  if (!autenticacionReciente(req.tokenFirebase)) {
    return res.status(401).json({
      error: 'Por seguridad, volvé a iniciar sesión para confirmar que sos vos.',
      codigo: CODIGO_REAUTENTICAR,
    });
  }
  next();
}

export const CODIGO_USUARIO_NO_REGISTRADO = 'USUARIO_NO_REGISTRADO';

async function cargarUsuario(decoded, req, res, next) {
  // Fuera del try del token: un error de la base va al manejador global (503 /
  // 500 y Sentry). Antes salia como "Token invalido o expirado", una caida de la
  // DB disfrazada de 401.
  const usuario = await prisma.usuario.findUnique({
    where: { firebase_uid: decoded.uid },
  });
  if (!usuario) {
    // codigo + email: tras un login con Google / Apple el front sabe que tiene
    // que mandar al usuario a completar el registro (con el token).
    return res.status(404).json({
      error: 'Usuario no registrado',
      codigo: CODIGO_USUARIO_NO_REGISTRADO,
      email: decoded.email ?? null,
    });
  }
  req.usuario = usuario;
  req.tokenFirebase = decoded;
  next();
}

// ADMIN_PERMITIDOS: lista separada por comas de emails o id_usuario. Con la lista,
// solo esos ADMIN entran a /api/admin (el resto: el mismo 403 que requireRol); sin
// la variable o vacia, cualquier ADMIN (local y tests). En production va la lista
// de admins reales: asi admin-test (la cuenta de las suites, cuya password estuvo
// en el historial de git) no entra al panel de production aunque su fila ADMIN
// siga en esa base. Se lee en cada pedido.
export function adminsPermitidos(valor = process.env.ADMIN_PERMITIDOS) {
  return String(valor ?? '')
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
}

export function esAdminPermitido(usuario, lista = adminsPermitidos()) {
  if (lista.length === 0) return true;
  return lista.includes(String(usuario.id_usuario)) || lista.includes(String(usuario.email ?? '').toLowerCase());
}

export function requireAdminPermitido(req, res, next) {
  if (!esAdminPermitido(req.usuario)) {
    return res.status(403).json({ error: 'Acceso denegado' });
  }
  next();
}

export function requireRol(...roles) {
  const fn = (req, res, next) => {
    if (!roles.includes(req.usuario.rol)) {
      return res.status(403).json({ error: 'Acceso denegado' });
    }
    next();
  };
  // Marca para src/middlewares/requisitos.test.js (p. ej. el router de admin
  // tiene que estar entero detras de requireRol('ADMIN')).
  fn.roles = roles;
  return fn;
}
