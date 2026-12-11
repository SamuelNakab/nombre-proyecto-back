import { z } from 'zod';
import admin from '../config/firebase.js';
import prisma from '../config/prisma.js';
import { generarCodigoUnico } from '../services/afiliacion.service.js';
import { organizacionActivaDe } from '../services/organizacion.service.js';
import { organizacionesDeChofer } from '../services/vinculo-chofer.service.js';
import { responder400 } from '../services/errores-validacion.js';
import { responderErrorNegocio } from '../services/error-negocio.js';
import { eliminarCuenta } from '../services/cuenta.service.js';
import { io } from '../sockets/index.js';
import { licenciaOpcional } from '../services/licencia.js';

// ─── Schemas de validacion ───────────────────────────────────────────────────

const schemaBase = z.object({
  nombre: z.string().min(1),
  apellido: z.string().min(1),
  dni: z.string().min(7).max(9),
  email: z.string().email(),
  contrasena: z.string().min(6),
  telefono: z.string().optional(),
});

const schemaCliente = schemaBase.extend({
  cuit: z.string().optional(),
  nombre_empresa: z.string().optional(),
  direccion_principal: z.string().optional(),
});

// licenciaOpcional vive en services/licencia.js (la usa tambien GET /api/config).
export { licenciaOpcional };

const camposLicencia = {
  nro_licencia: z.string().min(1),
  licencia_vencimiento: z.string().datetime(),
};

const schemaConductorObligatoria = schemaBase.extend(camposLicencia);
const schemaConductorOpcional = schemaBase.extend({
  nro_licencia: camposLicencia.nro_licencia.optional(),
  licencia_vencimiento: camposLicencia.licencia_vencimiento.optional(),
});

export const schemaConductor = (opcional = licenciaOpcional()) =>
  opcional ? schemaConductorOpcional : schemaConductorObligatoria;

const schemaGerente = schemaBase.extend({
  cuit_empresa: z.string().min(11).max(13),
  nombre_empresa: z.string().min(1),
});

const schemaActualizarPerfil = z.object({
  nombre: z.string().min(1).optional(),
  apellido: z.string().min(1).optional(),
  telefono: z.string().optional(),
});

// ─── Helper: crear usuario en Firebase con manejo de errores conocidos ───────

async function crearEnFirebase(email, contrasena) {
  try {
    return await admin.auth().createUser({ email, password: contrasena });
  } catch (err) {
    if (err.code === 'auth/email-already-exists') {
      return { conflicto: 'email' };
    }
    throw err;
  }
}

// ─── Helper: rollback Firebase si la DB falla ────────────────────────────────

async function rollbackFirebase(uid) {
  try {
    await admin.auth().deleteUser(uid);
  } catch {
    // rollback best-effort
  }
}

// ─── Controllers ─────────────────────────────────────────────────────────────

// ─── Registro: dos caminos ───────────────────────────────────────────────────
//
// 1. CON TOKEN (Authorization: Bearer <ID token de Firebase>; login con Google,
//    Apple o email/contrasena creado por el front): la cuenta de Firebase YA
//    existe. El email sale del TOKEN (lo del body se ignora) y no se manda
//    contrasena. No se crea ni se borra nada en Firebase.
// 2. SIN TOKEN (el de siempre): email + contrasena en el body; el backend crea la
//    cuenta de Firebase y la borra si la base falla.
// "Mismo email = misma cuenta": lo garantiza Firebase (una cuenta por email):
// Google, Apple y la contrasena del mismo email comparten el uid.

const OMITIR_CREDENCIALES = { email: true, contrasena: true };

// P2002 con el campo que choco (meta.target es un array de columnas o el nombre
// del indice, segun la version del engine).
export function mensajeDuplicado(err) {
  const target = JSON.stringify(err?.meta?.target ?? '');
  if (target.includes('firebase_uid')) return { error: 'Esta cuenta ya esta registrada', codigo: 'YA_REGISTRADO' };
  if (target.includes('email')) return { error: 'El email ya esta registrado' };
  return { error: 'El DNI ya esta registrado' };
}

