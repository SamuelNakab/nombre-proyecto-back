// Recorre un Router de Express 5 y devuelve las rutas que NO declaran
// exactamente un requisito (un handler con `fn.requisito`, ver
// organizacion.middleware.js). Lo usa requisitos.test.js: si alguien agrega una
// ruta a /api/organizaciones sin requisito (o con dos), el test se pone en rojo.
//
// excepciones = ['POST /'] (metodo en mayusculas + path del router).

export function rutasDelRouter(router) {
  const rutas = [];
  for (const capa of router.stack ?? []) {
    if (!capa.route) continue;
    const handlers = (capa.route.stack ?? []).map((c) => c.handle);
    for (const metodo of Object.keys(capa.route.methods).filter((m) => capa.route.methods[m])) {
      rutas.push({ clave: `${metodo.toUpperCase()} ${capa.route.path}`, handlers });
    }
  }
  return rutas;
}

export function rutasConRequisitoInvalido(router, { excepciones = [] } = {}) {
  return rutasDelRouter(router)
    .filter(({ clave }) => !excepciones.includes(clave))
    .map(({ clave, handlers }) => ({ clave, requisitos: handlers.filter((h) => h?.requisito).map((h) => h.requisito) }))
    .filter(({ requisitos }) => requisitos.length !== 1);
}

// Los middlewares a nivel router (router.use) con su marca de roles.
export function rolesDelRouter(router) {
  return (router.stack ?? []).filter((c) => !c.route && c.handle?.roles).map((c) => c.handle.roles);
}
