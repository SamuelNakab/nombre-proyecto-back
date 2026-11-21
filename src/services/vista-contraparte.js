// Que ve una parte de un viaje LEGACY de la otra (cliente <-> conductor; el
// gerente, de los dos). Antes GET /api/viajes/:id y GET /api/viajes/mis-viajes
// incluian `usuario: true` y la fila Conductor completa: el cliente recibia el
// email, el DNI, el firebase_uid y la licencia del conductor (y el conductor los
// del cliente). Ahora es una LISTA BLANCA: lo necesario para coordinar el viaje.
//
// Prisma devuelve SOLO lo que pide el select: un campo nuevo en Usuario /
// Conductor / Cliente no se filtra solo. vista-contraparte.test.js verifica que
// los selects no pidan ningun campo sensible.

export const USUARIO_CONTRAPARTE = {
  id_usuario: true,
  nombre: true,
  apellido: true,
  telefono: true,
};

// puedeVerViaje (acceso-viaje.service) necesita cliente.id_usuario y
// conductor.id_usuario: estan en los dos selects.
export const CLIENTE_CONTRAPARTE = {
  select: {
    id_cliente: true,
    id_usuario: true,
    nombre_empresa: true,
    usuario: { select: USUARIO_CONTRAPARTE },
  },
};

export const CONDUCTOR_CONTRAPARTE = {
  select: {
    id_conductor: true,
    id_usuario: true,
    calificacion_promedio: true,
    usuario: { select: USUARIO_CONTRAPARTE },
  },
};

// Campos que NUNCA van a la otra parte (lo usa el test).
export const CAMPOS_SENSIBLES = [
  'email',
  'dni',
  'firebase_uid',
  'nro_licencia',
  'licencia_vencimiento',
  'cuit',
  'direccion_principal',
  'fecha_registro',
  'rol',
];