// Registro SIN token con un email que Firebase ya tiene (11-12-2026). Si la base
// no tiene a nadie con ese email, la cuenta quedo SOLO en Firebase (entro con
// Google y no completo el registro, o un registro del front que fallo a la
// mitad): se le dice que inicie sesion con ese metodo y complete el registro
// (el login da 404 USUARIO_NO_REGISTRADO -> registro con token). NUNCA se le pone
// una contrasena a esa cuenta desde aca: seria quedarse con la cuenta de otro.
export const CODIGO_COMPLETAR_REGISTRO = 'COMPLETAR_REGISTRO';
export async function conflictoEmailSinToken(email) {
  const enBase = await prisma.usuario.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
    select: { id_usuario: true },
  });
  if (enBase) return { error: 'El email ya esta registrado', codigo: 'YA_REGISTRADO' };
  return {
    error: 'Ya tenés una cuenta con este email (por ejemplo, con Google). Iniciá sesión con ese método para completar tu registro.',
    codigo: CODIGO_COMPLETAR_REGISTRO,
  };
}

async function registrar(req, res, { schema, rol, relacion }) {
  const token = req.tokenFirebase ?? null;
  const parsed = (token ? schema.omit(OMITIR_CREDENCIALES) : schema).safeParse(req.body);
  if (!parsed.success) {
    return responder400(res, parsed);
  }
  const { nombre, apellido, dni, telefono } = parsed.data;

  let uid;
  let email;
  if (token) {
    if (!token.email) {
      return res.status(400).json({ error: 'Tu cuenta no tiene email: iniciá sesión con otro método' });
    }
    const ya = await prisma.usuario.findUnique({ where: { firebase_uid: token.uid }, select: { id_usuario: true } });
    if (ya) {
      return res.status(409).json({ error: 'Esta cuenta ya esta registrada', codigo: 'YA_REGISTRADO' });
    }
    uid = token.uid;
    email = token.email.toLowerCase();
  } else {
    const firebaseUser = await crearEnFirebase(parsed.data.email, parsed.data.contrasena);
    if (firebaseUser.conflicto === 'email') {
      return res.status(409).json(await conflictoEmailSinToken(parsed.data.email));
    }
    uid = firebaseUser.uid;
    email = parsed.data.email;
  }

  try {
    const usuario = await prisma.usuario.create({
      data: { firebase_uid: uid, nombre, apellido, dni, email, telefono, rol, ...relacion(parsed.data) },
    });
    // Ademas de { mensaje, id_usuario }, lo mismo que POST /api/auth/login
    // (aditivo, 11-12-2026): el front entra directo sin otra llamada.
    return res.status(201).json({
      mensaje: 'Registrado correctamente',
      id_usuario: usuario.id_usuario,
      nombre: usuario.nombre ?? nombre,
      apellido: usuario.apellido ?? apellido,
      email: usuario.email ?? email,
      rol: usuario.rol ?? rol,
    });
  } catch (err) {
    // La cuenta de Firebase del camino CON token es del usuario (la creo el
    // front): no se borra.
    if (!token) await rollbackFirebase(uid);
    if (err.code === 'P2002') {
      return res.status(409).json(mensajeDuplicado(err));
    }
    throw err;
  }
}

export function registrarCliente(req, res) {
  return registrar(req, res, {
    schema: schemaCliente,
    rol: 'CLIENTE',
    relacion: ({ cuit, nombre_empresa, direccion_principal }) => ({
      cliente: { create: { cuit, nombre_empresa, direccion_principal } },
    }),
  });
}

