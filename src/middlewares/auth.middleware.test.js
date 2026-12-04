import { describe, it, expect, vi, beforeEach } from 'vitest';

const verifyIdToken = vi.fn();
vi.mock('../config/firebase.js', () => ({ default: { auth: () => ({ verifyIdToken }) } }));
const findUnique = vi.fn();
vi.mock('../config/prisma.js', () => ({ default: { usuario: { findUnique } } }));

const {
  verificarToken,
  verificarTokenRevocable,
  adminsPermitidos,
  esAdminPermitido,
  requireAdminPermitido,
  tokenFirebaseOpcional,
  autenticacionReciente,
  requireAutenticacionReciente,
  reautenticarSegundos,
} = await import('./auth.middleware.js');

function resMock() {
  const res = { statusCode: null, body: null };
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (b) => ((res.body = b), res);
  return res;
}
const req = (token = 'abc') => ({ headers: { authorization: `Bearer ${token}` } });

beforeEach(() => {
  verifyIdToken.mockReset();
  findUnique.mockReset();
});

describe('verificarTokenRevocable (admin)', () => {
  it('pide checkRevoked a Firebase; verificarToken no', async () => {
    verifyIdToken.mockResolvedValue({ uid: 'u1' });
    findUnique.mockResolvedValue({ id_usuario: 1, rol: 'ADMIN' });
    const next = vi.fn();
    await verificarTokenRevocable(req(), resMock(), next);
    expect(verifyIdToken).toHaveBeenLastCalledWith('abc', true);
    await verificarToken(req(), resMock(), next);
    expect(verifyIdToken).toHaveBeenLastCalledWith('abc');
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('token revocado o cuenta deshabilitada -> 401 con el mensaje de siempre', async () => {
    for (const code of ['auth/id-token-revoked', 'auth/user-disabled']) {
      verifyIdToken.mockRejectedValueOnce(Object.assign(new Error('x'), { code }));
      const res = resMock();
      const next = vi.fn();
      await verificarTokenRevocable(req(), res, next);
      expect(res.statusCode).toBe(401);
      expect(res.body).toEqual({ error: 'Token invalido o expirado' });
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('Firebase caido (sin codigo auth/*) no se disfraza de 401: tira al manejador global', async () => {
    verifyIdToken.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(verificarTokenRevocable(req(), resMock(), vi.fn())).rejects.toThrow('ECONNRESET');
  });

  it('sin header -> 401 Token no proporcionado', async () => {
    const res = resMock();
    await verificarTokenRevocable({ headers: {} }, res, vi.fn());
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'Token no proporcionado' });
  });
});

describe('ADMIN_PERMITIDOS', () => {
  const adminA = { id_usuario: 6, email: 'admin-test@fleter.com' };
  const adminB = { id_usuario: 42, email: 'Samuel@Fleter.app' };

  it('sin variable o vacia: cualquier ADMIN', () => {
    expect(adminsPermitidos(undefined)).toEqual([]);
    expect(adminsPermitidos(' , ')).toEqual([]);
    expect(esAdminPermitido(adminA, [])).toBe(true);
  });

  it('por email (sin distinguir mayusculas) o por id_usuario', () => {
    const lista = adminsPermitidos(' samuel@fleter.app , 99 ');
    expect(esAdminPermitido(adminB, lista)).toBe(true);
    expect(esAdminPermitido(adminA, lista)).toBe(false);
    expect(esAdminPermitido({ id_usuario: 99, email: 'otro@x.com' }, lista)).toBe(true);
  });

  it('el middleware: 403 Acceso denegado (el mismo de requireRol) si no esta', () => {
    const anterior = process.env.ADMIN_PERMITIDOS;
    process.env.ADMIN_PERMITIDOS = 'samuel@fleter.app';
    try {
      const res = resMock();
      const next = vi.fn();
      requireAdminPermitido({ usuario: adminA }, res, next);
      expect(res.statusCode).toBe(403);
      expect(res.body).toEqual({ error: 'Acceso denegado' });
      requireAdminPermitido({ usuario: adminB }, resMock(), next);
      expect(next).toHaveBeenCalledTimes(1);
    } finally {
      if (anterior === undefined) delete process.env.ADMIN_PERMITIDOS;
      else process.env.ADMIN_PERMITIDOS = anterior;
    }
  });
});

describe('usuario no registrado (login con Google / Apple sin registro)', () => {
  it('404 con codigo USUARIO_NO_REGISTRADO y el email del token', async () => {
    verifyIdToken.mockResolvedValue({ uid: 'g1', email: 'ana@gmail.com' });
    findUnique.mockResolvedValue(null);
    const res = resMock();
    const next = vi.fn();
    await verificarToken(req(), res, next);
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'Usuario no registrado', codigo: 'USUARIO_NO_REGISTRADO', email: 'ana@gmail.com' });
    expect(next).not.toHaveBeenCalled();
  });

  it('con usuario deja el token decodificado en req.tokenFirebase', async () => {
    verifyIdToken.mockResolvedValue({ uid: 'u1', auth_time: 123 });
    findUnique.mockResolvedValue({ id_usuario: 1 });
    const r = req();
    await verificarToken(r, resMock(), vi.fn());
    expect(r.tokenFirebase).toEqual({ uid: 'u1', auth_time: 123 });
  });
});

describe('tokenFirebaseOpcional (registro con token)', () => {
  it('sin Authorization sigue sin tocar Firebase (registro con email y contrasena)', async () => {
    const r = { headers: {} };
    const next = vi.fn();
    await tokenFirebaseOpcional(r, resMock(), next);
    expect(next).toHaveBeenCalledOnce();
    expect(verifyIdToken).not.toHaveBeenCalled();
    expect(r.tokenFirebase).toBeUndefined();
  });

  it('token valido -> req.tokenFirebase, sin buscar al usuario', async () => {
    verifyIdToken.mockResolvedValue({ uid: 'g1', email: 'a@b.com' });
    const r = req();
    const next = vi.fn();
    await tokenFirebaseOpcional(r, resMock(), next);
    expect(next).toHaveBeenCalledOnce();
    expect(r.tokenFirebase.uid).toBe('g1');
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('token invalido o header sin Bearer -> 401 (no cae al registro con contrasena)', async () => {
    verifyIdToken.mockRejectedValue(Object.assign(new Error('x'), { code: 'auth/argument-error' }));
    for (const r of [req(), { headers: { authorization: 'Basic xx' } }]) {
      const res = resMock();
      const next = vi.fn();
      await tokenFirebaseOpcional(r, res, next);
      expect(res.statusCode).toBe(401);
      expect(next).not.toHaveBeenCalled();
    }
  });
});

describe('autenticacion reciente (borrar cuenta)', () => {
  const ahora = 1_800_000_000_000;
  it('auth_time dentro de REAUTENTICAR_SEGUNDOS', () => {
    expect(autenticacionReciente({ auth_time: ahora / 1000 - 299 }, ahora, 300)).toBe(true);
    expect(autenticacionReciente({ auth_time: ahora / 1000 - 300 }, ahora, 300)).toBe(true);
    expect(autenticacionReciente({ auth_time: ahora / 1000 - 301 }, ahora, 300)).toBe(false);
    expect(autenticacionReciente({}, ahora, 300)).toBe(false);
    expect(autenticacionReciente(undefined, ahora, 300)).toBe(false);
  });

  it('REAUTENTICAR_SEGUNDOS: default 300, basura -> 300', () => {
    expect(reautenticarSegundos({})).toBe(300);
    expect(reautenticarSegundos({ REAUTENTICAR_SEGUNDOS: 'x' })).toBe(300);
    expect(reautenticarSegundos({ REAUTENTICAR_SEGUNDOS: '0' })).toBe(300);
    expect(reautenticarSegundos({ REAUTENTICAR_SEGUNDOS: '60' })).toBe(60);
  });

  it('sesion vieja -> 401 { codigo: REAUTENTICAR }', () => {
    const res = resMock();
    const next = vi.fn();
    requireAutenticacionReciente({ tokenFirebase: { auth_time: 1 } }, res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body.codigo).toBe('REAUTENTICAR');
    expect(next).not.toHaveBeenCalled();
    const ok = vi.fn();
    requireAutenticacionReciente({ tokenFirebase: { auth_time: Date.now() / 1000 } }, resMock(), ok);
    expect(ok).toHaveBeenCalledOnce();
  });
});
