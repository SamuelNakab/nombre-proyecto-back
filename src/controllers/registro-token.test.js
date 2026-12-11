// Registro con token de Firebase (login con Google / Apple, Tarea 4) y el de
// email + contrasena de siempre, con prisma y Firebase mockeados.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  usuario: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
}));
const authMock = vi.hoisted(() => ({ createUser: vi.fn(), deleteUser: vi.fn() }));

vi.mock('../config/prisma.js', () => ({ default: prismaMock }));
vi.mock('../config/firebase.js', () => ({ default: { auth: () => authMock } }));
vi.mock('../config/redis.js', () => ({ default: { get: vi.fn(), del: vi.fn(), on: vi.fn() } }));
vi.mock('../sockets/index.js', () => ({ io: null }));

const { registrarCliente, registrarConductor, mensajeDuplicado, CODIGO_COMPLETAR_REGISTRO } = await import('./auth.controller.js');

function respuesta() {
  const res = { statusCode: null, body: undefined };
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (b) => ((res.body = b), res);
  return res;
}

const PERSONA = { nombre: 'Ana', apellido: 'Gomez', dni: '30111222', telefono: '1155550000' };
const TOKEN = { uid: 'google-uid-1', email: 'Ana@Gmail.com', firebase: { sign_in_provider: 'google.com' } };

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.usuario.findUnique.mockResolvedValue(null);
  prismaMock.usuario.create.mockResolvedValue({ id_usuario: 41 });
  prismaMock.usuario.findFirst.mockResolvedValue(null);
  authMock.createUser.mockResolvedValue({ uid: 'nuevo-uid' });
});

