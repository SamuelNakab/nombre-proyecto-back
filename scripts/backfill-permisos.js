// Backfill de "Dueño y permisos" sobre las PyMEs que ya existian. Lo corre
// Samuel, UNA vez, DESPUES de que main (production) tenga el codigo nuevo.
//
//   node scripts/backfill-permisos.js --dry-run   (solo imprime que cambiaria)
//   node scripts/backfill-permisos.js             (aplica)
//
// Por PyME, en UNA transaccion con la PyME bloqueada (el mismo lock que el
// codigo nuevo), y con su fila de historial:
//   1. id_dueno null (o con la membresia inactiva) -> el RESPONSABLE activo mas
//      antiguo; si no hay, el miembro activo mas antiguo. (DUENO_PEREZOSO)
//   2. Los RESPONSABLE activos que no son el dueño -> MIEMBRO (la columna rol
//      queda coherente para el codigo viejo: dueño = RESPONSABLE, resto MIEMBRO).
//   3. Los miembros activos NO dueños con permisos_actualizados_en null (filas
//      anteriores al cambio, o del canje del codigo viejo) -> TODOS los permisos.
//      (PERMISOS)
//
// Idempotente: una segunda corrida no encuentra nada que cambiar (el paso 3
// marca permisos_actualizados_en). OJO: correrlo ANTES del deploy de main es un
// error: una membresia creada despues por el canje del codigo viejo (permisos
// vacios, fecha null) recibiria todos los permisos en una segunda corrida. El
// codigo nuevo siempre setea permisos_actualizados_en.
import 'dotenv/config';
import prisma from '../src/config/prisma.js';
import { OPCIONES_TX } from '../src/services/tx-opciones.js';
import { bloquearOrganizacion, registrarHistorialPermiso } from '../src/services/acceso-organizacion.service.js';
import { elegirDuenoHuerfano, snapshotAcceso, TODOS_LOS_PERMISOS } from '../src/services/permisos.js';

const DRY = process.argv.includes('--dry-run');

// Pura: que haria con una PyME. activos = membresias activas.
export function planPyme(org, activos) {
  const cambios = [];
  const duenoActivo = org.id_dueno != null && activos.some((m) => m.id_usuario === org.id_dueno);
  let id_dueno = org.id_dueno;
  if (!duenoActivo) {
    const elegido = elegirDuenoHuerfano(activos);
    if (!elegido) return { id_dueno: null, cambios: [{ tipo: 'SIN_MIEMBROS' }] };
    id_dueno = elegido.id_usuario;
    cambios.push({ tipo: 'DUENO', anterior: org.id_dueno, nuevo: id_dueno, permisos_antes: elegido.permisos });
  }
  for (const m of activos) {
    if (m.id_usuario !== id_dueno && m.rol === 'RESPONSABLE') cambios.push({ tipo: 'ROL_A_MIEMBRO', id_usuario: m.id_usuario });
    if (m.id_usuario === id_dueno && m.rol !== 'RESPONSABLE') cambios.push({ tipo: 'ROL_A_RESPONSABLE', id_usuario: m.id_usuario });
    if (m.id_usuario !== id_dueno && m.permisos_actualizados_en == null) {
      cambios.push({ tipo: 'TODOS_LOS_PERMISOS', id_usuario: m.id_usuario, id_miembro: m.id_miembro, permisos_antes: m.permisos });
    }
  }
  return { id_dueno, cambios };
}

async function aplicar(org) {
  return prisma.$transaction(async (tx) => {
    await bloquearOrganizacion(tx, org.id_organizacion);
    // Re-leer con la PyME bloqueada: el server pudo haber resuelto algo.
    const fresca = await tx.organizacion.findUnique({ where: { id_organizacion: org.id_organizacion }, select: { id_organizacion: true, id_dueno: true } });
    const activos = await tx.miembroOrganizacion.findMany({
      where: { id_organizacion: org.id_organizacion, activo: true },
      select: { id_miembro: true, id_usuario: true, rol: true, fecha_alta: true, permisos: true, permisos_actualizados_en: true },
    });
    const plan = planPyme(fresca, activos);
    if (DRY) return plan;
    const ahora = new Date();
    for (const c of plan.cambios) {
      if (c.tipo === 'DUENO') {
        await tx.organizacion.updateMany({ where: { id_organizacion: org.id_organizacion, id_dueno: fresca.id_dueno }, data: { id_dueno: c.nuevo } });
        await registrarHistorialPermiso(tx, {
          id_organizacion: org.id_organizacion,
          accion: 'DUENO_PEREZOSO',
          id_usuario_afectado: c.nuevo,
          antes: snapshotAcceso({ es_dueno: false, permisos: c.permisos_antes }),
          despues: snapshotAcceso({ es_dueno: true }),
        });
      } else if (c.tipo === 'ROL_A_MIEMBRO' || c.tipo === 'ROL_A_RESPONSABLE') {
        await tx.miembroOrganizacion.updateMany({
          where: { id_organizacion: org.id_organizacion, id_usuario: c.id_usuario, activo: true },
          data: { rol: c.tipo === 'ROL_A_MIEMBRO' ? 'MIEMBRO' : 'RESPONSABLE' },
        });
      } else if (c.tipo === 'TODOS_LOS_PERMISOS') {
        await tx.miembroOrganizacion.update({
          where: { id_miembro: c.id_miembro },
          data: { permisos: [...TODOS_LOS_PERMISOS], permisos_actualizados_en: ahora },
        });
        await registrarHistorialPermiso(tx, {
          id_organizacion: org.id_organizacion,
          accion: 'PERMISOS',
          id_usuario_afectado: c.id_usuario,
          antes: snapshotAcceso({ es_dueno: false, permisos: c.permisos_antes }),
          despues: snapshotAcceso({ es_dueno: false, permisos: TODOS_LOS_PERMISOS }),
        });
      }
    }
    return plan;
  }, OPCIONES_TX);
}

async function main() {
  console.log(`\nBackfill de permisos ${DRY ? '(DRY RUN: no escribe nada)' : '(APLICA)'}\n`);
  const orgs = await prisma.organizacion.findMany({ select: { id_organizacion: true, nombre: true, id_dueno: true }, orderBy: { id_organizacion: 'asc' } });
  let conCambios = 0;
  for (const org of orgs) {
    const plan = await aplicar(org);
    if (plan.cambios.length === 0) continue;
    conCambios++;
    console.log(`  PyME ${org.id_organizacion} "${org.nombre}"`);
    for (const c of plan.cambios) {
      if (c.tipo === 'DUENO') console.log(`    dueño: ${c.anterior ?? 'null'} -> ${c.nuevo}`);
      else if (c.tipo === 'SIN_MIEMBROS') console.log('    sin miembros activos: queda sin dueño (nadie puede entrar)');
      else if (c.tipo === 'TODOS_LOS_PERMISOS') console.log(`    usuario ${c.id_usuario}: permisos ${JSON.stringify(c.permisos_antes ?? [])} -> TODOS`);
      else console.log(`    usuario ${c.id_usuario}: rol -> ${c.tipo === 'ROL_A_MIEMBRO' ? 'MIEMBRO' : 'RESPONSABLE'}`);
    }
  }
  console.log(`\n  ${orgs.length} PyMEs revisadas, ${conCambios} con cambios${DRY ? ' (no se aplico nada)' : ''}.\n`);
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('backfill-permisos.js')) {
  main()
    .catch((e) => {
      console.error('💥', e.message);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
