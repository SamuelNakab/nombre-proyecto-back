// LICENCIA (pedido del front 20-10-2026). La base ya acepta NULL (Paso A), pero
// el registro la sigue EXIGIENDO mientras LICENCIA_OPCIONAL no sea 'true' o '1'
// (Paso B, solo variable). Con la variable prendida cada campo es opcional, y si
// llega se valida igual que siempre. Se lee en CADA request.
//
// OJO: no prender LICENCIA_OPCIONAL en ningun environment mientras production
// tenga el Prisma viejo (nro_licencia NOT NULL): la DB es compartida y ese
// Prisma TIRA al leer un conductor sin licencia (p. ej. GET /api/admin/usuarios).
export function licenciaOpcional(env = process.env) {
  return env.LICENCIA_OPCIONAL === 'true' || env.LICENCIA_OPCIONAL === '1';
}