export function registrarConductor(req, res) {
  return registrar(req, res, {
    schema: schemaConductor(),
    rol: 'CONDUCTOR',
    relacion: ({ nro_licencia, licencia_vencimiento }) => ({
      conductor: {
        create: {
          nro_licencia: nro_licencia ?? null,
          licencia_vencimiento: licencia_vencimiento ? new Date(licencia_vencimiento) : null,
        },
      },
    }),
  });
}

export async function registrarGerente(req, res) {
  const parsed = schemaGerente.safeParse(req.body);
  if (!parsed.success) {
    return responder400(res, parsed);
  }

  const { nombre, apellido, dni, email, contrasena, telefono, cuit_empresa, nombre_empresa } = parsed.data;

  const firebaseUser = await crearEnFirebase(email, contrasena);
  if (firebaseUser.conflicto === 'email') {
    return res.status(409).json({ error: 'El email ya esta registrado' });
  }

  // La empresa necesita un codigo_afiliacion unico (columna NOT NULL) para que
  // los conductores puedan afiliarse. Se genera igual que en POST /api/empresas.
  const codigo_afiliacion = await generarCodigoUnico();

  try {
    const usuario = await prisma.usuario.create({
      data: {
        firebase_uid: firebaseUser.uid,
        nombre,
        apellido,
        dni,
        email,
        telefono,
        rol: 'GERENTE',
        empresas_gerente: {
          create: { cuit: cuit_empresa, nombre: nombre_empresa, codigo_afiliacion },
        },
      },
    });
    return res.status(201).json({ mensaje: 'Registrado correctamente', id_usuario: usuario.id_usuario });
  } catch (err) {
    await rollbackFirebase(firebaseUser.uid);
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'El DNI ya esta registrado' });
    }
    throw err;
  }
}

export function login(req, res) {
  const { id_usuario, nombre, apellido, email, rol } = req.usuario;
  return res.status(200).json({ id_usuario, nombre, apellido, email, rol });
}

// Suma la identidad nueva al perfil, sin sacar nada de lo que ya devolvia:
// - CLIENTE: `organizacion` = su PyME activa { id_organizacion, nombre, estado,
//   rol, es_dueno, mis_permisos }, o null si es huerfano. rol es DERIVADO
//   (dueño -> RESPONSABLE, resto -> MIEMBRO); mis_permisos son los efectivos.
// - CONDUCTOR: `organizaciones` = [{ id_organizacion, nombre }] de sus vinculos
//   activos ([] si no tiene).
// GERENTE y ADMIN quedan como estaban.
export async function getMe(req, res) {
  const perfil = { ...req.usuario };
  if (req.usuario.rol === 'CLIENTE') {
    perfil.organizacion = await organizacionActivaDe(req.usuario.id_usuario);
  } else if (req.usuario.rol === 'CONDUCTOR') {
    const conductor = await prisma.conductor.findUnique({
      where: { id_usuario: req.usuario.id_usuario },
      select: { id_conductor: true },
    });
    const orgs = conductor ? await organizacionesDeChofer(conductor.id_conductor) : [];
    perfil.organizaciones = orgs.map(({ id_organizacion, nombre }) => ({ id_organizacion, nombre }));
  }
  return res.status(200).json(perfil);
}

export async function actualizarPerfil(req, res) {
  const parsed = schemaActualizarPerfil.safeParse(req.body);
  if (!parsed.success) {
    return responder400(res, parsed);
  }

  const campos = Object.fromEntries(
    Object.entries(parsed.data).filter(([, v]) => v !== undefined)
  );

  const usuario = await prisma.usuario.update({
    where: { id_usuario: req.usuario.id_usuario },
    data: campos,
  });
  return res.status(200).json(usuario);
}

// DELETE /api/auth/cuenta. Reglas y orden en cuenta.service.js.
export async function eliminarMiCuenta(req, res) {
  try {
    const r = await eliminarCuenta({ io, usuario: req.usuario });
    return res.status(200).json({ mensaje: 'Cuenta eliminada', ...r });
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}
