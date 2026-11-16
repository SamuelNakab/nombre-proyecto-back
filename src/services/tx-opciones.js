// Las transacciones de identidad / viajes pueden esperar un lock de fila (dos
// operaciones sobre la misma PyME, usuario o viaje a la vez). Los defaults de
// Prisma (maxWait 2s, timeout 5s) son justos contra Neon desde Argentina.
// Modulo aparte para que acceso-organizacion.service y organizacion.service lo
// compartan sin importarse en circulo (organizacion.service lo re-exporta).
export const OPCIONES_TX = { maxWait: 10000, timeout: 20000 };
