// Fechas como parametros de SQL crudo ($queryRaw / Prisma.sql).
//
// Las columnas DateTime del schema son TIMESTAMP(3) SIN zona (guardan UTC) y, en
// SQL crudo, Prisma manda un Date como TIMESTAMPTZ. Comparados tal cual
// (`columna >= ${fecha}`), Postgres usa el operador cruzado timestamp-timestamptz,
// que interpreta la COLUMNA con el TimeZone de la SESION: el resultado depende de
// ese setting (hoy GMT en Neon; con la sesion en hora argentina, una ventana
// devolvio 6 filas en vez de 0). El indice SI se usa igual (el operador esta en la
// familia btree datetime_ops): verificado con EXPLAIN en Postgres 18 el 15-11-2026.
//
// fechaUtc convierte el PARAMETRO (nunca la columna) a TIMESTAMP en UTC: el mismo
// instante, comparado con el mismo tipo que la columna, sin depender de la sesion.
// Uso:
//   WHERE v.fecha_programada >= ${fechaUtc(ini)}
//
// Las queries del ORM (findMany / count / updateMany ...) NO lo necesitan: el
// engine bindea el parametro con el tipo de la columna (timestamp); la misma
// prueba de TimeZone no les cambia el resultado.
import { Prisma } from '@prisma/client';

export const fechaUtc = (fecha) => Prisma.sql`(${fecha}::timestamptz AT TIME ZONE 'UTC')`;