describe('registro CON token', () => {
  it('usa el uid y el email del TOKEN, no pide contrasena y no crea nada en Firebase', async () => {
    const res = respuesta();
    await registrarCliente(
      { tokenFirebase: TOKEN, body: { ...PERSONA, email: 'otro@x.com', contrasena: 'x' } },
      res
    );
    expect(res.statusCode).toBe(201);
    expect(authMock.createUser).not.toHaveBeenCalled();
    const { data } = prismaMock.usuario.create.mock.calls[0][0];
    expect(data).toMatchObject({ firebase_uid: 'google-uid-1', email: 'ana@gmail.com', rol: 'CLIENTE', dni: '30111222' });
    expect(data.contrasena).toBeUndefined();
  });

  it('conductor con token (sin email ni contrasena en el body)', async () => {
    const res = respuesta();
    await registrarConductor(
      {
        tokenFirebase: TOKEN,
        body: { ...PERSONA, nro_licencia: 'A1', licencia_vencimiento: '2030-01-01T00:00:00.000Z' },
      },
      res
    );
    expect(res.statusCode).toBe(201);
    expect(prismaMock.usuario.create.mock.calls[0][0].data).toMatchObject({ rol: 'CONDUCTOR', firebase_uid: 'google-uid-1' });
  });

  it('cuenta ya registrada -> 409 YA_REGISTRADO, sin crear', async () => {
    prismaMock.usuario.findUnique.mockResolvedValue({ id_usuario: 3 });
    const res = respuesta();
    await registrarCliente({ tokenFirebase: TOKEN, body: PERSONA }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body.codigo).toBe('YA_REGISTRADO');
    expect(prismaMock.usuario.create).not.toHaveBeenCalled();
  });

  it('token sin email (Apple sin compartir, telefono) -> 400', async () => {
    const res = respuesta();
    await registrarCliente({ tokenFirebase: { uid: 'x' }, body: PERSONA }, res);
    expect(res.statusCode).toBe(400);
  });

  it('DNI repetido -> 409 y la cuenta de Firebase NO se borra (es del usuario)', async () => {
    prismaMock.usuario.create.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002', meta: { target: ['dni'] } }));
    const res = respuesta();
    await registrarCliente({ tokenFirebase: TOKEN, body: PERSONA }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('El DNI ya esta registrado');
    expect(authMock.deleteUser).not.toHaveBeenCalled();
  });

  it('el body se valida igual (DNI corto -> 400)', async () => {
    const res = respuesta();
    await registrarCliente({ tokenFirebase: TOKEN, body: { ...PERSONA, dni: '12' } }, res);
    expect(res.statusCode).toBe(400);
  });
});

describe('registro SIN token (email + contrasena, sin cambios)', () => {
  it('crea en Firebase con el email del body', async () => {
    const res = respuesta();
    await registrarCliente({ body: { ...PERSONA, email: 'b@x.com', contrasena: 'secreta1' } }, res);
    expect(res.statusCode).toBe(201);
    expect(authMock.createUser).toHaveBeenCalledWith({ email: 'b@x.com', password: 'secreta1' });
    expect(prismaMock.usuario.create.mock.calls[0][0].data.firebase_uid).toBe('nuevo-uid');
  });

  it('sin contrasena -> 400', async () => {
    const res = respuesta();
    await registrarCliente({ body: { ...PERSONA, email: 'b@x.com' } }, res);
    expect(res.statusCode).toBe(400);
    expect(authMock.createUser).not.toHaveBeenCalled();
  });

  it('si la base falla se borra la cuenta de Firebase recien creada', async () => {
    prismaMock.usuario.create.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002', meta: { target: ['dni'] } }));
    const res = respuesta();
    await registrarCliente({ body: { ...PERSONA, email: 'b@x.com', contrasena: 'secreta1' } }, res);
    expect(res.statusCode).toBe(409);
    expect(authMock.deleteUser).toHaveBeenCalledWith('nuevo-uid');
  });

  it('email ya en Firebase (y en la base) -> 409', async () => {
    authMock.createUser.mockRejectedValue(Object.assign(new Error('x'), { code: 'auth/email-already-exists' }));
    prismaMock.usuario.findFirst.mockResolvedValue({ id_usuario: 3 });
    const res = respuesta();
    await registrarCliente({ body: { ...PERSONA, email: 'b@x.com', contrasena: 'secreta1' } }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('El email ya esta registrado');
  });
});

describe('mensajeDuplicado', () => {
  it('dice que campo choco', () => {
    expect(mensajeDuplicado({ meta: { target: ['email'] } }).error).toBe('El email ya esta registrado');
    expect(mensajeDuplicado({ meta: { target: 'usuarios_firebase_uid_key' } }).codigo).toBe('YA_REGISTRADO');
    expect(mensajeDuplicado({ meta: { target: ['dni'] } }).error).toBe('El DNI ya esta registrado');
    expect(mensajeDuplicado({}).error).toBe('El DNI ya esta registrado');
  });
});

describe('respuesta del registro y email que ya esta en Firebase (11-12-2026)', () => {
  it('201 con token trae lo mismo que el login (id_usuario, nombre, apellido, email, rol)', async () => {
    prismaMock.usuario.create.mockResolvedValue({ id_usuario: 41, nombre: 'Ana', apellido: 'Gomez', email: 'ana@gmail.com', rol: 'CLIENTE' });
    const res = respuesta();
    await registrarCliente({ tokenFirebase: TOKEN, body: PERSONA }, res);
    expect(res.statusCode).toBe(201);
    expect(res.body).toEqual({ mensaje: 'Registrado correctamente', id_usuario: 41, nombre: 'Ana', apellido: 'Gomez', email: 'ana@gmail.com', rol: 'CLIENTE' });
  });

  it('sin token, email en Firebase y NO en la base -> 409 COMPLETAR_REGISTRO (no toca la cuenta)', async () => {
    authMock.createUser.mockRejectedValue(Object.assign(new Error('x'), { code: 'auth/email-already-exists' }));
    const res = respuesta();
    await registrarCliente({ body: { ...PERSONA, email: 'Ana@Gmail.com', contrasena: 'secreta1' } }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body.codigo).toBe(CODIGO_COMPLETAR_REGISTRO);
    expect(prismaMock.usuario.findFirst.mock.calls[0][0].where).toEqual({ email: { equals: 'Ana@Gmail.com', mode: 'insensitive' } });
    expect(authMock.deleteUser).not.toHaveBeenCalled();
    expect(prismaMock.usuario.create).not.toHaveBeenCalled();
  });

  it('sin token, email en Firebase Y en la base -> 409 "El email ya esta registrado" (YA_REGISTRADO)', async () => {
    authMock.createUser.mockRejectedValue(Object.assign(new Error('x'), { code: 'auth/email-already-exists' }));
    prismaMock.usuario.findFirst.mockResolvedValue({ id_usuario: 7 });
    const res = respuesta();
    await registrarCliente({ body: { ...PERSONA, email: 'ana@gmail.com', contrasena: 'secreta1' } }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'El email ya esta registrado', codigo: 'YA_REGISTRADO' });
  });
});
