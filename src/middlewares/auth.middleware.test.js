import { describe, it, expect, vi, beforeEach } from 'vitest';

const verifyIdToken = vi.fn();
vi.mock('../config/firebase.js', () => ({ default: { auth: () => ({ verifyIdToken }) } }));
const findUnique = vi.fn();
vi.mock('../config/prisma.js', () => ({ default: { usuario: { findUnique } } }));

const { verificarToken, verificarTokenRevocable, adminsPermitidos, esAdminPermitido, requireAdminPermitido } =
  await import('./auth.middleware.js');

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
