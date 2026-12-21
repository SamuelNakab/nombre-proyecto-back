# Fleter — Contrato de API

Documento de referencia para el equipo mobile y web.
Base URL desarrollo: `http://localhost:3000`
Base URL producción: `https://nombre-proyecto-back-production.up.railway.app`

---

## Autenticación

La mayoría de endpoints requieren un JWT de Firebase en el header:
Authorization: Bearer <firebase-id-token>

El token se obtiene del cliente Firebase después de que el usuario inicia sesión.
Este backend **nunca autentica contraseñas directamente** — solo verifica el token.

**En React Native:**
```js
import auth from '@react-native-firebase/auth';
const token = await auth().currentUser.getIdToken();
```

**En Next.js:**
```js
import { getAuth } from 'firebase/auth';
const token = await getAuth().currentUser.getIdToken();
```

El token dura 1 hora. Firebase lo renueva automáticamente.

**Para testing (Thunder Client / Postman):**
POST https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=TU_FIREBASE_WEB_API_KEY
Body:
{
"email": "usuario@test.com",
"password": "password",
"returnSecureToken": true
}
El campo `idToken` de la respuesta es el Bearer token.

---

## GET /health

Verificación de estado del servidor. No requiere autenticación, **no toca la base**
(UptimeRobot lo consulta cada 5 minutos y Neon tiene que poder dormirse) y queda
**fuera del rate limit**.

**Respuesta exitosa — 200:**
```json
{
  "status": "ok",
  "timestamp": "2026-05-09T12:00:00.000Z",
  "capacidades": ["viaje-interno"],
  "version": "a4a9593",
  "uptime_segundos": 5231
}
```
- `capacidades`: lo que sabe hacer este deploy. `viaje-interno` = el ciclo del viaje de PyME (Paso 2).
  El job `e2e-staging` de CI lo usa para esperar a que staging tenga el deploy nuevo.
- `version`: commit corto del deploy (`RAILWAY_GIT_COMMIT_SHA`, lo inyecta Railway). `null` en local.
- `uptime_segundos`: segundos desde que arrancó el proceso (un valor chico = hubo un reinicio).

---

## GET /api/config

Desde el 27-11-2026 (pedido de mobile #8, capacidad `contrato-mobile` en `/health`). Los parámetros de
negocio que la app necesita para validar y mostrar **antes** de llamar a la API. Salen de las **mismas**
funciones con las que decide el backend, así que no se pueden desincronizar. Cambiar una variable en
Railway se ve sin redeploy.

**Autenticación:** No requerida. Va con el rate limit general. `Cache-Control: public, max-age=60`.

**Respuesta — 200:**
```json
{
  "anticipacion_minima_minutos": 60,
  "ventana_inicio": { "antes_minutos": 60, "despues_minutos": 90 },
  "radio_confirmacion_metros": 200,
  "max_paradas_por_viaje": 10,
  "licencia_opcional": false
}
```

| Campo | Qué es | Variable |
|---|---|---|
| `anticipacion_minima_minutos` | Un viaje (o cada viaje de una serie) se crea con `fecha_programada` > ahora + esto | `ANTICIPACION_MINIMA_MINUTOS` (60) |
| `ventana_inicio.antes_minutos` / `.despues_minutos` | El chofer puede iniciar desde `fecha_programada` − antes hasta + después; pasado eso, el viaje vence. Cada viaje ya trae `ventana_inicio_desde` / `_hasta` calculados | `VENTANA_INICIO_ANTES_MINUTOS` (60), `VENTANA_INICIO_DESPUES_MINUTOS` (90) |
| `radio_confirmacion_metros` | Distancia máxima a la parada para iniciar (origen) y confirmar la llegada | `RADIO_CONFIRMACION_METROS` (50) |
| `max_paradas_por_viaje` | Tope de paradas al crear, editar, en series y al estimar | `MAX_PARADAS_POR_VIAJE` (10) |
| `licencia_opcional` | Si el registro de chofer puede ir sin licencia | `LICENCIA_OPCIONAL` (`false`) |

No va en `/health`, que es para el monitoreo.

---

## Errores, límites y CORS

### Formato de los errores
Todo error es JSON `{ "error": "mensaje" }` (algunos suman campos, p. ej. `salteadas` en
las series). Nunca un HTML, y un input inválido **nunca** da 500.

| Status | Cuándo | Mensaje |
|---|---|---|
| 400 | Validación del body / query (Zod) | En español y con el campo. Los mensajes propios de cada endpoint no cambiaron (`motivo es requerido`, `Codigo invalido`, ...); los genéricos ahora son `El campo nombre es obligatorio`, `El campo anio debe ser un número`, `El campo dni debe tener al menos 7 caracteres`, `El campo email debe ser un email válido`, `El campo tipo debe ser uno de: A, B`, `El campo paradas[1].lat debe ser un número`... (antes salían en inglés: `Invalid input: expected string, received undefined`). Sale el **primer** problema. |
| 400 | `:id` no numérico o fuera de rango (`/api/viajes/abc`, `/mis-vehiculos/undefined`, `99999999999`) | `id de viaje invalido`, `id de vehiculo invalido`, `id de PyME invalido`... (antes algunos daban 500) |
| 400 | JSON mal formado | `El cuerpo de la solicitud no es un JSON válido` |
| 400 | Un dato que llegó a la base sin validar | `Algún dato de la solicitud es inválido` |
| 404 | Ruta inexistente | `No encontrado` (antes un HTML de Express) |
| 409 | Conflicto en la base (p. ej. dos altas simultáneas con la misma patente) | `Ya existe un registro con ese valor (patente)` |
| 413 | Body de más de 100 KB | `El cuerpo de la solicitud es demasiado grande` |
| 429 | Rate limit (ver abajo) | `Demasiadas solicitudes. Probá de nuevo en 40 segundos.` + header `Retry-After` |
| 500 | Error nuestro | `Error interno del servidor` (va a Sentry) |
| 503 | Base o Google caídos | `El servicio no esta disponible en este momento...` / `No se pudo calcular la ruta...` |

### Rate limit — 429
Contadores en Redis. Cada 429 trae `Retry-After` (segundos) y los headers estándar
`RateLimit` / `RateLimit-Policy` (expuestos por CORS, el front web los puede leer). Si
Redis no responde, **se deja pasar** (nunca tumba la API).

| Límite | Clave | Default | Endpoints | Mensaje |
|---|---|---|---|---|
| General | IP | 600 / min | todo `/api` (no `/health`) | `Demasiadas solicitudes. Probá de nuevo en N segundos.` |
| Registro | IP | 20 / hora | `POST /api/auth/registro-cliente`, `-conductor`, `-gerente` (comparten el cupo; va **antes** de validar el body) | `Demasiadas cuentas creadas desde esta conexión. Probá de nuevo en N minutos.` |
| Rutas (Google) | usuario | 60 / 10 min | crear y editar viaje de PyME, `POST /api/viajes/estimar-costo`, `POST /api/viajes` (legacy) | `Demasiadas solicitudes que calculan rutas. ...` |
| Series | usuario | 10 / hora | `POST /api/organizaciones/:id/series` | `Demasiadas series creadas. ...` |
| Invitaciones | usuario | 30 / hora | `POST /api/organizaciones/:id/invitaciones` | `Demasiadas invitaciones creadas. ...` |
| Canje | usuario **y** IP | 5 / 15 min | `POST /api/invitaciones/canjear` (sin cambios: `Demasiados intentos. Proba de nuevo en unos minutos`; ahora **también** trae `Retry-After`) | |

Los límites por usuario van después de la autenticación y de la membresía: un no-miembro
sigue recibiendo su 403. Los valores se ajustan por variable (`RATE_LIMIT_<X>_MAX` /
`_VENTANA_SEGUNDOS`).

### Socket.io — handshake
El handshake tiene su propio límite: **300 por minuto por IP** (umbral pensado para el
CGNAT de las telefónicas) y **30 por minuto por usuario**. Si se pasa, el cliente recibe
`connect_error` con:
```js
socket.on('connect_error', (err) => {
  // err.message === 'RATE_LIMIT'
  // err.data === { retryAfter: 42, error: 'Demasiadas conexiones. Probá de nuevo en 42 segundos.' }
});
```
**OJO mobile:** un rechazo del middleware de socket.io **NO reconecta solo**. Ante
`connect_error` hay que reintentar a mano:
- `RATE_LIMIT` → esperar `err.data.retryAfter` segundos (+ un poco de azar) y `socket.connect()`.
- `Token invalido` / `Token no proporcionado` → refrescar el ID token
  (`getIdToken(true)`), ponerlo en `socket.auth` y reintentar con backoff.
- `Error interno` → backoff exponencial (1 s, 2 s, 4 s... hasta ~30 s).
- `Usuario no registrado` → no reintentar.

### CORS
- Orígenes permitidos por la variable `CORS_ORIGINS` (lista separada por coma; `*` = una
  etiqueta del host, para previews: `https://*.vercel.app`). Mientras no esté cargada se
  acepta cualquier origen (como antes).
- Un request **sin** header `Origin` (app mobile, curl, server-to-server) pasa siempre.
- Un origen no permitido no recibe headers CORS (el navegador bloquea la respuesta). En
  socket.io el handshake con un `Origin` no permitido se rechaza.
- Preflight cacheable 10 minutos (`Access-Control-Max-Age: 600`).
- Antes de cerrar CORS en production se prueba en staging que la app mobile se conecte
  por socket (si el cliente de React Native mandara un `Origin`, se rechazaría).

---

## /auth — Autenticación y usuarios

### POST /api/auth/registro-cliente

Crea una cuenta de cliente. Dos caminos (ver [Registro con token](#registro-con-token-login-con-google--apple)):
- **Sin** `Authorization`: el de siempre. El backend crea la cuenta en Firebase con `email` y
  `contrasena` y después la persiste en la DB.
- **Con** `Authorization: Bearer <ID token de Firebase>` (login con Google, Apple o cualquier proveedor
  de Firebase): la cuenta de Firebase ya existe. `email` y `contrasena` **no se mandan** (si llegan se
  ignoran): el email sale del token.

**Autenticación:** No requerida (opcional: el token del registro con token)

**Body:**
```json
{
  "nombre": "string (requerido)",
  "apellido": "string (requerido)",
  "dni": "string 7-9 dígitos (requerido)",
  "email": "string email válido (requerido)",
  "contrasena": "string mínimo 6 caracteres (requerido)",
  "telefono": "string (opcional)",
  "cuit": "string (opcional)",
  "nombre_empresa": "string (opcional)",
  "direccion_principal": "string (opcional)"
}
```

> **`cuit`, `nombre_empresa` y `direccion_principal` son campos legacy.** Se aceptan y se guardan, pero
> nada nuevo los usa: la PyME del usuario es una [organización](#identidad--pymes-miembros-invitaciones-y-choferes)
> que se crea aparte (`POST /api/organizaciones`) o a la que se entra con un código. El front no
> necesita pedirlos más. Una cuenta `CLIENTE` es un **usuario de PyME**; el rol no cambia después del
> registro (quien es PyME y chofer a la vez usa dos cuentas).

**Respuesta exitosa — 201:**
```json
{
  "mensaje": "Registrado correctamente",
  "id_usuario": 1,
  "nombre": "Ana",
  "apellido": "Gomez",
  "email": "ana@gmail.com",
  "rol": "CLIENTE"
}
```
Desde el 11-12-2026 trae también lo mismo que `POST /api/auth/login` (`nombre`, `apellido`, `email`,
`rol`): el front entra directo, sin otra llamada. Vale para `registro-cliente` y `registro-conductor`.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "mensaje de validación" }` | Campo faltante o inválido |
| 400 | `{ "error": "Tu cuenta no tiene email: iniciá sesión con otro método" }` | Registro con token: el token no trae email |
| 401 | `{ "error": "Token invalido o expirado" }` | Registro con token: token inválido o vencido |
| 409 | `{ "error": "El email ya esta registrado", "codigo": "YA_REGISTRADO" }` | Sin token: ese email ya tiene usuario en la DB |
| 409 | `{ "error": "Ya tenés una cuenta con este email (por ejemplo, con Google). Iniciá sesión con ese método para completar tu registro.", "codigo": "COMPLETAR_REGISTRO" }` | Sin token: el email existe en Firebase pero NO en la DB (entró con Google y no completó el registro, o un registro que falló a la mitad). El front lo manda a iniciar sesión con ese método y completar el registro con token. La cuenta no se toca |
| 409 | `{ "error": "El DNI ya esta registrado" }` | DNI duplicado en DB |
| 409 | `{ "error": "Esta cuenta ya esta registrada", "codigo": "YA_REGISTRADO" }` | Registro con token: esa cuenta de Firebase ya tiene usuario |
| 500 | `{ "error": "Internal Server Error" }` | Error inesperado |

---

### POST /api/auth/registro-conductor

Crea una cuenta de conductor. Los mismos dos caminos que `registro-cliente`: sin `Authorization`
(email + contraseña) o con el token de Firebase (sin `email` ni `contrasena` en el body).

**Autenticación:** No requerida (opcional: el token del registro con token)

**Body:**
```json
{
  "nombre": "string (requerido)",
  "apellido": "string (requerido)",
  "dni": "string 7-9 dígitos (requerido)",
  "email": "string email válido (requerido)",
  "contrasena": "string mínimo 6 caracteres (requerido)",
  "telefono": "string (opcional)",
  "nro_licencia": "string (requerido salvo LICENCIA_OPCIONAL)",
  "licencia_vencimiento": "string ISO 8601 (requerido salvo LICENCIA_OPCIONAL) — ej: '2027-12-31T00:00:00.000Z'"
}
```

**Licencia (pedido del front 20-10-2026).** Mientras la variable `LICENCIA_OPCIONAL` no sea `true`
(default `false`, hoy en staging y production) las dos son obligatorias, igual que siempre. Con
`LICENCIA_OPCIONAL=true` las dos son opcionales; si llega una, se valida igual (`nro_licencia` no vacío,
`licencia_vencimiento` ISO 8601). En las lecturas (`/api/auth/me`, admin) `nro_licencia` y
`licencia_vencimiento` **pueden ser `null`** (chofer sin licencia cargada). `PUT /api/auth/perfil` no
acepta la licencia.

**Respuesta exitosa — 201:**
```json
{
  "mensaje": "Registrado correctamente",
  "id_usuario": 5
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "mensaje de validación" }` | Campo faltante o inválido |
| 400 / 401 / 409 | ver `registro-cliente` | Registro con token (sin email, token inválido, `YA_REGISTRADO`) |
| 409 | `{ "error": "El email ya esta registrado" }` | Email duplicado (en Firebase o en la DB) |
| 409 | `{ "error": "El DNI ya esta registrado" }` | DNI duplicado en DB |

---

### Registro con token (login con Google / Apple)

Desde el 26-11-2026 (capacidad `borrar-cuenta` en `/health`). Flujo del front y del mobile:

1. El usuario entra con el SDK de Firebase (Google, Apple, email / contraseña, el que sea).
2. `POST /api/auth/login` con el ID token. Si ya está registrado → 200 y sigue como siempre.
3. Si no → **404** `{ "error": "Usuario no registrado", "codigo": "USUARIO_NO_REGISTRADO", "email": "..." }`.
   El front lo manda a completar el registro (nombre, apellido, DNI, teléfono, y la licencia si es chofer;
   el email viene precargado y no se edita).
4. `POST /api/auth/registro-cliente` o `/registro-conductor` con el **mismo** token en `Authorization` y
   el body sin `email` ni `contrasena` → 201. Después, login normal.

- **Mismo email = misma cuenta.** Lo garantiza Firebase con "una cuenta por dirección de email" (el
  default): Google, Apple y la contraseña del mismo email son el mismo usuario de Firebase (mismo uid), así
  que entran al mismo usuario de Fleter. Apple con "ocultar mi email" da un email `@privaterelay.appleid.com`:
  es otra cuenta.
- El backend **no** borra la cuenta de Firebase si el registro con token falla (es del usuario: puede
  corregir el DNI y reintentar con el mismo token).
- El backend no exige `email_verified` (Google y Apple lo traen verificado; el registro con contraseña
  nunca verificó el email).

---

### DELETE /api/auth/cuenta

Borra la cuenta del usuario autenticado. **Inmediato e irreversible.** Lo exigen las tiendas (Apple y
Google Play) para apps con registro.

**Autenticación:** Requerida, con el token **no revocado** (se consulta a Firebase) y la sesión iniciada
hace **5 minutos o menos** (`auth_time` del token; `REAUTENTICAR_SEGUNDOS`, default 300). Si no, el front
le pide que vuelva a iniciar sesión (contraseña, Google o Apple) y reintenta.

**Body:** Ninguno

**Qué hace:**
- **Chofer:** se desvincula de todas sus PyMEs (como `DELETE /api/choferes/mis-organizaciones/:id`: sus
  viajes no iniciados se cancelan con causa `DESVINCULACION` y sus series pasan a `BORRADA`).
- **Miembro de una PyME (no dueño):** se va de la PyME.
- **Dueño único de su PyME:** la PyME queda **SUSPENDIDA y sin dueño** (los datos quedan): se revocan
  sus códigos pendientes, se desvinculan sus choferes (con lo que se cancelan sus viajes no iniciados) y
  se cancelan las series activas.
- La cuenta de Firebase se **borra** y se cortan sus sockets. En la base el usuario queda **anonimizado**:
  en los viajes, historiales y miembros aparece como `nombre: "Usuario"`, `apellido: "eliminado"`, sin
  email, DNI, teléfono, licencia ni datos de empresa. Los viajes siguen en el historial de la PyME.

**Respuesta exitosa — 200:**
```json
{
  "mensaje": "Cuenta eliminada",
  "viajes_cancelados": [120, 121],
  "series_borradas": [4],
  "pymes_suspendidas": [7]
}
```

**Errores posibles (en este orden):**
| Status | Body | Causa |
|--------|------|-------|
| 401 | `{ "error": "Token no proporcionado" }` / `{ "error": "Token invalido o expirado" }` | Sin token, vencido o revocado |
| 404 | `{ "error": "Usuario no registrado", "codigo": "USUARIO_NO_REGISTRADO", ... }` | La cuenta no está registrada (o ya se borró) |
| 401 | `{ "error": "Por seguridad, volvé a iniciar sesión para confirmar que sos vos.", "codigo": "REAUTENTICAR" }` | La sesión se inició hace más de 5 minutos |
| 403 | `{ "error": "Esta cuenta no se puede borrar desde la app: escribinos a soporte." }` | ADMIN o GERENTE |
| 409 | `{ "error": "Tenés un viaje en curso: terminalo antes de borrar tu cuenta.", "codigo": "VIAJE_EN_CURSO", "en_curso": 120 }` | Chofer con un viaje en curso |
| 409 | `{ "error": "Sos el dueño de tu PyME y tiene otros miembros: transferí la propiedad antes de borrar tu cuenta.", "codigo": "DUENO_CON_MIEMBROS" }` | Dueño con otros miembros activos |
| 409 | `{ "error": "Tu PyME tiene un viaje en curso: esperá a que termine o cancelalo antes de borrar tu cuenta.", "codigo": "VIAJE_EN_CURSO", "en_curso": 120 }` | Dueño único con un viaje en curso en la PyME |
| 409 | `{ "error": "Algo cambió mientras se borraba tu cuenta: probá de nuevo." }` | Carrera (un código canjeado o dos DELETE a la vez) |

---

### POST /api/auth/registro-gerente

> **Dormido (Paso 2).** Con `MARKETPLACE_HABILITADO` en `false` (default) responde
> `404 { "error": "No encontrado" }`, con o sin token. El viaje nuevo es el de PyME: ver
> [Viaje interno](#viaje-interno--la-pyme-asigna-el-chofer-confirma-paso-2).

Crea una cuenta de gerente y la empresa asociada en una sola operación.

**Autenticación:** No requerida

**Body:**
```json
{
  "nombre": "string (requerido)",
  "apellido": "string (requerido)",
  "dni": "string 7-9 dígitos (requerido)",
  "email": "string email válido (requerido)",
  "contrasena": "string mínimo 6 caracteres (requerido)",
  "telefono": "string (opcional)",
  "cuit_empresa": "string 11-13 caracteres (requerido)",
  "nombre_empresa": "string (requerido)"
}
```

**Respuesta exitosa — 201:**
```json
{
  "mensaje": "Registrado correctamente",
  "id_usuario": 12
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "mensaje de validación" }` | Campo faltante o inválido |
| 409 | `{ "error": "El email ya esta registrado" }` | Email duplicado en Firebase |
| 409 | `{ "error": "El DNI ya esta registrado" }` | DNI duplicado en DB |

---

### POST /api/auth/login

Verifica que el usuario autenticado por Firebase existe en la DB.
**No autentica credenciales** — eso lo hace Firebase en el cliente.

**Autenticación:** Requerida

**Body:** Ninguno

**Respuesta exitosa — 200:**
```json
{
  "id_usuario": 1,
  "nombre": "Juan",
  "apellido": "Pérez",
  "email": "juan@example.com",
  "rol": "CLIENTE"
}
```

`rol` puede ser: `CLIENTE`, `CONDUCTOR`, `GERENTE`, `ADMIN`

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 401 | `{ "error": "Token no proporcionado" }` | Header Authorization ausente |
| 401 | `{ "error": "Token invalido o expirado" }` | JWT inválido o vencido |
| 404 | `{ "error": "Usuario no registrado", "codigo": "USUARIO_NO_REGISTRADO", "email": "ana@gmail.com" }` | Token válido pero sin registro en DB (p. ej. primer login con Google / Apple): completar el registro con token. `email` = el del token (o `null`). Lo devuelve **cualquier** ruta autenticada |

---

### GET /api/auth/me

Retorna el perfil completo del usuario autenticado.

**Autenticación:** Requerida

**Respuesta exitosa — 200:**
```json
{
  "id_usuario": 1,
  "firebase_uid": "abc123xyz",
  "nombre": "Juan",
  "apellido": "Pérez",
  "dni": "12345678",
  "email": "juan@example.com",
  "telefono": "+5491112345678",
  "rol": "CLIENTE",
  "fecha_registro": "2026-04-28T00:00:00.000Z",
  "organizacion": {
    "id_organizacion": 1,
    "nombre": "Distribuidora Norte",
    "estado": "TRIAL",
    "rol": "RESPONSABLE",
    "es_dueno": true,
    "mis_permisos": ["VER_VIAJES", "GESTIONAR_VIAJES", "ANALYTICS", "CHOFERES"]
  }
}
```

**Campos de identidad (Paso 1)** — se suman a los de siempre, que no cambian:

| Rol de la cuenta | Campo extra | Valor |
|---|---|---|
| `CLIENTE` | `organizacion` | Su PyME activa `{ id_organizacion, nombre, estado, rol, es_dueno, mis_permisos }` (`mis_permisos`: los [permisos](#dueño-y-permisos) efectivos; `rol` derivado: el dueño es `RESPONSABLE` y el resto `MIEMBRO`), o **`null`** si todavía no pertenece a ninguna (huérfano: solo puede [crear una PyME](#post-apiorganizaciones) o [canjear un código](#post-apiinvitacionescanjear)). |
| `CONDUCTOR` | `organizaciones` | Lista de sus PyMEs activas `[{ id_organizacion, nombre }]`; `[]` si no tiene vínculos. |
| `GERENTE`, `ADMIN` | — | Sin cambios. |

Ejemplo de un `CONDUCTOR`:
```json
{
  "id_usuario": 12,
  "firebase_uid": "nriYJKZNZofnGaZmfVnh8raMbMt1",
  "nombre": "Carlos",
  "apellido": "Gómez",
  "dni": "30123456",
  "email": "carlos@example.com",
  "telefono": "+5491189350006",
  "rol": "CONDUCTOR",
  "fecha_registro": "2026-10-03T22:19:30.000Z",
  "organizaciones": [
    { "id_organizacion": 1, "nombre": "Distribuidora Norte" }
  ]
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 401 | `{ "error": "Token no proporcionado" }` | Header Authorization ausente |
| 401 | `{ "error": "Token invalido o expirado" }` | JWT inválido o vencido |
| 404 | `{ "error": "Usuario no registrado" }` | Token válido pero sin registro en DB |

---

### PUT /api/auth/perfil

Actualiza el perfil del usuario autenticado. Solo se actualizan los campos presentes en el body.

**Autenticación:** Requerida

**Body (todos opcionales, al menos uno requerido):**
```json
{
  "nombre": "string",
  "apellido": "string",
  "telefono": "string"
}
```

**Respuesta exitosa — 200:**
```json
{
  "id_usuario": 1,
  "firebase_uid": "abc123xyz",
  "nombre": "Juan Actualizado",
  "apellido": "Pérez",
  "dni": "12345678",
  "email": "juan@example.com",
  "telefono": "+5491199999999",
  "rol": "CLIENTE",
  "fecha_registro": "2026-04-28T00:00:00.000Z"
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "mensaje de validación" }` | Valor de campo inválido |
| 401 | `{ "error": "Token no proporcionado" }` | Header Authorization ausente |
| 401 | `{ "error": "Token invalido o expirado" }` | JWT inválido o vencido |

---

## /viajes — Gestión de viajes

### Cómo se determina la zona

La `zona` de un viaje (`CABA` | `PROVINCIA` | `MIXTO`) **la calcula siempre el servidor** a partir
de las coordenadas de las paradas. `POST /api/viajes` y `POST /api/viajes/estimar-costo` siguen
aceptando un campo `zona` en el body por compatibilidad con el front actual, pero **su valor se
descarta**: mandar `zona: "CABA"` en un viaje con una parada en La Plata guarda `MIXTO` igual.

Cada parada se clasifica con `booleanPointInPolygon` (turf.js) contra el **polígono oficial de
CABA** (`src/data/limite-caba.geojson`, 1024 vértices, fuente IGN). Después:

| Paradas | Zona |
|---------|------|
| Todas dentro de CABA | `CABA` |
| Todas fuera de CABA | `PROVINCIA` |
| Algunas dentro y otras fuera | `MIXTO` |

### Cómo se factura cada zona

Se facturan dos magnitudes: **`tiempo_capital`** (horas × `tarifa_hora`) y
**`distancia_provincia`** (km × `tarifa_km`). `null` significa que no se cobra por ese concepto.

| Zona | `tiempo_capital` | `distancia_provincia` |
|------|------------------|------------------------|
| `CABA` | tiempo total | `null` |
| `PROVINCIA` | `null` | distancia total |
| `MIXTO` | `tiempo_total × fraccion_caba` | `distancia_total × (1 − fraccion_caba)` |

donde:

```
fraccion_caba = paradas_en_caba / total_paradas
```

**Aproximación conocida:** en `MIXTO` el reparto se hace por **cantidad de paradas**, no por el
recorrido real. Un viaje con 1 parada en CABA y 1 en Provincia factura mitad y mitad aunque el
tramo recorrido dentro de CABA haya sido mucho más corto o más largo. Prorratear por tramo GPS
real queda **pendiente** como mejora futura.

> Antes de este cambio, un viaje `MIXTO` cobraba el **tiempo total Y la distancia total**
> (doble cobro). El reparto proporcional corrige eso. `CABA` y `PROVINCIA` puros no cambiaron.

Estas magnitudes aparecen en `POST /api/viajes/estimar-costo`, en
`GET /api/viajes/:id/costo-acumulado`, en el evento `viaje:finalizado` y se persisten en el viaje
al cerrarlo.

---

<a id="viajes-vencidos"></a>
### Viajes vencidos — el campo `vencido`

Un viaje que llega a su `fecha_programada` sin que nadie lo tome
(`BUSCANDO_CONDUCTOR`) o sin que nadie lo inicie (`CONDUCTOR_ASIGNADO`) queda **colgado**.
El backend **no lo cancela ni le cambia el estado** — quién decide cancelar es el cliente.
Lo único que hace es dejar de ocultarlo, por dos canales:

| Canal | Qué es | Garantía |
|-------|--------|----------|
| **`vencido`** (campo calculado) | `true` en cada viaje que devuelve la API | **Fuente de verdad.** Se calcula en el read, se ve apenas el front carga sus viajes, sobrevive a cualquier caída del backend |
| **`viaje:vencido`** (evento socket) | El aviso en tiempo real | **Best-effort.** Si el destinatario no está conectado en ese instante, se pierde |

> **Viajes de PyME (Paso 2): ahí SÍ hay cambio de estado.** Un viaje `ASIGNADO` o `CONFIRMADO` cuya
> ventana de inicio cerró (`fecha_programada + VENTANA_INICIO_DESPUES_MINUTOS`) pasa a `VENCIDO`, que es
> final. El campo `vencido` es el mismo para los dos ciclos: `true` si el estado es `VENCIDO`, o si es
> `ASIGNADO`/`CONFIRMADO` con la ventana ya cerrada (el instante entre que cierra y el backend lo pasa a
> `VENCIDO`). Para los viajes del marketplace no cambió nada de lo que sigue.

> **El front no debe depender solo del evento.** Si el usuario tenía la app cerrada cuando
> el viaje venció, el evento no le llega nunca; el flag sí. Ver
> [Evento: viaje:vencido](#evento-viajevencido).

**Criterio:** `vencido = fecha_programada < ahora && estado ∈ { BUSCANDO_CONDUCTOR, CONDUCTOR_ASIGNADO }`.

- Se calcula **en el momento de la lectura**; **no** es una columna de la base (mismo criterio
  que `duracion_real`).
- Es `false` en cualquier otro estado, aunque la fecha haya pasado: un viaje que ya arrancó,
  que terminó o que se canceló no está colgado.
- `RESERVADO_POR_EMPRESA` queda **deliberadamente afuera**: mientras está reservado el viaje lo
  tiene una empresa, y de eso se ocupa el
  [timeout de la reserva](#reserva-y-asignación-rol-gerente), que lo devuelve al mercado. Recién
  ahí puede contar como vencido.

**Dónde aparece:** en **todos** los endpoints que devuelven uno o más viajes —
[`POST /api/viajes`](#post-apiviajes),
[`GET /api/viajes/disponibles`](#get-apiviajesdisponibles),
[`GET /api/viajes/:id`](#get-apiviajesid),
[`GET /api/viajes/mis-viajes`](#get-apiviajesmis-viajes),
[`GET /api/viajes/mis-viajes-conductor`](#get-apiviajesmis-viajes-conductor),
`GET /api/viajes/asignados`,
[`GET /api/empresas/:id/viajes`](#get-apiempresasidviajes),
[`GET /api/empresas/:id/viajes-disponibles`](#get-apiempresasidviajes-disponibles),
[`GET /api/admin/viajes`](#get-apiadminviajes),
[`GET /api/admin/viajes/:id`](#get-apiadminviajesid) y los historiales de viajes anidados en
[`GET /api/admin/usuarios/:id`](#get-apiadminusuariosid).

En los dos endpoints de **disponibles** es **siempre `false`**, y eso es a propósito: ambos
filtran por `fecha_programada > ahora`, así que un viaje vencido no entra en esas listas. **Que
un viaje vencido desaparezca de la oferta a conductores es el comportamiento buscado**, no un
bug: "dejar de ser invisible" aplica al cliente, al gerente y al conductor ya asignado, no al
mercado abierto. El campo se devuelve igual para que el contrato sea uniforme.

---

### Duraciones por etapa y el "tiempo de peón"

Cada cambio de estado de un viaje queda registrado en un **historial de estados**
(una fila por transición, con quién la disparó). De ahí salen cuatro duraciones,
todas **calculadas en el read** —no hay columnas— y todas en **minutos enteros**,
como el resto de las duraciones de la API.

| Campo | Qué mide | `null` cuando |
|-------|----------|---------------|
| `duracion_aproximacion_origen` | De `fecha_inicio` (el conductor arranca hacia el origen) a `fecha_llegada_origen` (llegó). | El viaje no arrancó, o no se registró la llegada. |
| `duracion_carga` | De `CARGANDO` a `EN_RUTA`. Mitad del **tiempo de peón**. | Alguna de las dos transiciones no ocurrió. |
| `duracion_real` | De `EN_RUTA` (la **salida del origen**) a la última `fecha_entrega`. | El viaje no está `FINALIZADO`, o no tiene fila `EN_RUTA`. |
| `duracion_descarga` | De `DESCARGANDO` a `FINALIZADO`. La otra mitad del tiempo de peón. | Alguna de las dos transiciones no ocurrió. |

> **CAMBIO DE CONTRATO — `duracion_real` cambió de significado.**
> Antes se medía desde `fecha_inicio`, que es cuando el conductor arranca **hacia**
> el origen, antes de cargar. `duracion_estimada` sólo suma los tramos de manejo
> entre paradas, así que los dos números medían cosas distintas y no se podían
> comparar. Ahora `duracion_real` se mide desde la **salida del origen**
> (`CARGANDO → EN_RUTA`), y el tramo de aproximación se expone aparte en
> `duracion_aproximacion_origen`.

**Viajes anteriores a este cambio:** no tienen historial, así que `duracion_real`,
`duracion_carga` y `duracion_descarga` devuelven `null` — **no** el número viejo,
que ya no significa lo mismo. No hay backfill. Un viaje que estaba a mitad de
camino cuando se desplegó esto sí consigue las etapas cuyas **dos** transiciones
ocurrieron después (por ejemplo, uno que estaba en `EN_RUTA` obtiene
`duracion_descarga`, pero no `duracion_real`).

> **Viajes de PyME (ciclo por parada, Paso 3):** `duracion_real` = de la **llegada a la parada 1**
> (iniciar) a la **salida de la última** = `real.total_horas` en minutos, el mismo intervalo que la
> duración estimada; `duracion_carga` = peón de la parada 1; `duracion_descarga` = peón de la última.
> Ver [Manejo y peón](#duración-estimada-manejo-y-peón-paso-3). `duracion_estimada` es ahora el
> **total** estimado (manejo + peón) en los dos ciclos.

**Dónde aparecen (seis canales):** `GET /api/viajes/:id`,
`GET /api/viajes/mis-viajes`, `GET /api/viajes/mis-viajes-conductor`,
`GET /api/admin/viajes/:id`, `GET /api/empresas/:id/viajes` y el evento
`viaje:finalizado`.

---

### Puntualidad y llegada al origen

`puntualidad_inicio` clasifica el retraso de la **llegada al origen** respecto de
`fecha_programada`:

| Valor | Condición |
|-------|-----------|
| `A_TIEMPO` | retraso ≤ `PUNTUALIDAD_TARDE_MINUTOS` (default `30`). Incluye llegar **antes** de hora (retraso negativo). |
| `TARDE` | `PUNTUALIDAD_TARDE_MINUTOS` < retraso ≤ `PUNTUALIDAD_MUY_TARDE_MINUTOS` (default `120`) |
| `MUY_TARDE` | retraso > `PUNTUALIDAD_MUY_TARDE_MINUTOS` (default `120`) |
| `null` | El viaje todavía no llegó al origen, o es anterior a este cambio. |

> **CAMBIO DE CONTRATO — `puntualidad_inicio` cambió de significado y dejó de persistirse.**
> Antes se calculaba al apretar **Iniciar viaje**, que pone `EN_CAMINO_A_ORIGEN`:
> empezar a manejar hacia el origen, no llegar. Con eso, casi todos los viajes
> salían `A_TIEMPO` aunque el conductor llegara tarde. Ahora se mide en la
> **llegada** y se calcula en el read.
>
> **Los viajes anteriores devuelven `null`**, aunque tengan un valor guardado: ese
> valor se midió con otra definición y no es comparable.

**Cómo se detecta la llegada.** El primer ping GPS (`conductor:ubicacion`) que cae
dentro de `RADIO_CONFIRMACION_METROS` de la parada de orden 1 mientras el viaje
está en `EN_CAMINO_A_ORIGEN` registra el momento de llegada. Se usa la hora del
**servidor**, no el `timestamp` del ping, porque el ping lo manda el celular y
esto alimenta una métrica de desempeño del conductor.

Si el viaje llega a `CARGANDO` sin que ningún ping haya registrado la llegada
(sin señal, GPS apagado), esa transición la rellena como **respaldo de último
recurso**. Es la señal peor de las dos: el conductor marca `CARGANDO` cuando
*empieza a cargar*, no cuando llega, así que una demora del cliente en la carga lo
perjudica.

> La confirmación de la primera parada **no** sirve como señal de llegada:
> `POST /api/viajes/:id/confirmar-parada` exige `EN_RUTA` o `DESCARGANDO`, así que
> el origen recién se puede confirmar **después** de cargar y salir.

---

### POST /api/viajes/estimar-costo

Calcula el costo y la duración estimados de un viaje sin crearlo, con el
[algoritmo de duración](#algoritmo-de-duración-estimada) (tramos con tráfico + peón en cada parada).
**No hay valores de reemplazo:** si Google falla responde `503` (ver errores).

**Rol requerido:** `CLIENTE`

**Body:**
```json
{
  "zona": "CABA",
  "paradas": [
    { "lat": -34.6037, "lng": -58.3816, "direccion": "Plaza de Mayo, CABA" },
    { "lat": -34.5895, "lng": -58.3974, "direccion": "Recoleta, CABA" }
  ],
  "fecha_programada": "2026-07-01T08:00:00.000Z"
}
```

- `zona`: **se acepta pero se IGNORA.** Se mantiene solo por compatibilidad con el front actual,
  que la sigue mandando. La zona real la calcula el servidor a partir de las coordenadas de las
  paradas — ver [Cómo se determina la zona](#cómo-se-determina-la-zona).
- `paradas`: mínimo 2 y máximo `MAX_PARADAS_POR_VIAJE` (default 10) elementos; con más → `400`
  `{ "error": "Un viaje puede tener como máximo 10 paradas" }`. Acá solo coordenadas: `{ id_lugar }`
  no se acepta (ver [Lugares guardados](#lugares-guardados-y-series-de-viajes-paso-4)).
- `fecha_programada`: opcional. Si se omite se usa la fecha/hora actual para determinar si es hora pico.
  **No** tiene mínimo de anticipación: a diferencia de [`POST /api/viajes`](#post-apiviajes), acá
  no aplica `ANTICIPACION_MINIMA_MINUTOS` y se acepta cualquier fecha, incluso pasada.

**Respuesta exitosa — 200** (real: Plaza de Mayo → Tribunales → Recoleta, hora pico):
```json
{
  "zona": "CABA",
  "precio_estimado": 1409.7222222222222,
  "desglose": {
    "precio_por_tiempo": 1409.7222222222222,
    "precio_por_distancia": null,
    "tiempo_horas": 0.28194444444444444,
    "distancia_km": 3.607,
    "tiempo_capital": 0.28194444444444444,
    "distancia_provincia": null,
    "fraccion_caba": 1,
    "tarifa_hora": 5000,
    "tarifa_km": null,
    "es_hora_pico": true
  },
  "estimado": {
    "manejo_horas": 0.28194444444444444,
    "peon_horas": 1.5,
    "total_horas": 1.7819444444444446,
    "distancia_km": 3.607,
    "inicio_estimado": "2026-10-09T23:05:53.166Z",
    "fin_estimado": "2026-10-10T00:52:48.166Z"
  },
  "tramos": [
    {
      "orden": 1,
      "llegada_estimada": "2026-10-09T23:05:53.166Z",
      "salida_estimada": "2026-10-09T23:35:53.166Z",
      "peon_estimado_min": 30,
      "manejo_estimado_min": null,
      "distancia_estimada_km": null
    },
    {
      "orden": 2,
      "llegada_estimada": "2026-10-09T23:44:29.166Z",
      "salida_estimada": "2026-10-10T00:14:29.166Z",
      "peon_estimado_min": 30,
      "manejo_estimado_min": 9,
      "distancia_estimada_km": 1.825
    },
    {
      "orden": 3,
      "llegada_estimada": "2026-10-10T00:22:48.166Z",
      "salida_estimada": "2026-10-10T00:52:48.166Z",
      "peon_estimado_min": 30,
      "manejo_estimado_min": 8,
      "distancia_estimada_km": 1.782
    }
  ]
}
```

- `zona`: la zona **calculada por el servidor**. Si mandaste una `zona` distinta en el body, esta
  es la que vale.
- `desglose`: **el cálculo del precio, sin cambios.** `tiempo_horas` es el **manejo** (ahora con
  tráfico) y `distancia_km` la distancia de la ruta; el peón **no** se cobra (todavía).
- `tiempo_capital` / `distancia_provincia`: las magnitudes que **efectivamente se facturan**
  (`null` = no se cobra por ese concepto).
- `fraccion_caba`: proporción de paradas que caen dentro de CABA (`1` en CABA, `0` en PROVINCIA).
- `estimado` (Paso 3): la duración separada en manejo y peón, en **horas**. `total_horas` =
  `manejo_horas + peon_horas` = `fin_estimado − inicio_estimado`.
- `tramos` (Paso 3): una entrada por parada, con su llegada y salida estimadas, el peón en esa parada
  y el manejo / distancia del tramo que **llega** a ella (`null` en la primera), en **minutos**.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "mensaje de validación" }` | Campo faltante o inválido |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CLIENTE |
| 400 | `{ "error": "No hay una ruta en auto entre la parada 1 y la parada 2. Revisá las direcciones." }` | Google no encuentra una ruta en auto entre dos paradas consecutivas |
| 503 | `{ "error": "No se pudo calcular la ruta. Probá de nuevo en unos minutos." }` | Google no respondió (caído, timeout, key inválida o sin cuota). No se creó ni modificó nada |

---

### POST /api/viajes

> **Dormido (Paso 2).** Con `MARKETPLACE_HABILITADO` en `false` (default) responde
> `404 { "error": "No encontrado" }`, con o sin token. El viaje nuevo es el de PyME: ver
> [Viaje interno](#viaje-interno--la-pyme-asigna-el-chofer-confirma-paso-2).

Crea un viaje nuevo. El viaje queda en estado `BUSCANDO_CONDUCTOR` y se publica
instantáneamente a los conductores elegibles conectados via WebSocket.

**Rol requerido:** `CLIENTE`

**Body:**
```json
{
  "zona": "MIXTO",
  "paradas": [
    { "lat": -34.6037, "lng": -58.3816, "direccion": "Plaza de Mayo, CABA" },
    { "lat": -34.92, "lng": -57.95, "direccion": "La Plata, Buenos Aires" }
  ],
  "fecha_programada": "2026-07-01T10:00:00.000Z",
  "condiciones_requeridas": ["FRAGIL", "REFRIGERADO"],
  "descripcion": "Carga frágil, llamar al llegar, portón azul"
}
```

- `zona`: **se acepta pero se IGNORA.** Igual que en `estimar-costo`, la zona que se persiste es
  la que calcula el servidor de las coordenadas de las paradas, nunca la del body. En el ejemplo
  de arriba el `"MIXTO"` del body es irrelevante: se guarda `MIXTO` porque una parada cae en CABA
  y la otra en La Plata. Ver [Cómo se determina la zona](#cómo-se-determina-la-zona).
- `fecha_programada`: fecha ISO 8601 y **estrictamente mayor** a
  `ahora + ANTICIPACION_MINIMA_MINUTOS`. Solo se valida ese **mínimo**: no hay tope máximo de
  anticipación. Si el valor no es una fecha válida o no supera ese mínimo → `400` con
  `{ "error": "fecha_programada debe ser una fecha ISO futura (al menos 60 minutos desde ahora)" }`
  (el mensaje lleva el valor **realmente configurado**, no un 60 fijo: con la variable en 5 dice
  `al menos 5 minutos`).

  `ANTICIPACION_MINIMA_MINUTOS` es una variable de entorno, **default 60** en código si no está
  en `.env`. En staging/local se baja (o se pone en `0`) para poder crear un viaje y debuggearlo
  al toque, sin esperar una hora. **El piso de "futura" no depende de la variable:** con `0` el
  mínimo pasa a ser *ahora*, y una `fecha_programada` en el pasado (o igual al instante del
  request) sigue devolviendo `400`.

  [`POST /api/viajes/estimar-costo`](#post-apiviajesestimar-costo) **no** tiene este mínimo:
  su `fecha_programada` es opcional y solo sirve para determinar si cae en hora pico, así que
  acepta cualquier fecha, incluso pasada.
- `paradas`: mínimo 2 y máximo `MAX_PARADAS_POR_VIAJE` (default 10); con más → `400`
  `{ "error": "Un viaje puede tener como máximo 10 paradas" }`.
- `condiciones_requeridas`: opcional. Valores posibles: `FRAGIL`, `REFRIGERADO`,
  `CARGA_PESADA`, `PELIGROSO`, `VOLUMINOSO`
- `descripcion`: opcional. Texto libre visible para el conductor antes de aceptar y en el
  remito PDF. Máximo 500 caracteres. No afecta matching ni costo.

Las tarifas se calculan automáticamente según la zona y si la `fecha_programada` cae en hora pico
(7–10 h o 17–20 h). Se usan las variables de entorno `TARIFA_*` o los valores por defecto.

**Respuesta exitosa — 201:**
```json
{
  "id_viaje": 42,
  "id_cliente": 3,
  "id_conductor": null,
  "id_vehiculo": null,
  "id_empresa": null,
  "zona": "MIXTO",
  "tarifa_hora": 5000,
  "tarifa_km": 200,
  "fecha_programada": "2026-07-01T10:00:00.000Z",
  "descripcion": "Carga frágil, llamar al llegar, portón azul",
  "estado": "BUSCANDO_CONDUCTOR",
  "vencido": false,
  "fecha_inicio": null,
  "puntualidad_inicio": null,
  "precio_estimado": 4500,
  "precio_real": null,
  "creado_en": "2026-05-09T12:00:00.000Z",
  "paradas": [
    {
      "id_parada": 1,
      "orden": 1,
      "direccion": "Plaza de Mayo, CABA",
      "latitud": -34.6037,
      "longitud": -58.3816,
      "estado": "PENDIENTE",
      "fecha_entrega": null
    }
  ],
  "condiciones_req": [
    { "id_condicion_req": 1, "condicion": "FRAGIL" },
    { "id_condicion_req": 2, "condicion": "REFRIGERADO" }
  ],
  "duracion_estimada_horas": 0.5,
  "ruta_planeada": [[-58.38162, -34.60361], [-58.38201, -34.60280], "..."],
  "desglose_estimado": {
    "precio_por_tiempo": 2500,
    "precio_por_distancia": 2000,
    "tiempo_horas": 0.5,
    "distancia_km": 10,
    "tiempo_capital": 0.25,
    "distancia_provincia": 5,
    "fraccion_caba": 0.5,
    "tarifa_hora": 5000,
    "tarifa_km": 200,
    "es_hora_pico": true
  }
}
```

- `desglose_estimado` es **exactamente el mismo objeto** que
  [`POST /api/viajes/estimar-costo`](#post-apiviajesestimar-costo) devuelve bajo la clave
  `desglose`. Son **dos nombres para la misma cosa**: acá se llama `desglose_estimado` y allá
  `desglose`. No se unificaron porque el front ya consume ambos nombres.
- `tiempo_capital` / `distancia_provincia`: las magnitudes que **efectivamente se facturan**
  (`null` = no se cobra por ese concepto). El ejemplo es un viaje `MIXTO` con `fraccion_caba` 0.5,
  por eso los dos tienen valor y son la mitad de los totales. Ver
  [Cómo se factura cada zona](#cómo-se-factura-cada-zona).
- `duracion_estimada_horas`: la duración estimada de la ruta **en horas (float)**, persistida en
  el viaje. Es el mismo valor que `desglose_estimado.tiempo_horas`. El detalle del viaje
  ([`GET /api/viajes/:id`](#get-apiviajesid)) lo expone además como `duracion_estimada`, **en
  minutos enteros** — ver la nota de unidades ahí.

- `ruta_planeada`: array de puntos `[lng, lat]` (ver [Formato de ruta](#formato-de-ruta)). La
  ruta se calcula al crear el viaje. Es **`null`** si Google Maps falla en ese momento; en ese
  caso se reintenta automáticamente en el primer ping GPS —es decir, una vez que el conductor
  inició el viaje— y el viaje se crea igual (201).

**Comportamiento adicional:** después de crear el viaje, el servidor emite el evento
`viaje:disponible` via WebSocket a todos los conductores elegibles conectados.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "mensaje de validación" }` | Campo faltante o inválido |
| 400 | `{ "error": "fecha_programada debe ser una fecha ISO futura (al menos 60 minutos desde ahora)" }` | `fecha_programada` no es ISO válida, o no supera el mínimo de `ANTICIPACION_MINIMA_MINUTOS` (default 60) desde el request. El número del mensaje es el valor configurado. Si el campo viene **ausente** el error es `El campo fecha_programada es obligatorio` |
| 400 | `{ "error": "El usuario no tiene perfil de cliente" }` | El usuario no tiene registro de cliente |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CLIENTE |
| 400 | `{ "error": "No hay una ruta en auto entre la parada 1 y la parada 2. Revisá las direcciones." }` | Google no encuentra una ruta en auto entre dos paradas consecutivas |
| 503 | `{ "error": "No se pudo calcular la ruta. Probá de nuevo en unos minutos." }` | Google no respondió (caído, timeout, key inválida o sin cuota). No se creó ni modificó nada |

---

### GET /api/viajes/disponibles

> **Dormido (Paso 2).** Con `MARKETPLACE_HABILITADO` en `false` (default) responde
> `404 { "error": "No encontrado" }`, con o sin token. El viaje nuevo es el de PyME: ver
> [Viaje interno](#viaje-interno--la-pyme-asigna-el-chofer-confirma-paso-2).

Devuelve los viajes en estado `BUSCANDO_CONDUCTOR` con fecha futura para los que
el conductor es elegible. Un conductor es elegible si y solo si tiene al menos
un vehículo (propio o asignado vía empresa) que cumple todas las condiciones
requeridas del viaje. Si el viaje no requiere condiciones, alcanza con tener
al menos un vehículo — un conductor sin ningún vehículo registrado no es
elegible para ningún viaje, tenga o no condiciones requeridas.

**Rol requerido:** `CONDUCTOR`

**Respuesta exitosa — 200:**
```json
[
  {
    "id_viaje": 42,
    "zona": "CABA",
    "precio_estimado": 2500,
    "fecha_programada": "2026-07-01T10:00:00.000Z",
    "descripcion": "Carga frágil, llamar al llegar, portón azul",
    "estado": "BUSCANDO_CONDUCTOR",
    "vencido": false,
    "paradas": [
      {
        "orden": 1,
        "direccion": "Plaza de Mayo, CABA",
        "latitud": -34.6037,
        "longitud": -58.3816
      }
    ],
    "condiciones_req": [],
    "cliente": {
      "usuario": {
        "nombre": "Juan",
        "apellido": "Pérez",
        "telefono": "+5491112345678"
      }
    }
  }
]
```

`descripcion` es `null` si el cliente no escribió una.

Ordenados por `fecha_programada` ascendente.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "El usuario no tiene perfil de conductor" }` | Sin registro de conductor |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CONDUCTOR |

---

### GET /api/viajes/mis-viajes

> **Solo viajes del marketplace (legacy).** Los viajes de PyME no aparecen acá: se listan por
> membresía en [`GET /api/organizaciones/:id/viajes`](#get-apiorganizacionesidviajes) y, para el
> chofer, en [`GET /api/choferes/viajes`](#get-apichoferesviajes).

Devuelve todos los viajes del cliente autenticado, del más reciente al más antiguo.

**Rol requerido:** `CLIENTE`

**Datos del conductor (desde el 21-11-2026):** `conductor` es una lista blanca:
`{ id_conductor, id_usuario, calificacion_promedio, usuario: { id_usuario, nombre, apellido,
telefono } }`. Ya no llegan el email, el DNI, el `firebase_uid` ni la licencia del conductor.

**Respuesta exitosa — 200:**
```json
[
  {
    "id_viaje": 42,
    "zona": "CABA",
    "precio_estimado": 2500,
    "precio_real": 2610,
    "estado": "FINALIZADO",
    "vencido": false,
    "fecha_programada": "2026-07-01T10:00:00.000Z",
    "fecha_inicio": "2026-07-01T10:04:00.000Z",
    "puntualidad_inicio": "A_TIEMPO",
    "duracion_real": 45,
    "creado_en": "2026-05-09T12:00:00.000Z",
    "paradas": [
      { "orden": 1, "direccion": "Plaza de Mayo, CABA" }
    ],
    "conductor": null
  }
]
```

- `duracion_real`: cuánto duró el viaje **en minutos (entero redondeado)**. Se calcula en el
  momento de la lectura como `última fecha_entrega de las paradas − fecha_inicio`; **no** es una
  columna de la base. Se toma el **máximo** de las `fecha_entrega`, no la parada de mayor `orden`:
  el conductor confirma cada parada por proximidad y **no se valida el orden**, así que la
  parada de mayor `orden` puede no ser la última en el tiempo.
- Es **`null`** si el viaje no está `FINALIZADO`, o si nunca se inició (`fecha_inicio` en `null`).
  Una duración "real" a mitad de viaje no sería real, así que no se devuelve parcial.
- Va en **minutos**, igual que `duracion_estimada` del detalle. No confundir con
  `desglose_estimado.tiempo_horas`, que va en **horas (float)** — ver
  [`GET /api/viajes/:id`](#get-apiviajesid).

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "El usuario no tiene perfil de cliente" }` | Sin registro de cliente |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CLIENTE |

---

### GET /api/viajes/mis-viajes-conductor

> **Solo viajes del marketplace (legacy).** Los viajes de PyME no aparecen acá: se listan por
> membresía en [`GET /api/organizaciones/:id/viajes`](#get-apiorganizacionesidviajes) y, para el
> chofer, en [`GET /api/choferes/viajes`](#get-apichoferesviajes).

Devuelve todos los viajes que el conductor autenticado tiene asignados (donde es el conductor
del viaje), del más reciente al más antiguo. Es el equivalente de `mis-viajes` para el conductor.

**Rol requerido:** `CONDUCTOR`

**Query params (opcionales):**
- `estado`: filtra por estado del viaje. Debe ser un `EstadoViaje` válido: `BUSCANDO_CONDUCTOR`,
  `CONDUCTOR_ASIGNADO`, `EN_CAMINO_A_ORIGEN`, `CARGANDO`, `EN_RUTA`, `DESCARGANDO`, `FINALIZADO`
  o `CANCELADO`. Sin este parámetro se devuelven todos los estados.

**Respuesta exitosa — 200:**
```json
[
  {
    "id_viaje": 42,
    "zona": "CABA",
    "precio_estimado": 2500,
    "precio_real": null,
    "estado": "CONDUCTOR_ASIGNADO",
    "vencido": false,
    "fecha_programada": "2026-07-01T10:00:00.000Z",
    "descripcion": "Carga frágil, llamar al llegar, portón azul",
    "creado_en": "2026-05-09T12:00:00.000Z",
    "paradas": [
      { "orden": 1, "direccion": "Plaza de Mayo, CABA", "estado": "PENDIENTE", "fecha_entrega": null }
    ],
    "cliente": {
      "usuario": {
        "nombre": "Juan",
        "apellido": "Pérez",
        "telefono": "+5491112345678"
      }
    }
  }
]
```

Un conductor sin viajes asignados recibe un array vacío `[]` (no es un error). Cada conductor
ve únicamente sus propios viajes.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "Estado invalido" }` | El query param `estado` no es un `EstadoViaje` válido |
| 400 | `{ "error": "El usuario no tiene perfil de conductor" }` | Sin registro de conductor |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CONDUCTOR |

---

### GET /api/viajes/:id

Detalle de un viaje.

**Quién puede llamarlo.** Se pasa por **cualquiera** de estas cuatro vías; cualquier
otro usuario autenticado recibe `403`:

| Vía | Quién | En qué estados |
|-----|-------|----------------|
| Cliente dueño | El `CLIENTE` que creó el viaje | Todos |
| Conductor asignado | El `CONDUCTOR` de `viaje.id_conductor` | Todos (desde que se le asigna) |
| Gerente de la empresa dueña | El `GERENTE` de la empresa de `viaje.id_empresa` | Todos aquellos en que el viaje ya tiene empresa (`RESERVADO_POR_EMPRESA` en adelante) |
| **Gerente con flota elegible** | Un `GERENTE` cuya empresa activa tiene **al menos un vehículo de flota que cumple TODAS las `condiciones_req`** del viaje | **Solo `BUSCANDO_CONDUCTOR`** |

Las tres primeras vías son la regla de acceso compartida con
[`GET /api/viajes/:id/costo-acumulado`](#get-apiviajesidcosto-acumulado) y
[`GET /api/viajes/:id/remito`](#get-apiviajesidremito) (helper `puedeVerViaje`).

La cuarta vía es **exclusiva de este endpoint**. Un viaje en `BUSCANDO_CONDUCTOR`
todavía tiene `id_empresa` en `null`, así que ningún gerente entra por la tercera vía;
pero el gerente necesita abrir el detalle (paradas, `ruta_planeada`, `condiciones_req`)
para decidir si lo reserva. Es el equivalente a lo que el conductor ve en
[`GET /api/viajes/disponibles`](#get-apiviajesdisponibles), y usa exactamente el mismo
criterio de elegibilidad a nivel empresa que decide a qué gerentes les llega el push
`viaje:disponible` — si te llegó el push, podés abrir el detalle. Un gerente cuya flota
**no** cumple las condiciones recibe `403`. Esta vía **no** aplica a `costo-acumulado`
ni a `remito`: un viaje sin conductor no tiene ni costo acumulado ni remito.

**Rol requerido:** Autenticado (`CLIENTE`, `CONDUCTOR` o `GERENTE`). No hay filtro de
rol a nivel de ruta: la validación real es la tabla de arriba.

**Datos de la otra parte (desde el 21-11-2026):** `cliente` y `conductor` son listas blancas:
`cliente = { id_cliente, id_usuario, nombre_empresa, usuario: { id_usuario, nombre, apellido,
telefono } }` y `conductor = { id_conductor, id_usuario, calificacion_promedio, usuario: { ... } }`.
Antes iban el `Usuario` completo (email, DNI, `firebase_uid`) y la fila del conductor (licencia).

**Respuesta exitosa — 200:**
```json
{
  "id_viaje": 42,
  "zona": "CABA",
  "precio_estimado": 2500,
  "precio_real": null,
  "descripcion": "Carga frágil, llamar al llegar, portón azul",
  "estado": "CONDUCTOR_ASIGNADO",
  "vencido": false,
  "fecha_programada": "2026-07-01T10:00:00.000Z",
  "fecha_inicio": null,
  "fecha_llegada_origen": null,
  "puntualidad_inicio": null,
  "duracion_estimada": 30,
  "duracion_estimada_horas": 0.5,
  "duracion_real": null,
  "duracion_carga": null,
  "duracion_descarga": null,
  "duracion_aproximacion_origen": null,
  "creado_en": "2026-05-09T12:00:00.000Z",
  "paradas": [
    {
      "orden": 1,
      "direccion": "Plaza de Mayo, CABA",
      "latitud": -34.6037,
      "longitud": -58.3816,
      "estado": "PENDIENTE",
      "fecha_entrega": null
    }
  ],
  "condiciones_req": [
    { "condicion": "FRAGIL" }
  ],
  "cliente": {
    "id_cliente": 3,
    "usuario": {
      "nombre": "Juan",
      "apellido": "Pérez",
      "email": "juan@example.com"
    }
  },
  "conductor": {
    "id_conductor": 7,
    "calificacion_promedio": 4.8,
    "usuario": {
      "nombre": "Carlos",
      "apellido": "López",
      "telefono": "+5491187654321"
    }
  },
  "vehiculo": {
    "id_vehiculo": 9,
    "patente": "ABC123",
    "marca": "Ford",
    "modelo": "Transit",
    "anio": 2020,
    "color": "Blanco",
    "tipo_vehiculo": "furgon"
  },
  "empresa": {
    "id_empresa": 5,
    "nombre": "Fletes del Sur",
    "id_gerente": 12
  },
  "ruta_planeada": [[-58.38162, -34.60361], [-58.38201, -34.60280], "..."]
}
```

<a id="unidades-de-duracion"></a>
> **Unidades de duración.** En este endpoint conviven los dos formatos y no hay que mezclarlos:
>
> | Campo | Unidad | Para qué sirve |
> |-------|--------|----------------|
> Las cuatro `duracion_*` calculadas y `puntualidad_inicio` salen del historial de estados
> y de la llegada al origen — ver [Duraciones por etapa](#duraciones-por-etapa-y-el-tiempo-de-peón)
> y [Puntualidad y llegada al origen](#puntualidad-y-llegada-al-origen). En el ejemplo son
> `null` porque el viaje todavía no arrancó.
>
> | `duracion_estimada` | **minutos**, entero | Mostrarle la duración al usuario |
> | `duracion_estimada_horas` | **horas**, float | La columna cruda: el TOTAL estimado (manejo + peón). **No** es input del precio: la v1 usa solo el manejo y la v2 el manejo + 15 min por parada |
> | `desglose_estimado.tiempo_horas` (en `POST /api/viajes`) | **horas**, float | El MANEJO estimado (el input del precio legacy); no coincide con `duracion_estimada_horas` |
> | `duracion_real` (en `mis-viajes`) | **minutos**, entero | Duración efectiva del viaje ya cerrado |
>
> Regla: **todo lo que se llama `duracion_*` (sin sufijo `_horas`) va en minutos enteros.** Todo
> lo que se llama `tiempo_*` va en horas float. `duracion_estimada` es exactamente
> `round(duracion_estimada_horas × 60)`.

- `duracion_estimada`: duración estimada de la ruta **en minutos (entero)**, calculada por Google
  Distance Matrix al crear el viaje. Es la misma estimación que se usó para calcular
  `precio_estimado`, así que los dos números siempre son consistentes entre sí. Es **`null`** en
  viajes creados antes de que existiera el campo, o si Google Maps falló al crear el viaje.
- `vehiculo`: el vehículo con el que se hace el viaje — lo elige el conductor al aceptar (viaje
  independiente) o el gerente al asignar (viaje de empresa). Es **`null`** mientras no haya
  conductor asignado (`BUSCANDO_CONDUCTOR`, `RESERVADO_POR_EMPRESA`), y la clave **siempre está
  presente**. (Ojo: esto es distinto del `vehiculo` del evento
  [`viaje:conductor_asignado`](#evento-viajeconductor_asignado), que nunca es `null` — ahí el
  evento solo se emite si ya hay vehículo.)
- `empresa`: **`null`** si el viaje no es de ninguna empresa (viaje de un conductor
  independiente). Si el viaje fue reservado/asignado por una empresa, trae sus datos
  y es lo que habilita el acceso del gerente a este endpoint.
- `condiciones_req`: condiciones requeridas del viaje, siempre presente (array vacío
  si el cliente no pidió ninguna).
- `ruta_planeada`: array de puntos `[lng, lat]` (ver [Formato de ruta](#formato-de-ruta)). Es
  **`null`** si el viaje ya terminó (`FINALIZADO`/`CANCELADO`, con el cache de Redis ya limpio)
  o si la ruta nunca llegó a calcularse.
- `fecha_inicio`: momento real en que el conductor pulsó **Iniciar viaje** (ISO 8601). Es
  **`null`** mientras el viaje no se haya iniciado (`BUSCANDO_CONDUCTOR`/`CONDUCTOR_ASIGNADO`).
- `puntualidad_inicio`: `"A_TIEMPO"` | `"TARDE"` | `"MUY_TARDE"`, calculado al iniciar contra la
  `fecha_programada` (umbrales en `POST /api/viajes/:id/iniciar`). **`null`** si aún no se inició.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Sin acceso a este viaje" }` | El usuario no entra por ninguna de las cuatro vías de acceso. Casos típicos: un conductor que no es el asignado; un gerente cuya empresa no es dueña del viaje; un gerente cuya flota **no** cumple las `condiciones_req` de un viaje en `BUSCANDO_CONDUCTOR`; un gerente elegible sobre un viaje que **ya** salió de `BUSCANDO_CONDUCTOR` y quedó en otra empresa |
| 404 | `{ "error": "Viaje no encontrado" }` | No existe viaje con ese id |

---

## WebSockets — Matching en tiempo real

La conexión WebSocket se establece con autenticación JWT igual que los endpoints REST.

**Conexión:**
```js
import { io } from 'socket.io-client';

const socket = io('https://nombre-proyecto-back-production.up.railway.app', {
  auth: {
    token: 'Bearer ' + firebaseIdToken
  }
});
```

**Error de conexión si el token es inválido:**
```js
socket.on('connect_error', (err) => {
  console.log(err.message); // "Token invalido" o "Usuario no registrado"
});
```

**Errores de lógica emitidos durante el flujo (evento `error`):**
```js
socket.on('error', (data) => {
  console.log(data.mensaje); // descripción del error
});
```
La mayoría de los errores de negocio del servidor usan `{ "mensaje": "..." }` — **no**
`{ "error": "..." }`. **Excepción:** los errores del evento `conductor:ubicacion` (GPS) se
emiten con `{ "error": "..." }` (ver esa sección). Conviene leer ambos campos:
`data.mensaje ?? data.error`.

---

### Evento: viaje:disponible

> **Dormido (Paso 2).** Con `MARKETPLACE_HABILITADO` en `false` no se emite.

**Dirección:** servidor → conductores y gerentes elegibles  
**Quién lo recibe:** conductores independientes elegibles **y** gerentes cuya empresa activa tiene al menos un vehículo de flota que cumple las condiciones del viaje (elegibilidad a nivel empresa)  
**Cuándo:** inmediatamente después de que un cliente hace `POST /api/viajes`, y también cuando un viaje **vuelve al mercado** (cancelación de conductor independiente, o una reserva de empresa liberada por `cancelar-reserva`/timeout)

**Payload:**
```json
{
  "id_viaje": 42,
  "zona": "CABA",
  "precio_estimado": 2500,
  "fecha_programada": "2026-07-01T10:00:00.000Z",
  "descripcion": "Carga frágil, llamar al llegar, portón azul",
  "paradas": [
    { "orden": 1, "direccion": "Plaza de Mayo, CABA" },
    { "orden": 2, "direccion": "Recoleta, CABA" }
  ],
  "condiciones_req": []
}
```

**Cómo escucharlo:**
```js
socket.on('viaje:disponible', (data) => {
  // mostrar notificación al conductor con los datos del viaje
  console.log('Nuevo viaje disponible:', data.id_viaje);
});
```

---

### Evento: viaje:aceptar

> **Dormido (Paso 2).** Con `MARKETPLACE_HABILITADO` en `false` responde por el evento `error`
> `{ "mensaje": "Funcion no disponible" }`.

**Dirección:** conductor → servidor  
**Quién lo emite:** el conductor que quiere tomar el viaje  
**Cuándo:** cuando el conductor toca "Aceptar" en la pantalla del viaje disponible

**Payload a emitir:**
```json
{
  "id_viaje": 42
}
```

- `id_vehiculo`: **opcional**. Si se incluye, el servidor valida que pertenece al conductor y cumple las condiciones del viaje. Si se omite, el servidor elige automáticamente el primer vehículo elegible del conductor.

**Cómo emitirlo:**
```js
// sin vehículo (el backend lo elige automáticamente)
socket.emit('viaje:aceptar', { id_viaje: 42 });

// con vehículo específico
socket.emit('viaje:aceptar', { id_viaje: 42, id_vehiculo: 7 });
```

**Validaciones del servidor:**

Si se envía `id_vehiculo`:
1. El vehículo debe existir; si no: evento `error` con `{ "mensaje": "Vehiculo no encontrado" }`
2. El vehículo debe pertenecer al conductor; si no: evento `error` con `{ "mensaje": "Ese vehiculo no te pertenece" }`
3. El vehículo debe cumplir las condiciones del viaje; si falta alguna: evento `error` con `{ "mensaje": "Tu vehiculo no cumple las condiciones del viaje" }`

Si NO se envía `id_vehiculo` (auto-selección):
4. El servidor busca, entre los vehículos propios y los asignados vía empresa
   del conductor, el primero que cumpla todas las condiciones requeridas del
   viaje (si el viaje no tiene condiciones, alcanza con tener al menos un
   vehículo). Si el conductor no tiene ningún vehículo, o ninguno cumple las
   condiciones, el servidor **no asigna el viaje** y emite únicamente el
   evento `error`:
   ```json
   { "mensaje": "No tenes un vehiculo que cumpla las condiciones del viaje" }
   ```
   Esta es la misma regla de elegibilidad usada para filtrar
   `GET /api/viajes/disponibles`: un viaje que no aparece ahí tampoco puede
   ser aceptado, y viceversa.

**Nota:** después de emitir este evento el conductor recibirá `viaje:conductor_asignado`
si ganó la carrera o `viaje:ya_asignado` si otro conductor fue más rápido.

---

### Evento: viaje:conductor_asignado

**Dirección:** servidor → room del viaje  
**Quién lo recibe:** el cliente que creó el viaje y el conductor que aceptó  
**Cuándo:** cuando un conductor acepta exitosamente el viaje

**Payload:** (idéntico para ambos destinatarios — cliente y conductor)
```json
{
  "id_viaje": 42,
  "id_usuario_conductor": 17,
  "conductor": {
    "nombre": "Carlos",
    "apellido": "López",
    "calificacion_promedio": 4.8
  },
  "vehiculo": {
    "patente": "ABC123",
    "marca": "Ford",
    "modelo": "Transit",
    "tipo_vehiculo": "camioneta"
  },
  "ruta_planeada": [[-58.38162, -34.60361], [-58.38201, -34.60280], "..."]
}
```

- `id_usuario_conductor`: `id_usuario` (no `id_conductor`) del conductor que ganó. Es el id con el
  que se arma su room personal `usuario:{id}`.
- **`vehiculo` NUNCA es `null`.** Está garantizado por el orden de las validaciones del servidor:
  si el conductor no tiene ningún vehículo que cumpla las condiciones del viaje, el servidor emite
  `error` (`"No tenes un vehiculo que cumpla las condiciones del viaje"`) y **corta antes de
  asignar** — el viaje ni siquiera cambia de estado. Dicho de otra forma: si este evento llegó,
  hay vehículo. El front no necesita defenderse de `vehiculo == null` acá.
- `ruta_planeada`: array de puntos `[lng, lat]` (ver [Formato de ruta](#formato-de-ruta)) para
  dibujar la ruta en el mapa apenas se asigna el conductor. **Sí** puede ser `null` (si la ruta
  falló al crearse y todavía no se recalculó) — es el único campo nullable del payload.

**Cómo escucharlo:**
```js
socket.on('viaje:conductor_asignado', (data) => {
  // para el cliente: mostrar datos del conductor asignado
  // para el conductor: navegar a la pantalla del viaje activo
  console.log('Conductor asignado:', data.conductor.nombre);
  if (data.ruta_planeada) mapa.setRuta(data.ruta_planeada);
});
```

---

### Evento: viaje:ya_asignado

**Dirección:** servidor → conductor  
**Quién lo recibe:** el conductor que intentó aceptar pero llegó tarde  
**Cuándo:** cuando dos conductores aceptan al mismo tiempo y el otro ganó

La asignación es **atómica**: aunque dos (o más) conductores emitan `viaje:aceptar` para el
mismo viaje de forma prácticamente simultánea, el servidor garantiza un único ganador. El
ganador recibe `viaje:conductor_asignado` y **todos los demás** reciben `viaje:ya_asignado`
(nunca dos `viaje:conductor_asignado` para el mismo viaje).

**Payload:**
```json
{
  "id_viaje": 42,
  "mensaje": "Otro conductor fue mas rapido"
}
```

**Cómo escucharlo:**
```js
socket.on('viaje:ya_asignado', (data) => {
  // mostrar mensaje: "Otro conductor llegó primero"
  console.log(data.mensaje);
});
```

---

### Evento: viaje:cancelado_sin_conductor

> **⚠️ Obsoleto — el servidor ya no lo emite.** El mecanismo de auto-cancelación por
> timeout de matching (`MATCHING_TIMEOUT_MINUTOS`) fue **eliminado por completo**. Un viaje
> en `BUSCANDO_CONDUCTOR` **ya no se cancela solo** si nadie lo acepta: queda disponible hasta
> que un conductor lo acepte, un gerente lo reserve, o el cliente/admin lo cancele. Se
> documenta acá solo por compatibilidad histórica; el front ya no necesita escucharlo.

**Payload (histórico):**
```json
{
  "id_viaje": 42,
  "mensaje": "No se encontro un conductor disponible"
}
```

---

### Evento: viaje:iniciado

**Dirección:** servidor → cliente  
**Quién lo recibe:** el cliente dueño del viaje, en su **room personal** `usuario:{id_usuario_cliente}`  
**Cuándo:** el conductor asignado pulsa **Iniciar viaje** (cuando `POST /api/viajes/:id/iniciar` responde `200`)

**Payload:**
```json
{
  "id_viaje": 42,
  "fecha_inicio": "2026-07-14T21:51:39.023Z",
  "puntualidad_inicio": "A_TIEMPO"
}
```

- `fecha_inicio`: momento real del inicio (ISO 8601).
- `puntualidad_inicio`: `"A_TIEMPO"` | `"TARDE"` | `"MUY_TARDE"` — umbrales documentados en
  `POST /api/viajes/:id/iniciar`.

**Cómo escucharlo:**
```js
socket.on('viaje:iniciado', (data) => {
  console.log(`El viaje ${data.id_viaje} arrancó (${data.puntualidad_inicio})`);
});
```

> Se emite al room **personal** del cliente (no al room del viaje): le llega aunque no esté
> siguiendo el mapa en ese momento.

---

<a id="evento-viajevencido"></a>
### Evento: viaje:vencido

**Dirección:** servidor → cliente

Se emite cuando un viaje **llega a su `fecha_programada` sin haber avanzado**: sigue en
`BUSCANDO_CONDUCTOR` (nadie lo tomó) o en `CONDUCTOR_ASIGNADO` (nadie lo inició). El viaje
**no cambia de estado y no se cancela**: el evento es solo un aviso.

**Destinatarios** — siempre al room **personal** `usuario:{id_usuario}`:

| Estado al vencer | Quiénes lo reciben |
|------------------|--------------------|
| `BUSCANDO_CONDUCTOR` | El **cliente**. No hay conductor todavía, y tampoco gerente: `id_empresa` se setea recién al reservar |
| `CONDUCTOR_ASIGNADO` sin empresa | El **cliente** y el **conductor asignado** |
| `CONDUCTOR_ASIGNADO` con empresa | El **cliente**, el **conductor asignado** y el **gerente** de la empresa |

El payload es el mismo para los tres; cada front lo interpreta según su rol. El conductor es
quien puede destrabarlo apretando "Iniciar viaje".

**Payload:**
```json
{
  "id_viaje": 42,
  "estado": "CONDUCTOR_ASIGNADO",
  "fecha_programada": "2026-07-01T10:00:00.000Z"
}
```

**Escuchar:**
```js
socket.on('viaje:vencido', (data) => {
  console.log(`El viaje ${data.id_viaje} pasó su hora y sigue en ${data.estado}`);
});
```

**Cuándo NO se emite:**
- El viaje **arrancó** antes de su hora (`EN_CAMINO_A_ORIGEN` en adelante).
- El viaje se **canceló** antes de su hora.
- El viaje estaba en `RESERVADO_POR_EMPRESA` en ese momento (ver
  [Viajes vencidos](#viajes-vencidos)).
- El viaje ya venció y el aviso **ya se emitió una vez**: es un disparo único por viaje, no se
  repite.

> **Es best-effort.** El aviso se dispara una sola vez, en el momento exacto, y solo lo reciben
> los sockets conectados en ese instante. Si el usuario tenía la app cerrada, el evento se
> pierde y **no se reenvía al reconectar**. La fuente de verdad durable es el campo `vencido`
> del REST — ver [Viajes vencidos](#viajes-vencidos). Un reinicio del backend reprograma los
> avisos **todavía pendientes**, pero no emite los que vencieron mientras estuvo caído.

---

### PATCH /api/viajes/:id/estado

> **No aplica a viajes de PyME (Paso 3).** Responde `400` (real):
> `{ "error": "En un viaje de PyME el estado cambia con iniciar (POST /api/choferes/viajes/:id/iniciar), confirmar parada (POST /api/viajes/:id/confirmar-parada) y salir (POST /api/choferes/viajes/:id/salir)" }`.
> Lo que sigue es el ciclo del marketplace, sin cambios.

Cambia el estado del viaje manualmente. Solo puede ejecutarlo el conductor asignado al viaje.
Estados válidos para este endpoint: `CARGANDO`, `EN_RUTA`, `DESCARGANDO`.

> **Viaje de PyME (Paso 2):** este mismo endpoint avanza `CARGANDO → EN_RUTA → DESCARGANDO`. `CARGANDO`
> **no** se puede pedir acá (`400`): se alcanza solo iniciando el viaje en el origen
> ([`POST /api/choferes/viajes/:id/iniciar`](#post-apichoferesviajesidiniciar)).
> Si el estado cambió mientras se procesaba el pedido (p. ej. la PyME canceló el viaje), responde
> `409 { "error": "El viaje cambio de estado mientras se procesaba tu pedido" }`.

**Rol requerido:** `CONDUCTOR`

**Body:**
```json
{
  "estado": "CARGANDO"
}
```

- `estado`: `"CARGANDO"` | `"EN_RUTA"` | `"DESCARGANDO"`

**Respuesta exitosa — 200:**
```json
{
  "id_viaje": 42,
  "estado_anterior": "EN_CAMINO_A_ORIGEN",
  "estado_nuevo": "CARGANDO"
}
```

**Comportamiento adicional:** emite el evento `viaje:estado_cambiado` al room del viaje via WebSocket.

**Máquina de estados:** este endpoint valida la transición contra la máquina de estados (ver
[Máquina de estados](#maquina-de-estados)). Solo se permite avanzar por el flujo manual
`EN_CAMINO_A_ORIGEN → CARGANDO → EN_RUTA → DESCARGANDO`. Cualquier **retroceso**
(p. ej. `EN_RUTA → CARGANDO`), salto de estado, o transición desde un estado terminal se
rechaza con `400`.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "mensaje de validación" }` | El `estado` del body no es `CARGANDO`/`EN_RUTA`/`DESCARGANDO` |
| 400 | `{ "error": "Transicion invalida: no se puede pasar de <ESTADO> a <ESTADO>" }` | La transición no está permitida por la máquina de estados (retroceso, salto o viaje terminal) |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CONDUCTOR |
| 403 | `{ "error": "No sos el conductor de este viaje" }` | El conductor no está asignado a este viaje |
| 404 | `{ "error": "Viaje no encontrado" }` | No existe viaje con ese id |

---

### POST /api/viajes/:id/iniciar

El conductor asignado **o el gerente de la empresa del viaje** inicia el viaje (**botón "Iniciar
viaje"**). Es la **única** forma de pasar de `CONDUCTOR_ASIGNADO` a `EN_CAMINO_A_ORIGEN`: el
inicio automático por primer ping GPS **ya no existe**. Registra el momento real del inicio
(`fecha_inicio`), quién lo inició (`iniciado_por`) y califica la puntualidad
(`puntualidad_inicio`) contra la `fecha_programada`.

> **El GPS siempre viene del celular del conductor**, sin importar quién apretó "Iniciar viaje".
> **Flujo correcto del mobile:** botón → `200` → **recién ahí** arrancar el GPS. Los pings
> enviados antes de iniciar se rechazan (ver el evento `conductor:ubicacion`).

> **Solo viajes del marketplace.** La ventana se abre `VENTANA_INICIO_ANTES_MINUTOS` antes de la hora,
> sin límite superior. Un viaje de PyME se
> inicia con [`POST /api/choferes/viajes/:id/iniciar`](#post-apichoferesviajesidiniciar).

**Rol requerido:** `CONDUCTOR` (el conductor asignado) **o** `GERENTE` (el gerente de la empresa del viaje)

**Body:** Ninguno (vacío)

**Validaciones en orden:**
1. El viaje existe. Si no → `404`.
2. El usuario autenticado es el conductor asignado **o** el gerente de la empresa del viaje
   (`viaje.id_empresa`). Si no es ninguno → `403`.
3. El viaje está en estado `CONDUCTOR_ASIGNADO`. Cualquier otro estado → `400`.
4. Ventana de tiempo (ver abajo). Demasiado temprano → `400`.
5. **Guard atómico**: la escritura va con el estado esperado en el `WHERE`. Si otra
   persona ganó la carrera (el endpoint autoriza al conductor asignado **y** al gerente,
   así que puede haber dos apretando el botón a la vez) → `409`.

`iniciado_por` queda en `"CONDUCTOR"` si lo inició el conductor asignado, o `"GERENTE"` si lo
inició el gerente.

**Ventana de tiempo:**
El viaje puede iniciarse a partir de `fecha_programada - VENTANA_INICIO_ANTES_MINUTOS` (variable de
entorno, default `60`; la vieja `VENTANA_INICIO_MINUTOS` ya no se lee). **No hay límite superior**: el conductor puede iniciar aunque la hora
programada ya haya pasado, sin importar cuánto. Si intenta iniciar antes de que abra la ventana
→ `400`, con la hora de apertura en hora local de Argentina (`America/Argentina/Buenos_Aires`),
formato `HH:MM`.

> **CAMBIO DE CONTRATO — este endpoint ya NO devuelve `puntualidad_inicio`.**
> La puntualidad se medía acá, en la **salida** hacia el origen, que no es
> llegar. Ahora se mide en la **llegada al origen** y se calcula en el read
> (ver [Puntualidad y llegada al origen](#puntualidad-y-llegada-al-origen)).
> Este endpoint tampoco persiste ya la columna `puntualidad_inicio`.

**Respuesta exitosa — 200:**
```json
{
  "mensaje": "Viaje iniciado",
  "id_viaje": 42,
  "estado": "EN_CAMINO_A_ORIGEN",
  "fecha_inicio": "2026-07-14T21:51:39.023Z",
  "iniciado_por": "GERENTE"
}
```

**Efectos secundarios:**
- El viaje pasa a `EN_CAMINO_A_ORIGEN` y se persisten `fecha_inicio` e `iniciado_por`.
- Se emite `viaje:iniciado` al room personal del cliente (`usuario:{id_usuario_cliente}`),
  con payload `{ id_viaje, fecha_inicio }` (**sin** `puntualidad_inicio`).
- Se registra la fila `EN_CAMINO_A_ORIGEN` en el historial de estados.
- A partir de este momento se aceptan los pings `conductor:ubicacion` de este viaje (siempre desde el conductor).
  El **primer** ping que caiga dentro de `RADIO_CONFIRMACION_METROS` del origen registra
  `fecha_llegada_origen`, de donde sale la puntualidad.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "Solo se puede iniciar un viaje en estado CONDUCTOR_ASIGNADO, el viaje actual esta en estado <ESTADO>" }` | El viaje no está en `CONDUCTOR_ASIGNADO`. Incluye el **doble inicio** (ya está en `EN_CAMINO_A_ORIGEN`) |
| 400 | `{ "error": "El viaje solo puede iniciarse a partir de las <HH:MM>" }` | Todavía no abrió la ventana de inicio |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol `CONDUCTOR` ni `GERENTE` |
| 403 | `{ "error": "No autorizado para iniciar este viaje" }` | No es el conductor asignado ni el gerente de la empresa del viaje |
| 404 | `{ "error": "Viaje no encontrado" }` | No existe viaje con ese id |
| 409 | `{ "error": "El viaje ya fue iniciado por otra persona" }` | Dos inicios **concurrentes**: este perdió la carrera. El `400` de arriba sigue cubriendo el doble inicio secuencial |

---

### POST /api/viajes/:id/cancelar-conductor

El conductor asignado cancela el viaje. El viaje **mantiene su `id_viaje`** y se libera
`id_conductor`/`id_vehiculo`. Solo se permite mientras el viaje está en estado
`CONDUCTOR_ASIGNADO` (es decir, hasta el instante en que se pulsa **Iniciar viaje**, que ya lo
lleva a `EN_CAMINO_A_ORIGEN`).

**El destino depende de si el viaje es de una empresa:**
- **Viaje independiente** (sin `id_empresa`): vuelve a `BUSCANDO_CONDUCTOR` y se **republica** a
  los conductores/gerentes elegibles reutilizando el mismo flujo que la creación
  (`POST /api/viajes`). Comportamiento de siempre.
- **Viaje de empresa** (con `id_empresa`): vuelve a `RESERVADO_POR_EMPRESA` (NO al mercado
  abierto) para que el gerente reasigne, y se emite `viaje:requiere_reasignacion` al room
  personal del gerente con `motivo: "conductor_cancelo"` (ver
  [Estructura jerárquica](#estructura-jerarquica)). No se republica.

**Rol requerido:** `CONDUCTOR` (debe ser el conductor asignado al viaje)

**Body:** Ninguno (vacío)

**Validaciones en orden:**
1. El viaje existe.
2. El usuario autenticado es el conductor asignado al viaje. Si hay otro conductor asignado
   distinto al autenticado → `403`. (Si el viaje no tiene conductor asignado no es un problema
   de autorización sino de estado, y cae en la validación 3.)
3. El viaje está en estado `CONDUCTOR_ASIGNADO`. Cualquier otro estado → `400`.

**Respuesta exitosa — 200:**
```json
{
  "mensaje": "Viaje cancelado y republicado",
  "id_viaje": 42,
  "estado": "BUSCANDO_CONDUCTOR"
}
```

**Efectos secundarios al cancelar:**
- El viaje vuelve a `BUSCANDO_CONDUCTOR` con `id_conductor` e `id_vehiculo` en `null` (mismo `id_viaje`).
- Se detiene el emisor de ETA del viaje (dejan de llegar `eta:actualizar`).
- Se eliminan **todas** las keys `gps:{id_viaje}:*` de Redis (mismo cleanup que al finalizar).
- Se vuelve a emitir el evento `viaje:disponible` a los conductores elegibles conectados,
  reutilizando el flujo de la creación del viaje. El recálculo de `ruta_planeada` con Google
  Maps ocurre cuando el siguiente conductor acepte, inicie el viaje y se haga el primer ping,
  igual que en un viaje nuevo.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "Solo se puede cancelar un viaje en estado CONDUCTOR_ASIGNADO, el viaje actual esta en estado <ESTADO>" }` | El viaje no está en `CONDUCTOR_ASIGNADO` (incluye un viaje en `BUSCANDO_CONDUCTOR` sin conductor) |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CONDUCTOR |
| 403 | `{ "error": "No autorizado para cancelar este viaje" }` | El viaje está asignado a otro conductor |
| 404 | `{ "error": "Viaje no encontrado" }` | No existe viaje con ese id |

> **Notas:**
> - El conductor que canceló **sigue siendo elegible** para este mismo viaje: puede volver a
>   recibir `viaje:disponible` y reaceptarlo. No hay penalización ni límite por ahora (esa
>   lógica queda pendiente para futuro).
> - **No se envía una notificación específica al cliente** sobre la cancelación (decisión
>   explícita por ahora, pendiente para futuro). El cliente solo verá que el viaje volvió a
>   `BUSCANDO_CONDUCTOR` y, eventualmente, recibirá un nuevo `viaje:conductor_asignado` cuando
>   otro conductor acepte.

---

### POST /api/viajes/:id/cancelar-cliente

El cliente dueño del viaje lo cancela. Solo se permite **antes de que el viaje comience**, es
decir mientras está en `BUSCANDO_CONDUCTOR` (todavía nadie lo aceptó) o `CONDUCTOR_ASIGNADO`
(un conductor lo aceptó pero todavía no pulsó **Iniciar viaje**, que lo llevaría a
`EN_CAMINO_A_ORIGEN`). El viaje pasa a `CANCELADO`, que es un estado **terminal**.

**Rol requerido:** `CLIENTE` (debe ser el dueño del viaje)

**Body:** Ninguno (vacío)

**Validaciones en orden:**
1. El viaje existe.
2. El cliente autenticado es el dueño del viaje (`viaje.id_cliente` coincide con el del usuario
   autenticado). Si no → `403`.
3. El viaje está en `BUSCANDO_CONDUCTOR` o `CONDUCTOR_ASIGNADO`. Cualquier otro estado
   (`EN_CAMINO_A_ORIGEN`, `CARGANDO`, `EN_RUTA`, `DESCARGANDO`, `FINALIZADO`, `CANCELADO`) → `400`.

**Respuesta exitosa — 200:**
```json
{
  "mensaje": "Viaje cancelado",
  "id_viaje": 42,
  "estado": "CANCELADO"
}
```

**Efectos secundarios al cancelar:**
- El viaje pasa a `CANCELADO` (terminal — no hay transiciones desde `CANCELADO`).
- **`id_conductor` e `id_vehiculo` se preservan** tal como estaban al momento de cancelar (no se
  ponen en `null`): si el viaje estaba en `CONDUCTOR_ASIGNADO`, el viaje `CANCELADO` retiene con
  qué conductor/vehículo estaba asociado, para historial.
- Si el viaje estaba en `CONDUCTOR_ASIGNADO`, se detiene el emisor de ETA y se eliminan **todas**
  las keys `gps:{id_viaje}:*` de Redis. Si estaba en `BUSCANDO_CONDUCTOR` no hay ETA ni GPS que
  limpiar (el cleanup es idempotente y se llama igual, sin efecto).

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "Solo se puede cancelar un viaje antes de que comience, el viaje actual esta en estado <ESTADO>" }` | El viaje no está en `BUSCANDO_CONDUCTOR` ni `CONDUCTOR_ASIGNADO` (incluye un viaje ya `CANCELADO`) |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CLIENTE |
| 403 | `{ "error": "No autorizado para cancelar este viaje" }` | El usuario no es el dueño del viaje |
| 404 | `{ "error": "Viaje no encontrado" }` | No existe viaje con ese id |

> **Nota:** por ahora **no se envía ninguna notificación WebSocket a otros usuarios** por esta
> cancelación (en particular, no se notifica al conductor asignado si lo había). Es una decisión
> explícita, pendiente para el futuro.

---

### GET /api/viajes/:id/costo-acumulado

> **Precio v2:** este cálculo es el mismo que usa la PyME (elige v1 o v2 por `version_precio`) y
> suma `version_precio`. En un **viaje de PyME** este endpoint responde **403** al chofer (el único
> que pasaba el control de acceso): el chofer no ve precios. Ver [Precio v2](#precio-v2).

Devuelve el costo acumulado del viaje en curso calculado a partir de los datos GPS en Redis.

**Quién puede llamarlo.** Misma regla de acceso que
[`GET /api/viajes/:id`](#get-apiviajesid) (helper `puedeVerViaje`) — se pasa por
cualquiera de estas tres vías, y cualquier otro usuario autenticado recibe `403`:

| Vía | Quién |
|-----|-------|
| Cliente dueño | El `CLIENTE` que creó el viaje |
| Conductor asignado | El `CONDUCTOR` de `viaje.id_conductor` |
| Gerente de la empresa dueña | El `GERENTE` de la empresa de `viaje.id_empresa` |

La tercera vía es nueva: antes este endpoint era solo `CLIENTE`/`CONDUCTOR` y el gerente
no podía ver el costo en vivo de un viaje de su propia empresa. Si el viaje **no** es de
una empresa (`id_empresa` en `null`, viaje de un conductor independiente), ningún gerente
pasa.

**No** aplica la vía de "gerente con flota elegible" que sí tiene el detalle: un viaje en
`BUSCANDO_CONDUCTOR` no tiene costo acumulado, y un gerente elegible que llame acá recibe
`403`.

**Rol requerido:** Autenticado (`CLIENTE`, `CONDUCTOR` o `GERENTE`). No hay filtro de rol
a nivel de ruta: la validación real es la tabla de arriba.

**Respuesta exitosa — 200 (con GPS activo):**
```json
{
  "precio_acumulado": 1837.5,
  "desglose": {
    "precio_por_tiempo": 1750,
    "precio_por_distancia": 87.5,
    "tiempo_horas": 0.5,
    "distancia_km": 8.75,
    "tiempo_capital": 0.5,
    "distancia_provincia": 8.75,
    "fraccion_caba": 1,
    "tarifa_hora": 3500,
    "tarifa_km": 10,
    "es_hora_pico": false
  }
}
```

**Respuesta exitosa — 200 (sin GPS todavía):**
```json
{
  "precio_acumulado": 0,
  "desglose": null
}
```

- `precio_por_tiempo`: `null` si la zona es `PROVINCIA`
- `precio_por_distancia`: `null` si la zona es `CABA`
- `tiempo_horas` / `distancia_km`: totales medidos por GPS
- `tiempo_capital` / `distancia_provincia`: la parte de esos totales que se factura. En `MIXTO`
  van prorrateados por `fraccion_caba` — ver [Cómo se factura cada zona](#cómo-se-factura-cada-zona)

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Sin acceso a este viaje" }` | El usuario no es el cliente dueño, ni el conductor asignado, ni el gerente de la empresa dueña del viaje |
| 404 | `{ "error": "Viaje no encontrado" }` | No existe viaje con ese id |

---

## WebSockets — GPS en tiempo real (Fase 4)

### Evento: conductor:ubicacion

**Dirección:** conductor → servidor  
**Quién lo emite:** el conductor durante el viaje activo  
**Cuándo:** cada ~15 segundos mientras el conductor está en movimiento

**Payload a emitir:**
```json
{
  "id_viaje": 42,
  "lat": -34.6037,
  "lng": -58.3816,
  "timestamp": 1746700000000
}
```

- `timestamp`: milisegundos desde epoch (`Date.now()`)

**Cómo emitirlo:**
```js
socket.emit('conductor:ubicacion', {
  id_viaje: 42,
  lat: -34.6037,
  lng: -58.3816,
  timestamp: Date.now()
});
```

**Validaciones del servidor (en orden):**
1. El usuario debe tener rol `CONDUCTOR`.
2. `id_viaje`, `lat`, `lng` y `timestamp` deben estar presentes y ser numéricos.
3. **Rango geográfico válido:** `lat` en `[-90, 90]` y `lng` en `[-180, 180]`. Un ping fuera
   de rango se descarta **antes** de tocar Redis o acumular distancia (no contamina el costo
   ni la posición guardada).
4. **Solo el conductor asignado al viaje puede enviar pings de ese viaje.** Un conductor
   autenticado distinto al asignado no puede falsificar posición/distancia ni disparar alertas
   en un viaje ajeno. Lo mismo aplica si el viaje no existe.
5. **El viaje tiene que estar iniciado.** Los pings solo se aceptan desde `EN_CAMINO_A_ORIGEN`
   en adelante (`EN_CAMINO_A_ORIGEN`, `CARGANDO`, `EN_RUTA`, `DESCARGANDO`). Un ping de un viaje
   en `CONDUCTOR_ASIGNADO` o `BUSCANDO_CONDUCTOR` se rechaza con el error
   `"El viaje no fue iniciado"` y **no tiene ningún efecto secundario**: no toca Redis
   (`ultima`/`acumulado`/`historial`), no emite `mapa:actualizar` y no arranca el emisor de ETA.

> El viaje se inicia con el botón **Iniciar viaje** (`POST /api/viajes/:id/iniciar`). El flujo
> correcto del mobile es: botón → `200` → recién ahí arrancar el GPS.

Si el viaje ya está `FINALIZADO` o `CANCELADO`, el ping se ignora silenciosamente (sin error).

**Errores (evento `error`):**

A diferencia del resto de los eventos de negocio, los errores de `conductor:ubicacion` se
emiten con la forma `{ "error": "..." }` (no `{ "mensaje": "..." }`):

| Payload del evento `error` | Causa |
|----------------------------|-------|
| `{ "error": "Solo conductores pueden enviar GPS" }` | El usuario no tiene rol `CONDUCTOR` |
| `{ "error": "Datos GPS invalidos" }` | Falta un campo o `lat`/`lng`/`timestamp` no es numérico |
| `{ "error": "Coordenadas fuera de rango" }` | `lat`/`lng` fuera del rango geográfico válido |
| `{ "error": "No autorizado para este viaje" }` | El conductor no es el asignado al viaje, o el viaje no existe |
| `{ "error": "El viaje no fue iniciado" }` | El viaje está en `CONDUCTOR_ASIGNADO` o `BUSCANDO_CONDUCTOR`: falta pulsar **Iniciar viaje** (`POST /api/viajes/:id/iniciar`). El ping se descarta sin efectos |
| `{ "error": "Error interno al procesar ubicacion" }` | Error inesperado del servidor |

**Efectos secundarios en el servidor** (solo con el viaje ya iniciado):
- Guarda coordenada en Redis (historial de últimas 20)
- Acumula distancia y tiempo
- Arranca (si no estaba activo) el emisor periódico de ETA del viaje, que emite `eta:actualizar` cada 30 s al room
- Emite `mapa:actualizar`, y cada ~60 s emite `costo:actualizar`
- Si el viaje está en `EN_RUTA`: verifica desvíos (y recalcula la ruta si corresponde) y paradas sospechosas

---

### Evento: mapa:actualizar

**Dirección:** servidor → room del viaje  
**Quién lo recibe:** cliente y conductor conectados al room `viaje:{id_viaje}`; en un viaje de PyME, además, la sala de viajes de la PyME (`organizacion:{id}:viajes`: el dueño y los miembros con `VER_VIAJES`)  
**Cuándo:** cada vez que el conductor emite `conductor:ubicacion`

**Payload:**
```json
{
  "id_viaje": 42,
  "lat": -34.6037,
  "lng": -58.3816,
  "timestamp": 1746700000000,
  "velocidad_kmh": 47
}
```

**Cómo escucharlo:**
```js
socket.on('mapa:actualizar', (data) => {
  // actualizar marcador del conductor en el mapa
  console.log(`Conductor en ${data.lat}, ${data.lng} — ${data.velocidad_kmh} km/h`);
});
```

---

### Evento: costo:actualizar

> **Precio v2:** el cálculo es el mismo que `costo-acumulado` (se borró la fórmula inline que en
> MIXTO cobraba tiempo total + distancia total) y suma `version_precio`. En un viaje v2 el
> `desglose` es el v2 (sin `es_hora_pico`). En un **viaje de PyME** se emite **solo** a la sala
> de viajes de la PyME (`organizacion:{id}:viajes`). Ver [Precio v2](#precio-v2).

**Dirección:** servidor → room del viaje  
**Quién lo recibe:** cliente y conductor conectados al room  
**Cuándo:** aproximadamente una vez por minuto (cuando `timestamp % 60000 < 16000`)

`id_viaje` se sumó en el Paso 2: la sala de una PyME recibe el tracking de **varios** viajes. Lo
mismo vale para `eta:actualizar`, `alerta:desvio`, `alerta:parada` y `ruta:recalculada`, que ya lo
traían.

**Payload:**
```json
{
  "id_viaje": 42,
  "precio_acumulado": 1750,
  "desglose": {
    "precio_por_tiempo": 1750,
    "precio_por_distancia": null,
    "tiempo_horas": 0.5,
    "distancia_km": 8.2,
    "tarifa_hora": 3500,
    "tarifa_km": null,
    "es_hora_pico": false
  }
}
```

**Cómo escucharlo:**
```js
socket.on('costo:actualizar', (data) => {
  // actualizar el medidor de costo en la pantalla del cliente
  console.log('Costo acumulado:', data.precio_acumulado);
});
```

---

### Evento: alerta:desvio

**Dirección:** servidor → room del viaje  
**Quién lo recibe:** cliente y conductor  
**Cuándo:** cuando el conductor se aleja más de `DESVIO_UMBRAL_METROS` (default 300 m) de la ruta trazada  
**Solo aplica:** viajes en estado `EN_RUTA`

**Payload:**
```json
{
  "id_viaje": 42,
  "distancia_metros": 450,
  "mensaje": "El conductor se desvio 450m de la ruta"
}
```

**Cómo escucharlo:**
```js
socket.on('alerta:desvio', (data) => {
  // mostrar alerta al cliente
  console.log(data.mensaje);
});
```

---

### Evento: alerta:parada

**Dirección:** servidor → room del viaje  
**Quién lo recibe:** cliente y conductor  
**Cuándo:** cuando el conductor lleva más de `PARADA_SOSPECHOSA_MINUTOS` (default 5 min) detenido
fuera de las paradas del viaje  
**Solo aplica:** viajes en estado `EN_RUTA`, zonas `CABA` y `MIXTO`

**Payload:**
```json
{
  "id_viaje": 42,
  "minutos_detenido": 7,
  "mensaje": "El conductor lleva 7 minutos detenido"
}
```

**Cómo escucharlo:**
```js
socket.on('alerta:parada', (data) => {
  // mostrar alerta al cliente
  console.log(data.mensaje);
});
```

---

### Evento: eta:actualizar

> **Viaje de PyME (desde el 27-11-2026):** además de a la sala de viajes de la PyME, `eta:actualizar`,
> `alerta:desvio` y `ruta:recalculada` le llegan al **chofer** por su sala personal (`usuario:{id}`). El
> payload es el mismo.

**Dirección:** servidor → room del viaje  
**Quién lo recibe:** cliente y conductor  
**Cuándo:** cada `ETA_EMISION_SEGUNDOS` (default 30 s) mientras el viaje tiene GPS activo
(estados `EN_CAMINO_A_ORIGEN` … `EN_RUTA`). El emisor arranca con el primer ping GPS —que solo
se acepta con el viaje ya iniciado— y se detiene al finalizar o cancelar el viaje.

Además, el emisor tiene un **watchdog de inactividad**: si el viaje deja de recibir pings GPS
durante más de `ETA_EMISOR_IDLE_SEGUNDOS` (default 300 s), el emisor se auto-detiene y dejan de
llegar `eta:actualizar`. Cubre viajes que nunca finalizan formalmente (el conductor abandona,
cierra la app, etc.) para no dejar un timer huérfano emitiendo al room para siempre. El emisor
vuelve a arrancar solo en cuanto llega un nuevo ping GPS válido.

El ETA hacia la próxima parada **pendiente** se calcula con Google Maps Directions API
(con tráfico). Para no consumir la API en cada emisión, el servidor recalcula con la API
sólo cada `ETA_RECALCULO_SEGUNDOS` (default 360 s), cuando cambia la próxima parada (al
confirmar una parada) o cuando se recalcula la ruta por desvío. **Entre recalculos, el valor
emitido es un countdown local del servidor** (último ETA de la API menos el tiempo
transcurrido). El countdown nunca baja de 0; si llega a 0 se fuerza un recálculo con la API.

**Payload:**
```json
{
  "id_viaje": 42,
  "proxima_parada_id": 18,
  "segundos_restantes": 1827,
  "minutos_restantes": 31
}
```

- `segundos_restantes`: entero, nunca negativo.
- `minutos_restantes`: `Math.ceil(segundos_restantes / 60)`, listo para mostrar.
- `proxima_parada_id`: id de la parada pendiente de menor orden hacia la que se mide el ETA.

**Cómo escucharlo:**
```js
socket.on('eta:actualizar', (data) => {
  // actualizar el contador de "llega en X min" en la UI
  console.log(`Llega en ~${data.minutos_restantes} min`);
});
```

---

### Evento: ruta:recalculada

**Dirección:** servidor → room del viaje  
**Quién lo recibe:** cliente y conductor  
**Cuándo:** cuando el conductor se desvía de la ruta en **2 pings GPS consecutivos** (cada uno
a más de `DESVIO_UMBRAL_METROS`, default 300 m) y además pasó el cooldown de
`RUTA_RECALCULO_COOLDOWN_SEGUNDOS` (default 120 s) desde el último recálculo.  
**Solo aplica:** viajes en estado `EN_RUTA`

Un único ping desviado sólo emite `alerta:desvio` (puede ser ruido GPS). Al segundo ping
consecutivo desviado, si pasó el cooldown, el servidor recalcula la ruta con Google Maps
Directions API desde la posición actual del conductor hasta la última parada pendiente
(las paradas pendientes intermedias se pasan como waypoints en orden), reemplaza la ruta
guardada y fuerza un recálculo de ETA inmediato (llega un `eta:actualizar` nuevo justo
después). Si el desvío persiste pero no pasó el cooldown, sólo se emite `alerta:desvio`.

`nueva_ruta` **reemplaza a la `ruta_planeada`** original del viaje (la que llegó al crear el
viaje, al asignar conductor y en `GET /api/viajes/:id`): es el mismo formato y representa lo
mismo — la ruta vigente que el front dibuja en el mapa —, sólo que recalculada desde la
posición actual del conductor. El front debe descartar la ruta anterior y quedarse con esta.

**Payload:**
```json
{
  "id_viaje": 42,
  "nueva_ruta": [[-58.4066, -34.6287], [-58.4050, -34.6270], "..."],
  "proxima_parada_id": 18,
  "motivo": "desvio"
}
```

- `nueva_ruta`: array de puntos `[lng, lat]` de la ruta recalculada (ver
  [Formato de ruta](#formato-de-ruta)). El front debe **redibujar la ruta del mapa** con este
  array, reemplazando la `ruta_planeada` anterior.
- `proxima_parada_id`: id de la parada pendiente de menor orden (destino inmediato).
- `motivo`: `"desvio"`.

**Cómo escucharlo:**
```js
socket.on('ruta:recalculada', (data) => {
  // redibujar la polilínea de la ruta en el mapa
  mapa.setRuta(data.nueva_ruta);
});
```

---

### Evento: viaje:estado_cambiado

**Dirección:** servidor → room del viaje  
**Quién lo recibe:** cliente y conductor  
**Cuándo:** cambio manual de estado via `PATCH /:id/estado`

> El paso `CONDUCTOR_ASIGNADO → EN_CAMINO_A_ORIGEN` **no** emite este evento: lo dispara el
> botón **Iniciar viaje** (`POST /api/viajes/:id/iniciar`), que emite `viaje:iniciado` al room
> personal del cliente.

**Payload:**
```json
{
  "id_viaje": 42,
  "estado_anterior": "EN_CAMINO_A_ORIGEN",
  "estado_nuevo": "CARGANDO"
}
```

Estados posibles del viaje (flujo completo):

| Estado | Descripción |
|--------|-------------|
| `BUSCANDO_CONDUCTOR` | Viaje creado, esperando que un conductor acepte |
| `CONDUCTOR_ASIGNADO` | Conductor aceptó, aún no se movió |
| `EN_CAMINO_A_ORIGEN` | El conductor pulsó **Iniciar viaje** (`POST /api/viajes/:id/iniciar`) |
| `EN_RUTA` | En curso — activar algoritmos de desvío y parada |
| `CARGANDO` | Detenido cargando mercadería (manual via endpoint) |
| `DESCARGANDO` | Detenido descargando mercadería (manual via endpoint) |
| `FINALIZADO` | Viaje completado |
| `CANCELADO` | Viaje cancelado |

**Cómo escucharlo:**
```js
socket.on('viaje:estado_cambiado', (data) => {
  console.log(`Viaje ${data.id_viaje}: ${data.estado_anterior} → ${data.estado_nuevo}`);
});
```

---

---

## /conductores — Vehículos de conductores independientes

> **Condiciones del vehículo = solo marketplace.** `condiciones` es **opcional** al registrar un vehículo
> (un vehículo sin condiciones es válido) y se sigue devolviendo: es un dato del vehículo. Lo usa la
> elegibilidad del marketplace (dormido). El viaje de PyME **no** las lee ni las valida en ningún lado
> (pedido del front 20-10-2026): el chofer confirma con cualquier vehículo propio.

### POST /api/conductores/mis-vehiculos

Registra un vehículo propio del conductor autenticado.

**Rol requerido:** `CONDUCTOR`

**Headers requeridos:**
```
Authorization: Bearer <firebase-id-token>
```

**Body:**
```json
{
  "patente": "string 6-8 caracteres (requerido)",
  "marca": "string (requerido)",
  "modelo": "string (requerido)",
  "anio": "number entero entre 1990 y año actual (requerido)",
  "color": "string (requerido)",
  "tipo_vehiculo": "string (requerido)",
  "condiciones": ["FRAGIL", "REFRIGERADO"]
}
```

- `condiciones`: opcional, default `[]`. Valores válidos: `FRAGIL`, `REFRIGERADO`, `CARGA_PESADA`, `PELIGROSO`, `VOLUMINOSO`

**Respuesta exitosa — 201:**
```json
{
  "id_vehiculo": 10,
  "id_empresa": null,
  "id_conductor": 3,
  "patente": "ABC123",
  "marca": "Ford",
  "modelo": "Transit",
  "anio": 2022,
  "color": "Blanco",
  "tipo_vehiculo": "furgon",
  "condiciones": [
    { "id_condicion": 5, "id_vehiculo": 10, "condicion": "FRAGIL" },
    { "id_condicion": 6, "id_vehiculo": 10, "condicion": "REFRIGERADO" }
  ]
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "mensaje de validación" }` | Campo faltante o inválido |
| 400 | `{ "error": "El usuario no tiene perfil de conductor" }` | Sin registro de conductor |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CONDUCTOR |
| 409 | `{ "error": "La patente ya esta registrada" }` | Patente duplicada |

---

### GET /api/conductores/mis-vehiculos

Devuelve todos los vehículos propios del conductor autenticado.

**Rol requerido:** `CONDUCTOR`

**Headers requeridos:**
```
Authorization: Bearer <firebase-id-token>
```

**Respuesta exitosa — 200:**
```json
[
  {
    "id_vehiculo": 10,
    "id_empresa": null,
    "id_conductor": 3,
    "patente": "ABC123",
    "marca": "Ford",
    "modelo": "Transit",
    "anio": 2022,
    "color": "Blanco",
    "tipo_vehiculo": "furgon",
    "condiciones": [
      { "id_condicion": 5, "id_vehiculo": 10, "condicion": "FRAGIL" }
    ]
  }
]
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "El usuario no tiene perfil de conductor" }` | Sin registro de conductor |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CONDUCTOR |

---

### PUT /api/conductores/mis-vehiculos/:id

Actualiza los datos de un vehículo propio del conductor. Solo se actualizan los campos presentes.

**Rol requerido:** `CONDUCTOR`

**Headers requeridos:**
```
Authorization: Bearer <firebase-id-token>
```

**Body (todos opcionales):**
```json
{
  "marca": "string",
  "modelo": "string",
  "anio": 2023,
  "color": "Negro",
  "tipo_vehiculo": "camion"
}
```

**Respuesta exitosa — 200:**
```json
{
  "id_vehiculo": 10,
  "id_empresa": null,
  "id_conductor": 3,
  "patente": "ABC123",
  "marca": "Ford",
  "modelo": "Transit",
  "anio": 2023,
  "color": "Negro",
  "tipo_vehiculo": "camion",
  "condiciones": []
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "mensaje de validación" }` | Valor de campo inválido |
| 400 | `{ "error": "El usuario no tiene perfil de conductor" }` | Sin registro de conductor |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CONDUCTOR |
| 403 | `{ "error": "Este vehiculo no te pertenece" }` | El vehículo pertenece a otro conductor |
| 400 | `{ "error": "id de vehiculo invalido" }` | `:id` no numérico o fuera de rango (antes daba 500, p. ej. `/mis-vehiculos/undefined`) |
| 404 | `{ "error": "Vehiculo no encontrado" }` | No existe vehículo con ese id |

---

### DELETE /api/conductores/mis-vehiculos/:id

Elimina un vehículo propio del conductor. No se puede eliminar si está en un viaje activo.

**Rol requerido:** `CONDUCTOR`

**Headers requeridos:**
```
Authorization: Bearer <firebase-id-token>
```

**Respuesta exitosa — 200:**
```json
{
  "mensaje": "Vehiculo eliminado"
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "El usuario no tiene perfil de conductor" }` | Sin registro de conductor |
| 400 | `{ "error": "No se puede eliminar un vehiculo en uso" }` | El vehículo está en un viaje activo |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CONDUCTOR |
| 403 | `{ "error": "Este vehiculo no te pertenece" }` | El vehículo pertenece a otro conductor |
| 400 | `{ "error": "id de vehiculo invalido" }` | `:id` no numérico o fuera de rango (antes daba 500, p. ej. `/mis-vehiculos/undefined`) |
| 404 | `{ "error": "Vehiculo no encontrado" }` | No existe vehículo con ese id |

---

### POST /api/conductores/mis-vehiculos/:id/condiciones/:condicion

Agrega una condición a un vehículo propio del conductor.

**Rol requerido:** `CONDUCTOR`

**Headers requeridos:**
```
Authorization: Bearer <firebase-id-token>
```

- `:condicion`: uno de `FRAGIL`, `REFRIGERADO`, `CARGA_PESADA`, `PELIGROSO`, `VOLUMINOSO`

**Respuesta exitosa — 201:**
```json
{
  "id_vehiculo": 10,
  "id_empresa": null,
  "id_conductor": 3,
  "patente": "ABC123",
  "marca": "Ford",
  "modelo": "Transit",
  "anio": 2022,
  "color": "Blanco",
  "tipo_vehiculo": "furgon",
  "condiciones": [
    { "id_condicion": 7, "id_vehiculo": 10, "condicion": "FRAGIL" }
  ]
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "Condicion invalida" }` | Valor de condición no reconocido |
| 400 | `{ "error": "El usuario no tiene perfil de conductor" }` | Sin registro de conductor |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CONDUCTOR |
| 403 | `{ "error": "Este vehiculo no te pertenece" }` | El vehículo pertenece a otro conductor |
| 400 | `{ "error": "id de vehiculo invalido" }` | `:id` no numérico o fuera de rango (antes daba 500, p. ej. `/mis-vehiculos/undefined`) |
| 404 | `{ "error": "Vehiculo no encontrado" }` | No existe vehículo con ese id |
| 409 | `{ "error": "El vehiculo ya tiene esa condicion" }` | Condición duplicada |

---

### DELETE /api/conductores/mis-vehiculos/:id/condiciones/:condicion

Elimina una condición de un vehículo propio del conductor.

**Rol requerido:** `CONDUCTOR`

**Headers requeridos:**
```
Authorization: Bearer <firebase-id-token>
```

- `:condicion`: uno de `FRAGIL`, `REFRIGERADO`, `CARGA_PESADA`, `PELIGROSO`, `VOLUMINOSO`

**Respuesta exitosa — 200:**
```json
{
  "id_vehiculo": 10,
  "id_empresa": null,
  "id_conductor": 3,
  "patente": "ABC123",
  "marca": "Ford",
  "modelo": "Transit",
  "anio": 2022,
  "color": "Blanco",
  "tipo_vehiculo": "furgon",
  "condiciones": []
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "Condicion invalida" }` | Valor de condición no reconocido |
| 400 | `{ "error": "El usuario no tiene perfil de conductor" }` | Sin registro de conductor |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CONDUCTOR |
| 403 | `{ "error": "Este vehiculo no te pertenece" }` | El vehículo pertenece a otro conductor |
| 400 | `{ "error": "id de vehiculo invalido" }` | `:id` no numérico o fuera de rango (antes daba 500, p. ej. `/mis-vehiculos/undefined`) |
| 404 | `{ "error": "Vehiculo no encontrado" }` | No existe vehículo con ese id |

---

---

## Fase 5 — Confirmación, cierre y remito


### POST /api/viajes/:id/confirmar-parada

> **Viajes de PyME (ciclo por parada, Paso 3):** confirmar es **llegar a la siguiente parada**. Solo en
> `EN_RUTA`, solo la siguiente en orden, y pasa a `DESCARGANDO` (guarda `llegada_real` y el manejo real
> del tramo). **Confirmar la última ya no finaliza:** lo hace [`salir`](#post-apichoferesviajesidsalir).
> La parada 1 queda confirmada al iniciar. Orden de validaciones: viaje `404` → chofer `403` →
> **viaje cerrado por la empresa o automáticamente `409`** (Tarea 5) → parada ajena `400` → ya confirmada
> `400` → estado `400` → **no es la siguiente `400`** → distancia `400`.
> Respuesta real:
> ```json
> {"confirmada": true, "viaje_finalizado": false, "id_viaje": 883, "id_parada": 1788, "estado": "DESCARGANDO", "llegada_real": "2026-10-09T21:36:22.624Z"}
> ```
> Errores nuevos (reales): `400 {"error": "Todavia estas en una parada: toca \"Salir\" antes de confirmar la siguiente"}` (está en una parada:
> primero "Salir") y `400 {"error": "Primero tenes que confirmar la parada 2"}` (salteó una).
> Lo que sigue describe el ciclo del marketplace, sin cambios.

> **Compartido por los dos ciclos.** Un viaje de PyME confirma sus paradas acá, igual que uno del
> marketplace. Si al confirmar la última parada el viaje ya no está en `EN_RUTA`/`DESCARGANDO` (p. ej.
> la PyME lo canceló en ese instante), responde `409 { "error": "El viaje cambio de estado y no se
> pudo cerrar" }` y el viaje no se finaliza.


El conductor llega a una parada, toca "confirmar" en su app y el backend valida
que su posición GPS esté **dentro de `RADIO_CONFIRMACION_METROS` de esa parada**.
Si era la última parada pendiente, cierra el viaje automáticamente.

> **Cambio de contrato (reemplazo del QR).** Antes el conductor escaneaba un QR
> firmado que el cliente mostraba en pantalla. Ese flujo ya no existe: se eliminó
> `GET /api/viajes/:id/qr-paradas` y el campo `qr_firmado` del body. El
> `id_parada` ahora se toma de las paradas que ya devuelve
> [`GET /api/viajes/:id`](#get-apiviajesid).


**Rol requerido:** `CONDUCTOR` (debe ser el conductor asignado al viaje)


**Body:**
```json
{
  "id_parada": 1,
  "lat": -34.6037,
  "lng": -58.3816
}
```


- `id_parada`: entero positivo. Sale de `paradas[].id_parada` del detalle del viaje.
- `lat`, `lng`: coordenada GPS actual del conductor al momento de confirmar.


**Validaciones en orden.** El orden importa: define qué error ve el conductor
cuando falla más de una condición a la vez.

| # | Condición | Si falla |
|---|-----------|----------|
| 1 | El viaje existe | `404 Viaje no encontrado` |
| 2 | El conductor autenticado es el asignado al viaje | `403 No sos el conductor de este viaje` |
| 3 | La parada pertenece a ese viaje | `400 La parada no pertenece a este viaje` |
| 4 | La parada no está confirmada todavía (`fecha_entrega` en `null`) | `400 La parada ya fue confirmada` |
| 5 | El viaje está en `EN_RUTA` o `DESCARGANDO` | `400 El viaje debe estar en estado EN_RUTA o DESCARGANDO` |
| 6 | `distancia((lat,lng), parada) <= RADIO_CONFIRMACION_METROS` | `400 Estas a Xm de la parada. Debes estar a menos de Ym` |

La distancia se mide con `turf.distance` en metros, la misma función que usan el
tracking GPS y el detector de desvíos.

**El orden de confirmación entre paradas NO se valida:** se puede confirmar la
parada de `orden` 2 antes que la de `orden` 1. Es el comportamiento que ya existía
con el QR. Por eso `duracion_real` toma el **máximo** de las `fecha_entrega` y no
la parada de mayor `orden` — ver [`GET /api/viajes/mis-viajes`](#get-apiviajesmis-viajes).


**Respuesta exitosa — 200 (parada confirmada, quedan pendientes):**
```json
{
  "confirmada": true,
  "viaje_finalizado": false
}
```


**Respuesta exitosa — 200 (última parada → viaje cerrado):**
```json
{
  "confirmada": true,
  "viaje_finalizado": true,
  "precio_real": 1750.00,
  "remito_url": "https://pub.r2.example.com/remitos/42.pdf"
}
```


**Efectos secundarios al cerrar el viaje:**
- La parada queda en estado `ENTREGADO` con `fecha_entrega = now()`
- El viaje pasa a estado `FINALIZADO` con `precio_real` calculado
- Se genera el remito PDF y se sube a Cloudflare R2
- Se emite el evento WebSocket `viaje:finalizado` al room del viaje
- Se eliminan todas las keys GPS de Redis

Si quedan paradas pendientes no se cierra nada: solo se recalcula el ETA hacia la
próxima parada (evento `eta:actualizar`).


**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "La parada no pertenece a este viaje" }` | El `id_parada` es de otro viaje (o no existe) |
| 400 | `{ "error": "La parada ya fue confirmada" }` | La parada ya tiene `fecha_entrega` |
| 400 | `{ "error": "El viaje debe estar en estado EN_RUTA o DESCARGANDO" }` | Estado incorrecto |
| 400 | `{ "error": "Estas a Xm de la parada. Debes estar a menos de 50m" }` | Demasiado lejos de la parada |
| 400 | `{ "error": "<mensaje de Zod>" }` | Body inválido (falta `id_parada`, `lat`/`lng` no numéricos, etc.) |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CONDUCTOR |
| 403 | `{ "error": "No sos el conductor de este viaje" }` | Conductor diferente al asignado |
| 404 | `{ "error": "Viaje no encontrado" }` | No existe viaje con ese id |

`id_parada` de otro viaje devuelve **400, no 404**: el recurso de la URL (el viaje)
sí existe, y la parada puede existir perfectamente — lo que está mal es la
combinación. La respuesta es la misma exista o no la parada, para no filtrar qué
ids de parada existen en viajes ajenos.


<a id="radio-de-confirmacion"></a>
#### Radio de confirmación

`RADIO_CONFIRMACION_METROS` — variable de entorno, **default 50** en código si no
está seteada. Antes de reemplazar el QR el radio estaba fijo en 200 m; se bajó
porque con el QR la proximidad era un control secundario (el token firmado ya
probaba la presencia) y ahora es **el único** control.

Es configurable sin redeploy porque 50 m es agresivo para GPS urbano entre
edificios altos: si en producción aparecen rechazos de conductores que sí están
en la parada, se sube la variable.


---


### WebSocket — Evento: viaje:finalizado

> **Precio v2:** en un **viaje de PyME** el payload con precio va **solo** a la sala de la PyME y
> suma `version_precio` y `precio_pagado_pendiente: true` (en v2 el `desglose` es el v2); el chofer
> lo recibe **sin** `precio_real` ni `desglose`. Ver [Precio v2](#precio-v2).

> **Paso 3:** suma `estimado`, `real` y `paradas` (los tiempos de cada parada). Ver el payload real en
> [eventos del viaje interno](#websocket--eventos-del-viaje-interno).


**Dirección:** servidor → room del viaje  
**Quién lo recibe:** cliente y conductor conectados al room `viaje:{id_viaje}`  
**Cuándo:** cuando se confirma la última parada via `POST /api/viajes/:id/confirmar-parada`


**Payload:**
```json
{
  "id_viaje": 42,
  "precio_real": 1750.00,
  "desglose": {
    "precio_por_tiempo": 1750.00,
    "precio_por_distancia": null,
    "tiempo_horas": 0.5,
    "distancia_km": 8.2,
    "tiempo_capital": 0.5,
    "distancia_provincia": null,
    "tarifa_hora": 3500,
    "tarifa_km": null
  },
  "remito_url": "https://pub.r2.example.com/remitos/42.pdf",
  "duracion_real": 38,
  "duracion_carga": 12,
  "duracion_descarga": 7,
  "duracion_aproximacion_origen": 21,
  "puntualidad_inicio": "A_TIEMPO"
}
```

- Las cinco métricas del final son las mismas que devuelven los endpoints de lectura —
  ver [Duraciones por etapa](#duraciones-por-etapa-y-el-tiempo-de-peón) y
  [Puntualidad y llegada al origen](#puntualidad-y-llegada-al-origen). Van en **este mismo**
  evento (no hay uno nuevo): el cierre es el momento en que el cuadro completo existe entero.
  En minutos enteros, o `null` si la etapa no ocurrió.
- `tiempo_horas` / `distancia_km`: totales medidos por GPS durante el viaje.
- `tiempo_capital` / `distancia_provincia`: la parte de esos totales que **efectivamente se
  facturó**, y los dos valores que se persisten en el viaje al cerrarlo. `null` = no se cobra por
  ese concepto. En `MIXTO` van prorrateados por `fraccion_caba` — ver
  [Cómo se factura cada zona](#cómo-se-factura-cada-zona). El ejemplo de arriba es un viaje `CABA`
  (todo tiempo, nada de distancia).
- A diferencia del desglose de la estimación, este **no** incluye `fraccion_caba` ni
  `es_hora_pico`.


**Cómo escucharlo:**
```js
socket.on('viaje:finalizado', (data) => {
  console.log('Viaje finalizado. Precio real:', data.precio_real);
  console.log('Remito:', data.remito_url);
});
```


---


### POST /api/viajes/:id/calificacion

> **Dormido (Paso 2).** Con `CALIFICACIONES_HABILITADAS` en `false` (default) responde
> `404 { "error": "No encontrado" }`. Los viajes de PyME no se califican (`400 { "error": "Los viajes
> de PyME no se califican" }` con el flag prendido).


El cliente califica al conductor después de que el viaje finalizó.
Solo se permite una calificación por viaje.


**Rol requerido:** `CLIENTE` (debe ser el dueño del viaje)


**Body:**
```json
{
  "puntuacion": 5,
  "comentario": "Excelente servicio, muy puntual"
}
```


- `puntuacion`: entero entre 1 y 5 (requerido)
- `comentario`: string (opcional)


**Respuesta exitosa — 201:**
```json
{
  "id_calificacion": 7,
  "puntuacion": 5,
  "comentario": "Excelente servicio, muy puntual"
}
```


**Efecto secundario:** recalcula y actualiza `conductor.calificacion_promedio`
como el promedio de todos sus puntajes en DB.


**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "mensaje de validación" }` | Puntuación fuera de rango o tipo inválido |
| 400 | `{ "error": "Solo se puede calificar un viaje finalizado" }` | El viaje no está en estado FINALIZADO |
| 400 | `{ "error": "El viaje no tiene conductor asignado" }` | Sin conductor asignado |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol CLIENTE |
| 403 | `{ "error": "Sin acceso a este viaje" }` | El cliente no es el dueño del viaje |
| 404 | `{ "error": "Viaje no encontrado" }` | No existe viaje con ese id |
| 409 | `{ "error": "Este viaje ya tiene una calificacion" }` | Calificación duplicada |


---


### GET /api/viajes/:id/remito

> **Precio v2:** el PDF de un **viaje de PyME** cerrado desde este cambio (v1 o v2) **no lleva
> bloque de costo** (ni desglose ni TOTAL). El del marketplace no cambia. Ver [Precio v2](#precio-v2).


Devuelve la URL pública del remito PDF del viaje. Solo disponible para viajes en estado
`FINALIZADO` — en cualquier otro estado devuelve `400`.

**Quién puede llamarlo.** Misma regla de acceso que
[`GET /api/viajes/:id`](#get-apiviajesid) (helper `puedeVerViaje`) — se pasa por
cualquiera de estas tres vías, y cualquier otro usuario autenticado recibe `403`:

| Vía | Quién |
|-----|-------|
| Cliente dueño | El `CLIENTE` que creó el viaje |
| Conductor asignado | El `CONDUCTOR` de `viaje.id_conductor` |
| Gerente de la empresa dueña | El `GERENTE` de la empresa de `viaje.id_empresa` |

La tercera vía es nueva: antes este endpoint era solo `CLIENTE`/`CONDUCTOR` y el gerente
no podía descargar el remito de un viaje que hizo su propia empresa. Si el viaje **no** es
de una empresa (`id_empresa` en `null`, viaje de un conductor independiente), ningún
gerente pasa.

**No** aplica la vía de "gerente con flota elegible" que sí tiene el detalle: un viaje en
`BUSCANDO_CONDUCTOR` no tiene remito, y un gerente elegible que llame acá recibe `403`
(el chequeo de acceso corre **antes** que el de estado, así que es `403` y no `400`).

**Rol requerido:** Autenticado (`CLIENTE`, `CONDUCTOR` o `GERENTE`). No hay filtro de rol
a nivel de ruta: la validación real es la tabla de arriba.


**Respuesta exitosa — 200:**
```json
{
  "remito_url": "https://pub.r2.example.com/remitos/42.pdf"
}
```


El PDF incluye: datos del cliente y conductor, lista de paradas con fecha de entrega,
y desglose de costo (tiempo, distancia, tarifas, precio real).


**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "El remito solo esta disponible para viajes finalizados" }` | El usuario tiene acceso pero el viaje no está `FINALIZADO` |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Sin acceso a este viaje" }` | El usuario no es el cliente dueño, ni el conductor asignado, ni el gerente de la empresa dueña del viaje |
| 404 | `{ "error": "Viaje no encontrado" }` | No existe viaje con ese id |


---


### GET /api/viajes/:id — cambios en Fase 5


El endpoint ahora incluye el campo `calificacion` en la respuesta (si existe):

```json
{
  "id_viaje": 42,
  "estado": "FINALIZADO",
  "precio_real": 1750.00,
  "paradas": [...],
  "calificacion": {
    "id_calificacion": 7,
    "puntaje": 5,
    "comentario": "Excelente servicio",
    "fecha_hora": "2026-06-06T15:00:00.000Z"
  }
}
```

`calificacion` es `null` si el viaje aún no fue calificado.


---

## /admin — Panel de administración

Endpoints de solo lectura + cancelación para el rol `ADMIN`. Sirven para monitorear
la operación: listar e inspeccionar usuarios y viajes, ver estadísticas agregadas y
cancelar viajes.

**El registro de un admin no es público:** no existe endpoint de alta. Un admin se
crea con el script `scripts/crear-admin.js`, que lo da de alta en Firebase **y** en la
DB en una sola operación (con rollback en Firebase si falla la DB), leyendo las
variables `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NOMBRE`, `ADMIN_APELLIDO`,
`ADMIN_DNI` del entorno. Es idempotente.

**Autenticación:** todos los endpoints requieren `Authorization: Bearer <token>` de un
usuario con rol `ADMIN`. Sin token → `401`; con token de un rol distinto de ADMIN →
`403`.

Desde el 21-11-2026:
- **Revocación inmediata:** el token se verifica contra Firebase con `checkRevoked`. Un
  admin deshabilitado en Firebase, o con la sesión revocada, recibe `401 { "error": "Token
  invalido o expirado" }` en el acto (antes seguía entrando hasta que vencía el token, hasta 1 h).
- **Lista de admins permitidos (`ADMIN_PERMITIDOS`):** si la variable tiene valor (emails o
  `id_usuario` separados por comas), solo esos ADMIN entran; el resto recibe el mismo
  `403 { "error": "Acceso denegado" }`. Sin la variable, cualquier ADMIN (local y tests).

**Nota:** `POST /api/admin/viajes/:id/cancelar` es la **única** cancelación que puede
interrumpir un viaje en marcha (`EN_CAMINO_A_ORIGEN`, `CARGANDO`, `EN_RUTA`,
`DESCARGANDO`) — la cancelación por conductor y por cliente solo operan antes de que el
viaje arranque. Está pensada para debugging/operación en desarrollo.

---

### GET /api/admin/usuarios

Lista paginada de usuarios. Cada usuario trae sus campos públicos (sin `firebase_uid`)
más el registro asociado a su rol (`cliente` / `conductor` / `empresas_gerente`; los no
aplicables vienen `null` o `[]`).

**Rol requerido:** `ADMIN`

**Query params (opcionales):**
- `rol`: filtra por rol. Uno de `CLIENTE`, `CONDUCTOR`, `GERENTE`, `ADMIN`.
- `page`: número de página (default `1`).
- `limit`: tamaño de página (default `50`, se topa en `200`).

**Respuesta exitosa — 200:**
```json
{
  "total": 14,
  "page": 1,
  "limit": 50,
  "usuarios": [
    {
      "id_usuario": 3,
      "nombre": "Juan",
      "apellido": "Pérez",
      "dni": "12345678",
      "email": "juan@example.com",
      "telefono": "+5491112345678",
      "rol": "CLIENTE",
      "fecha_registro": "2026-05-09T12:00:00.000Z",
      "cliente": {
        "id_cliente": 3,
        "id_usuario": 3,
        "cuit": null,
        "nombre_empresa": null,
        "direccion_principal": null
      },
      "conductor": null,
      "empresas_gerente": []
    }
  ]
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "mensaje de validación" }` | `rol`, `page` o `limit` inválidos |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol ADMIN |

---

### GET /api/admin/usuarios/:id

Detalle de un usuario, con include **condicional según su rol**:
- `CLIENTE`: datos personales + `cliente` con su historial de viajes creados.
- `CONDUCTOR`: datos personales + `conductor` con `nro_licencia`,
  `licencia_vencimiento` (las dos pueden ser `null`: chofer sin licencia cargada, ver
  [registro-conductor](#post-apiauthregistro-conductor)), `calificacion_promedio`, `vehiculos` (propios + asignados vía
  empresa, en un array plano) y su historial de viajes aceptados.
- `GERENTE`: datos personales + `empresas` (empresa(s) asociada(s), sus conductores y
  vehículos). Puede venir vacío en el MVP.
- `ADMIN`: solo datos personales.

**Rol requerido:** `ADMIN`

**Respuesta exitosa — 200 (conductor):**
```json
{
  "id_usuario": 7,
  "nombre": "Carlos",
  "apellido": "López",
  "dni": "23456789",
  "email": "carlos@example.com",
  "telefono": "+5491187654321",
  "rol": "CONDUCTOR",
  "fecha_registro": "2026-05-01T00:00:00.000Z",
  "conductor": {
    "id_conductor": 4,
    "id_usuario": 7,
    "nro_licencia": "LIC001",
    "licencia_vencimiento": "2028-01-01T00:00:00.000Z",
    "calificacion_promedio": 4.8,
    "vehiculos": [
      {
        "id_vehiculo": 10,
        "patente": "FLT001",
        "marca": "Ford",
        "modelo": "Transit",
        "anio": 2020,
        "color": "Blanco",
        "tipo_vehiculo": "furgon",
        "condiciones": []
      }
    ],
    "vehiculos_propios": [ "..." ],
    "conductor_vehiculos": [ "..." ],
    "viajes": [
      { "id_viaje": 42, "estado": "FINALIZADO", "vencido": false, "precio_real": 1750, "creado_en": "2026-05-09T12:00:00.000Z" }
    ]
  }
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol ADMIN |
| 404 | `{ "error": "Usuario no encontrado" }` | No existe usuario con ese id |

---

### GET /api/admin/viajes

Lista paginada de viajes con filtros. Cada viaje trae sus datos básicos + `cliente`,
+ `conductor` (si está asignado) + `_count.paradas`.

**Rol requerido:** `ADMIN`

**Query params (opcionales):**
- `estado`: cualquier `EstadoViaje` (`BUSCANDO_CONDUCTOR` … `CANCELADO`).
- `cantidad_paradas`: número exacto de paradas del viaje.
- `zona`: `CABA` | `PROVINCIA` | `MIXTO`.
- `desde`: fecha ISO (inclusive), filtra por `creado_en`.
- `hasta`: fecha ISO (inclusive), filtra por `creado_en`.
- `page` (default `1`), `limit` (default `50`, máx `200`).

**Respuesta exitosa — 200:**
```json
{
  "total": 74,
  "page": 1,
  "limit": 50,
  "viajes": [
    {
      "id_viaje": 42,
      "zona": "CABA",
      "estado": "BUSCANDO_CONDUCTOR",
      "vencido": false,
      "precio_estimado": 2500,
      "precio_real": null,
      "fecha_programada": "2026-07-01T10:00:00.000Z",
      "creado_en": "2026-05-09T12:00:00.000Z",
      "cliente": {
        "usuario": { "nombre": "Juan", "apellido": "Pérez", "email": "juan@example.com" }
      },
      "conductor": null,
      "_count": { "paradas": 2 }
    }
  ]
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "mensaje de validación" }` | Algún filtro inválido (`estado`, `zona`, `cantidad_paradas`, `desde`, `hasta`, `page`, `limit`) |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol ADMIN |

---

### GET /api/admin/viajes/:id

Detalle completo de un viaje: paradas, cliente completo, conductor completo (si existe),
vehículo, precios (`precio_estimado` / `precio_real`), `fee` calculado sobre el precio
real (`precio_real * FEE_PORCENTAJE / 100`, `null` si aún no hay precio), `remito_url`
(solo si el viaje está `FINALIZADO`, si no `null`), `calificacion` (si existe),
`motivo_cancelacion` y `cancelado_por_admin` (si fue cancelado por un admin).

**Rol requerido:** `ADMIN`

**Respuesta exitosa — 200:**
```json
{
  "id_viaje": 42,
  "zona": "CABA",
  "estado": "FINALIZADO",
  "vencido": false,
  "precio_estimado": 2500,
  "precio_real": 1750,
  "fee": 175,
  "remito_url": "https://pub.r2.example.com/remitos/42.pdf",
  "motivo_cancelacion": null,
  "cancelado_por_admin_id": null,
  "cancelado_por_admin": null,
  "fecha_programada": "2026-07-01T10:00:00.000Z",
  "creado_en": "2026-05-09T12:00:00.000Z",
  "paradas": [
    { "orden": 1, "direccion": "Plaza de Mayo, CABA", "estado": "ENTREGADO", "fecha_entrega": "2026-05-09T13:00:00.000Z" }
  ],
  "condiciones_req": [],
  "cliente": { "id_cliente": 3, "usuario": { "nombre": "Juan", "apellido": "Pérez", "email": "juan@example.com" } },
  "conductor": { "id_conductor": 4, "calificacion_promedio": 4.8, "usuario": { "nombre": "Carlos", "apellido": "López" } },
  "vehiculo": { "id_vehiculo": 10, "patente": "FLT001", "marca": "Ford", "modelo": "Transit" },
  "calificacion": { "puntaje": 5, "comentario": "Excelente", "fecha_hora": "2026-05-09T13:05:00.000Z" }
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol ADMIN |
| 404 | `{ "error": "Viaje no encontrado" }` | No existe viaje con ese id |

---

### GET /api/admin/estadisticas

Devuelve, en un solo request, todas las métricas agregadas (calculadas con queries
agregadas en la DB, no en memoria). Los montos de `plata` cuentan **solo viajes
`FINALIZADO`** — los `CANCELADO` no suman plata para nadie. El fee usa la variable de
entorno `FEE_PORCENTAJE` (entero, default `10`).

**Rol requerido:** `ADMIN`

**Respuesta exitosa — 200:**
```json
{
  "usuarios": {
    "total": 14,
    "por_rol": { "CLIENTE": 6, "CONDUCTOR": 6, "GERENTE": 1, "ADMIN": 1 },
    "registrados_ultimo_mes": 14,
    "registrados_por_dia_ultimos_30_dias": [
      { "fecha": "2026-06-28", "cantidad": 9 },
      { "fecha": "2026-06-29", "cantidad": 5 }
    ]
  },
  "viajes": {
    "total": 74,
    "por_estado": {
      "BUSCANDO_CONDUCTOR": 32, "CONDUCTOR_ASIGNADO": 0, "EN_CAMINO_A_ORIGEN": 1,
      "CARGANDO": 0, "EN_RUTA": 0, "DESCARGANDO": 0, "FINALIZADO": 5, "CANCELADO": 36
    },
    "por_dia_ultimos_30_dias": [
      { "fecha": "2026-06-29", "cantidad_creados": 74, "cantidad_finalizados": 5 }
    ]
  },
  "plata": {
    "total_precio_real_finalizados": 63.33,
    "total_fee_app": 6.333,
    "total_neto_conductores": 56.997,
    "top_conductores_por_ganancia": [
      { "id_conductor": 4, "nombre": "Carlos", "apellido": "López", "total_ganado": 63.33, "cantidad_viajes": 5 }
    ],
    "top_clientes_por_gasto": [
      { "id_cliente": 3, "nombre": "Juan", "apellido": "Pérez", "total_gastado": 63.33, "cantidad_viajes": 5 }
    ]
  }
}
```

- `total_fee_app` = `total_precio_real_finalizados * FEE_PORCENTAJE / 100`.
- `total_neto_conductores` = `total_precio_real_finalizados - total_fee_app`.
  (Se cumple `total_fee_app + total_neto_conductores == total_precio_real_finalizados`.)
- `top_conductores_por_ganancia` / `top_clientes_por_gasto`: top 10 por suma de
  `precio_real` sobre viajes finalizados, orden descendente.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol ADMIN |

---

### POST /api/admin/viajes/:id/cancelar

Cancela un viaje en cualquier estado **excepto** `FINALIZADO` y `CANCELADO`. El viaje pasa
a `CANCELADO` (terminal), se guarda el `motivo_cancelacion` y el admin que lo canceló
(`cancelado_por_admin_id`). Se **preservan** `id_conductor`/`id_vehiculo` y las paradas
ya `ENTREGADO` (historial). Si el viaje tenía (o tuvo) tracking activo —
`CONDUCTOR_ASIGNADO` en adelante— se detiene el emisor de ETA y se limpian todas las keys
`gps:{id_viaje}:*` de Redis (helper `limpiarViajeActivo`).

**Rol requerido:** `ADMIN`

**Body (opcional):**
```json
{ "motivo": "Cancelado por soporte: cliente reportó problema" }
```
- `motivo`: string opcional. Si se omite, se guarda `null`.

**Respuesta exitosa — 200:**
```json
{
  "mensaje": "Viaje cancelado por admin",
  "id_viaje": 42,
  "estado": "CANCELADO",
  "motivo": "Cancelado por soporte: cliente reportó problema"
}
```

**Comportamiento adicional:** emite el evento `viaje:cancelado_por_admin` al room del
viaje y al room personal del cliente (ver más abajo).

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "No se puede cancelar un viaje en estado FINALIZADO" }` | El viaje ya está finalizado |
| 400 | `{ "error": "No se puede cancelar un viaje en estado CANCELADO" }` | El viaje ya está cancelado |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol ADMIN |
| 404 | `{ "error": "Viaje no encontrado" }` | No existe viaje con ese id |

---

### GET /api/admin/organizaciones

Lista de PyMEs con su suscripción. Query: `estado` (`TRIAL` | `ACTIVA` | `SUSPENDIDA`), `q` (nombre o
CUIT), `page` (1), `limit` (50, máx 100). Respuesta:
`{ organizaciones: [{ id_organizacion, nombre, cuit, id_dueno, creado_en, miembros, choferes, viajes, suscripcion }], total, page, limit }`.
Solo lee (no suspende a las vencidas: eso pasa cuando la PyME usa la app).

### GET /api/admin/organizaciones/:id/suscripcion

`{ id_organizacion, nombre, suscripcion, historial: [{ accion, estado_antes, estado_despues, hasta_antes, hasta_despues, id_actor, nota, fecha }] }`
(últimas 50, la más nueva primero). 404 si no existe.

### PUT /api/admin/organizaciones/:id/suscripcion

```json
{ "estado": "TRIAL", "hasta": "2027-01-31", "nota": "piloto Flores" }
```
- `estado` `TRIAL`: `hasta` obligatorio y futuro (extiende o reinicia la prueba).
- `estado` `ACTIVA`: `hasta` opcional; sin `hasta` = sin vencimiento.
- `estado` `SUSPENDIDA`: motivo `ADMIN`.
- `hasta` `"AAAA-MM-DD"` = hasta el fin de ese día en Buenos Aires (también acepta un ISO completo).
- Reactivar limpia la suspensión. Respuesta: `{ id_organizacion, suscripcion }`.

| Status | Causa |
|--------|-------|
| 400 | estado desconocido, fecha inválida, TRIAL sin fecha o con fecha pasada |
| 404 | PyME no encontrada |
| 409 | Reactivar una PyME sin miembros activos (el dueño borró su cuenta) |

### POST /api/admin/viajes/:id/remito

Vuelve a generar y subir el remito de un viaje `FINALIZADO` (por si R2 falló al cerrarlo y también
los reintentos automáticos). Respuesta `{ id_viaje, remito_url }`. 409 si el viaje no está
`FINALIZADO`, 502 si R2 vuelve a fallar.

### WebSocket — Evento: viaje:cancelado_por_admin

**Dirección:** servidor → room del viaje **y** room personal del cliente
**Quién lo recibe:** el conductor asignado y el cliente conectados al room
`viaje:{id_viaje}`, y el cliente en su room personal `usuario:{id_usuario_cliente}`
**Cuándo:** cuando un admin ejecuta `POST /api/admin/viajes/:id/cancelar`

**Payload:**
```json
{
  "id_viaje": 42,
  "motivo": "Cancelado por soporte: cliente reportó problema",
  "estado": "CANCELADO"
}
```

`motivo` es `null` si el admin no envió uno.

**Cómo escucharlo:**
```js
socket.on('viaje:cancelado_por_admin', (data) => {
  // mostrar aviso: el viaje fue cancelado por un administrador
  console.log(`Viaje ${data.id_viaje} cancelado por admin. Motivo: ${data.motivo ?? '—'}`);
});
```

Es la única cancelación de viaje que emite evento por ahora (las cancelaciones por
conductor y por cliente no notifican por WebSocket — pendiente para el futuro).

---

<a id="estructura-jerarquica"></a>
## Estructura jerárquica — empresas, flota y afiliación

Modelo para empresas de logística. Roles:

- **CLIENTE**: crea viajes (sin cambios).
- **Conductor INDEPENDIENTE**: sin empresa, ve/acepta/coordina viajes con sus propios vehículos (sin cambios).
- **Conductor AFILIADO**: pertenece a 1 o N empresas. **Conserva su menú personal** (sigue viendo y aceptando viajes propios con sus vehículos) y **además** recibe asignaciones de sus gerentes (pestaña "asignados", ver `GET /api/viajes/asignados`).
- **GERENTE**: responsable de una empresa. Ve viajes disponibles, los reserva, asigna conductor + vehículo de su flota, registra vehículos, aprueba/desafilia conductores y ve el tracking de los viajes de su empresa.

Un GERENTE se registra con `POST /api/auth/registro-gerente` (crea gerente + su primera empresa con `codigo_afiliacion`) y puede crear más empresas con `POST /api/empresas`.

<a id="maquina-de-estados"></a>
### Máquina de estados del viaje

`PATCH /api/viajes/:id/estado` y todos los endpoints de esta sección validan las transiciones contra esta tabla. Cualquier transición no listada se rechaza con `400` (`Transicion invalida: no se puede pasar de <ESTADO> a <ESTADO>`).

| Desde | Hacia | Quién / trigger |
|-------|-------|-----------------|
| BUSCANDO_CONDUCTOR | CONDUCTOR_ASIGNADO | Conductor independiente acepta (atómico, socket) |
| BUSCANDO_CONDUCTOR | RESERVADO_POR_EMPRESA | Gerente reserva (atómico) |
| BUSCANDO_CONDUCTOR | CANCELADO | Cliente / admin |
| RESERVADO_POR_EMPRESA | CONDUCTOR_ASIGNADO | Gerente asigna conductor + vehículo |
| RESERVADO_POR_EMPRESA | BUSCANDO_CONDUCTOR | Timeout, gerente suelta (cancelar-reserva), o desafiliación |
| RESERVADO_POR_EMPRESA | CANCELADO | Cliente / admin |
| CONDUCTOR_ASIGNADO | EN_CAMINO_A_ORIGEN | Iniciar viaje (conductor o gerente) |
| CONDUCTOR_ASIGNADO | BUSCANDO_CONDUCTOR | Cancela conductor INDEPENDIENTE |
| CONDUCTOR_ASIGNADO | RESERVADO_POR_EMPRESA | Cancela conductor de EMPRESA |
| CONDUCTOR_ASIGNADO | CANCELADO | Cliente / admin |
| EN_CAMINO_A_ORIGEN | CARGANDO | Manual, PATCH /estado |
| CARGANDO | EN_RUTA | Manual, PATCH /estado |
| EN_RUTA | DESCARGANDO | Manual, PATCH /estado |
| DESCARGANDO | FINALIZADO | Confirmación de la última parada pendiente |
| cualquiera (no terminal) | CANCELADO | Admin |

---

### /empresas — gestión de empresas (rol GERENTE)

> **Dormido (Paso 2).** Con `MARKETPLACE_HABILITADO` en `false` (default) responde
> `404 { "error": "No encontrado" }`, con o sin token. El viaje nuevo es el de PyME: ver
> [Viaje interno](#viaje-interno--la-pyme-asigna-el-chofer-confirma-paso-2).

Todos requieren token + rol `GERENTE`. Los que operan sobre `:id` verifican que seas el gerente dueño (si no → `403 "No sos el gerente de esta empresa"`; inexistente → `404`).

**POST /api/empresas** — crea una empresa; el creador queda como gerente y se genera un `codigo_afiliacion` único.
Body: `{ "nombre": "string", "cuit": "11 dígitos" }`. → `201` con el objeto empresa (`id_empresa`, `codigo_afiliacion`, `activa: true`). `409` si el CUIT ya existe.

**GET /api/empresas/mias** — empresas donde soy gerente; cada una con `_count` de conductores vigentes, vehículos y viajes.

**GET /api/empresas/:id** — detalle + `calificacion_promedio` = promedio de las calificaciones de los conductores **ACTIVOS que ya tienen al menos una calificación propia** (los que no tienen no cuentan como 0; `null` si ninguno tiene) + `cantidad_conductores_activos`.

**POST /api/empresas/:id/regenerar-codigo** — nuevo `codigo_afiliacion`. → `200 { id_empresa, codigo_afiliacion }`.

**GET /api/empresas/:id/conductores** — conductores vigentes de la empresa (ACTIVO y PENDIENTE) con datos de usuario y `estado`.

**POST /api/empresas/:id/conductores/:idc/aprobar** — aprueba una solicitud PENDIENTE → ACTIVO (`:idc` = `id_conductor`). `409` si ya está ACTIVO; `404` si no hay solicitud.

**DELETE /api/empresas/:id/conductores/:idc** — desafilia un conductor (soft-delete). Reglas: viaje EN CURSO (`EN_CAMINO_A_ORIGEN..DESCARGANDO`) de esa empresa → `400`. Viajes `CONDUCTOR_ASIGNADO` sin iniciar → vuelven a `RESERVADO_POR_EMPRESA` + `viaje:requiere_reasignacion` (`motivo: "conductor_desafiliado"`).

**POST /api/empresas/:id/vehiculos** — registra un vehículo en la flota. Body: `{ patente (6-8), marca, modelo, anio, color, tipo_vehiculo, condiciones? }`. → `201` con `id_empresa`. `409` patente duplicada.

**GET /api/empresas/:id/vehiculos** — lista la flota (con condiciones).

**DELETE /api/empresas/:id/vehiculos/:idv** — da de baja un vehículo de flota. `400` si está en un viaje activo.

---

### GET /api/empresas/:id/viajes

Viajes de la empresa (activos e históricos), ordenados por `creado_en` descendente. Devuelve
**todos** los viajes con `id_empresa = :id`, es decir desde que un gerente reservó el viaje
(`RESERVADO_POR_EMPRESA`) en adelante, incluidos los `FINALIZADO` y `CANCELADO`.

**Rol requerido:** `GERENTE`, y tenés que ser el gerente dueño de `:id`.

**Respuesta exitosa — 200:** array de viajes. Ejemplo **completo** de un elemento — estos son
todos los campos que devuelve, sin recortar:

```json
[
  {
    "id_viaje": 407,
    "id_cliente": 30,
    "id_conductor": 47,
    "id_vehiculo": 60,
    "id_empresa": 54,
    "zona": "CABA",
    "tarifa_hora": 3500,
    "tarifa_km": null,
    "distancia_provincia": null,
    "tiempo_capital": null,
    "duracion_estimada_horas": 0.2483333333333333,
    "fecha_programada": "2026-08-14T01:32:04.298Z",
    "descripcion": null,
    "estado": "CONDUCTOR_ASIGNADO",
    "vencido": false,
    "fecha_inicio": null,
    "puntualidad_inicio": null,
    "fecha_reserva": "2026-08-13T23:32:06.136Z",
    "iniciado_por": null,
    "precio_estimado": 869.1666666666666,
    "precio_real": null,
    "creado_en": "2026-08-13T23:32:04.507Z",
    "motivo_cancelacion": null,
    "cancelado_por_admin_id": null,
    "paradas": [
      {
        "id_parada": 794,
        "id_viaje": 407,
        "orden": 1,
        "direccion": "Plaza de Mayo, CABA",
        "latitud": -34.6037,
        "longitud": -58.3816,
        "estado": "PENDIENTE",
        "fecha_entrega": null
      }
    ],
    "condiciones_req": [
      { "id_condicion_req": 15, "id_viaje": 407, "condicion": "FRAGIL" }
    ],
    "vehiculo": {
      "id_vehiculo": 60,
      "id_empresa": 54,
      "id_conductor": null,
      "patente": "FV06947",
      "marca": "Iveco",
      "modelo": "Daily",
      "anio": 2021,
      "color": "Gris",
      "tipo_vehiculo": "camion",
      "condiciones": [
        { "id_condicion": 31, "id_vehiculo": 60, "condicion": "FRAGIL" }
      ]
    },
    "cliente": {
      "id_cliente": 30,
      "id_usuario": 114,
      "cuit": null,
      "nombre_empresa": null,
      "direccion_principal": null,
      "usuario": { "nombre": "Cli", "apellido": "Vis", "telefono": null }
    },
    "conductor": {
      "id_conductor": 47,
      "id_usuario": 115,
      "nro_licencia": "LVA3906947",
      "licencia_vencimiento": "2028-01-01T00:00:00.000Z",
      "calificacion_promedio": 0,
      "usuario": { "nombre": "Con", "apellido": "Vis", "telefono": null }
    }
  }
]
```

Campos que el front venía infiriendo y ahora quedan documentados:

- **`fecha_reserva`**: momento exacto en que el gerente reservó el viaje. Se setea al pasar a
  `RESERVADO_POR_EMPRESA` y **no** se limpia al asignar conductor. Es contra este timestamp que
  corre el timeout de reserva (`RESERVA_TIMEOUT_MINUTOS`, default 10). Vuelve a `null` si la
  reserva se libera y el viaje sale al mercado. Si el conductor cancela un viaje de empresa,
  se **reinicia** a la fecha de la cancelación (el gerente recibe la ventana completa para
  reasignar).
- **`id_vehiculo`**: FK cruda del vehículo asignado; `null` hasta que se asigna conductor. El
  objeto `vehiculo` de abajo es esa misma relación ya expandida — usá `vehiculo` para mostrar y
  `id_vehiculo` para comparar.
- **`precio_real`**: precio final cobrado, calculado con el GPS acumulado al cerrar el viaje. Es
  **`null` en todo viaje que no esté `FINALIZADO`** (incluidos los `CANCELADO`). Mientras el viaje
  está en curso el valor en vivo se consulta con
  [`GET /api/viajes/:id/costo-acumulado`](#get-apiviajesidcosto-acumulado), no acá.
- `vehiculo.condiciones` viene expandido a propósito: es lo que el front necesita para filtrar la
  flota por las `condiciones_req` del viaje sin pedir la flota aparte.
- `tiempo_capital` / `distancia_provincia`: `null` hasta el cierre — se persisten recién al
  finalizar. Ver [Cómo se factura cada zona](#cómo-se-factura-cada-zona).
- `duracion_estimada_horas` va en **horas (float)**, no en minutos: este endpoint devuelve la fila
  cruda del viaje. El campo `duracion_estimada` en minutos existe solo en
  [`GET /api/viajes/:id`](#unidades-de-duracion).
- `cliente` y `conductor` traen la fila completa del perfil, pero de `usuario` solo `nombre`,
  `apellido` y `telefono` (sin email ni DNI).
- `motivo_cancelacion` / `cancelado_por_admin_id`: solo tienen valor si el viaje lo canceló un
  admin desde el panel.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "id de empresa invalido" }` | `:id` no es un entero positivo |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "No sos el gerente de esta empresa" }` | La empresa no es tuya |
| 404 | `{ "error": "Empresa no encontrada" }` | No existe empresa con ese id |

---

### GET /api/empresas/:id/viajes-disponibles

Pull REST del mercado abierto para el gerente: los viajes en `BUSCANDO_CONDUCTOR`
con `fecha_programada` futura que **la flota de esa empresa puede cumplir**. Es el
equivalente a `GET /api/viajes/disponibles` del conductor, a nivel empresa, y
complementa el push por socket `viaje:disponible` (sirve para el gerente que se
conecta después de que el viaje se publicó, o que recarga la pantalla).

**Rol requerido:** `GERENTE`, y tenés que ser el gerente dueño de `:id`.

**Filtro de elegibilidad:** una empresa es elegible para un viaje si **al menos un
vehículo de su flota cumple TODAS las condiciones requeridas** del viaje. Si el
viaje no requiere condiciones, alcanza con tener al menos un vehículo de flota —
una empresa sin vehículos no es elegible para ningún viaje. Es la misma regla del
push (`obtenerGerentesElegibles`), resuelta con el mismo helper de matching de
condiciones (`conductorEsElegible`), así que el pull y el push no se pueden
desincronizar.

**Respuesta exitosa — 200:** array ordenado por `fecha_programada` ascendente.
```json
[
  {
    "id_viaje": 42,
    "zona": "CABA",
    "precio_estimado": 2500,
    "fecha_programada": "2026-07-01T10:00:00.000Z",
    "descripcion": "Carga frágil, llamar al llegar, portón azul",
    "estado": "BUSCANDO_CONDUCTOR",
    "vencido": false,
    "paradas": [
      {
        "orden": 1,
        "direccion": "Plaza de Mayo, CABA",
        "latitud": -34.6037,
        "longitud": -58.3816
      }
    ],
    "condiciones_req": [
      { "condicion": "FRAGIL" }
    ],
    "cliente": {
      "usuario": {
        "nombre": "Juan",
        "apellido": "Pérez",
        "telefono": "+5491112345678"
      }
    }
  }
]
```

`condiciones_req` viene en cada viaje para que el front pueda filtrar la flota al
momento de asignar (`POST /api/viajes/:id/asignar` rechaza un vehículo que no
cumpla). `descripcion` es `null` si el cliente no escribió una.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "id de empresa invalido" }` | `:id` no es un entero positivo |
| 401 | `{ "error": "Token no proporcionado" }` | Sin header Authorization |
| 403 | `{ "error": "Acceso denegado" }` | El usuario no tiene rol GERENTE |
| 403 | `{ "error": "No sos el gerente de esta empresa" }` | La empresa existe pero es de otro gerente |
| 404 | `{ "error": "Empresa no encontrada" }` | No existe empresa con ese id |

---

### /afiliaciones — afiliación de conductores (rol CONDUCTOR)

> **Dormido (Paso 2).** Con `MARKETPLACE_HABILITADO` en `false` (default) responde
> `404 { "error": "No encontrado" }`, con o sin token. El viaje nuevo es el de PyME: ver
> [Viaje interno](#viaje-interno--la-pyme-asigna-el-chofer-confirma-paso-2).

**POST /api/afiliaciones** — el conductor se afilia con el `codigo_afiliacion` de una empresa → solicitud en `PENDIENTE`.
Body: `{ "codigo_afiliacion": "string" }`. → `201` con la afiliación. `404` código inválido; `400` empresa inactiva; `409` si ya estás afiliado o con solicitud pendiente.

**GET /api/afiliaciones/mias** — todas las afiliaciones vigentes del conductor con su `estado` (PENDIENTE/ACTIVO) y la empresa.

**DELETE /api/afiliaciones/:id** — el conductor se va de una empresa (`:id` = `id_conductor_empresa`). Aplica las mismas reglas de desafiliación (viaje EN CURSO → `400`; asignados sin iniciar → `RESERVADO_POR_EMPRESA`).

---

### Reserva y asignación (rol GERENTE)

> **Dormido (Paso 2).** Con `MARKETPLACE_HABILITADO` en `false` (default) responde
> `404 { "error": "No encontrado" }`, con o sin token. El viaje nuevo es el de PyME: ver
> [Viaje interno](#viaje-interno--la-pyme-asigna-el-chofer-confirma-paso-2).

**POST /api/viajes/:id/reservar** — reserva **atómica** de un viaje en `BUSCANDO_CONDUCTOR` → `RESERVADO_POR_EMPRESA` (setea `id_empresa`, `fecha_reserva`). Body: `{ "id_empresa": N }` (opcional si el gerente tiene una sola empresa). Emite `viaje:reservado` al room (sale del pool). `409` si el viaje ya no está disponible.

**POST /api/viajes/:id/asignar** — asignación **atómica** de conductor + vehículo a un viaje `RESERVADO_POR_EMPRESA` → `CONDUCTOR_ASIGNADO`. Body: `{ "id_conductor": N, "id_vehiculo": N }`. Valida: viaje de mi empresa, conductor ACTIVO en la empresa, vehículo de la flota que cumple las condiciones del viaje. Emite `viaje:asignado` al room personal del conductor y **suma al gerente al room `viaje:{id}`** (tracking: recibe `mapa:actualizar`/`eta:actualizar` como el cliente). `400` si el conductor no está activo o el vehículo no pertenece/no cumple. **`409 "El viaje ya no esta en RESERVADO_POR_EMPRESA"`** si otra asignación ganó primero.

**POST /api/viajes/:id/reasignar** — reemplaza conductor y/o vehículo de un viaje `CONDUCTOR_ASIGNADO` **que todavía no arrancó** (`fecha_inicio` null). Mismas validaciones que asignar; re-emite `viaje:asignado`. `400` si el viaje ya arrancó según la lectura previa; **`409 "El viaje ya no se puede reasignar (cambio de estado o ya arranco)"`** si cambió de estado o arrancó entre la validación y la escritura.

> **Garantía de concurrencia.** `reservar`, `asignar`, `reasignar` y `cancelar-reserva` escriben con un
> `UPDATE ... WHERE` condicionado por el estado esperado (el mismo patrón atómico que el `viaje:aceptar`
> del conductor), no con un update plano sobre una lectura previa. Consecuencia para el front: ante un
> doble-submit o dos gerentes/pestañas compitiendo, **exactamente una request devuelve `200` y la otra
> `409`** — nunca quedan dos conductores creyéndose asignados al mismo viaje. Un `409` acá no es un
> error a reintentar: significa que alguien más ya resolvió ese viaje, y lo correcto es refrescar su
> estado.
>
> En `cancelar-reserva` la carrera típica es contra `asignar`: soltar la reserva justo cuando otra
> pestaña le asigna conductor. Devuelve **`409 "El viaje ya no esta en RESERVADO_POR_EMPRESA"`** y la
> asignación queda en pie — antes ese caso respondía `200` y devolvía al mercado un viaje que ya tenía
> conductor. Ese mismo `UPDATE ... WHERE` es lo que vuelve inofensivo al temporizador de timeout de la
> reserva cuando dispara sobre un viaje que ya salió de `RESERVADO_POR_EMPRESA` (asignado, cancelado o
> soltado a mano): no toca la fila ni republica el viaje.

**POST /api/viajes/:id/cancelar-reserva** — suelta una reserva: `RESERVADO_POR_EMPRESA` → `BUSCANDO_CONDUCTOR`, limpia `id_empresa`/`fecha_reserva`, y **republica el viaje de cero** (re-corre elegibilidad de conductores + gerentes y los suma al room, así un conector que llega después también recibe `viaje:disponible`). Emite `viaje:reserva_cancelada`. **`409 "El viaje ya no esta en RESERVADO_POR_EMPRESA"`** si el viaje salió de ese estado entre la validación y la escritura (ver *Garantía de concurrencia* arriba). También ocurre **automáticamente por timeout** (`RESERVA_TIMEOUT_MINUTOS`, default 10) vía un temporizador por reserva.

**GET /api/viajes/asignados** (rol `CONDUCTOR`) — viajes en `CONDUCTOR_ASIGNADO` donde soy el conductor asignado. Devuelve paradas (origen/destino), `fecha_programada`, el vehículo asignado y [`vencido`](#viajes-vencidos) (el viaje pasó su hora y todavía no arrancó).

---

### WebSocket — eventos nuevos

| Evento | Room / destinatario | Payload |
|--------|---------------------|---------|
| `viaje:reservado` | room `viaje:{id}` (sacar del pool a los demás) | `{ id_viaje, id_empresa }` |
| `viaje:asignado` | room personal del conductor `usuario:{id_usuario}` | `{ id_viaje, id_empresa, fecha_programada, vehiculo, paradas }` |
| `viaje:reserva_cancelada` | room `viaje:{id}` (vuelve al mercado) | `{ id_viaje }` |
| `viaje:requiere_reasignacion` | room personal del gerente `usuario:{id_gerente}` | `{ id_viaje, id_empresa, motivo }` |
| `viaje:vencido` | rooms personales `usuario:{id_usuario}` del cliente, del conductor asignado y del gerente (según el estado) | `{ id_viaje, estado, fecha_programada }` |

- `viaje:asignado` le puede llegar al mismo conductor desde **varias empresas** — no asumir una sola empresa por conductor.
- `viaje:vencido` avisa que un viaje llegó a su `fecha_programada` **sin avanzar**. El viaje no cambia de estado. Es **best-effort**: la fuente de verdad es el campo `vencido` del REST. Ver [Evento: viaje:vencido](#evento-viajevencido) y [Viajes vencidos](#viajes-vencidos).
- `viaje:requiere_reasignacion` avisa que un viaje **ya asignado** volvió a `RESERVADO_POR_EMPRESA` y necesita reasignarse. `motivo`: `"conductor_desafiliado"` o `"conductor_cancelo"`. Es distinto de `viaje:reserva_cancelada` (ese es "vuelve al mercado abierto").

---

## Identidad — PyMEs, miembros, invitaciones y choferes

Capa de identidad del modelo nuevo (Paso 1): una **PyME** (organización) registra y sigue sus viajes con
**choferes de confianza**. Desde el Paso 2 los viajes de la PyME se crean y se siguen por
[Viaje interno](#viaje-interno--la-pyme-asigna-el-chofer-confirma-paso-2). Desde **Dueño y permisos** la
PyME tiene un **dueño único** y cada miembro tiene **permisos** (ver abajo).

**Tipos de cuenta.** El `rol` del usuario es el tipo de cuenta y no cambia después del registro:

| `rol` | Qué es | Qué puede hacer acá |
|---|---|---|
| `CLIENTE` | Usuario de PyME | Crear una PyME (queda como dueño) o entrar con un código de **MIEMBRO**; después, operar su PyME según sus permisos. |
| `CONDUCTOR` | Chofer | Entrar a una o varias PyMEs con códigos de **CHOFER**; ver sus PyMEs y desvincularse. |

**Huérfano.** Un `CLIENTE` sin PyME activa solo puede [crear una PyME](#post-apiorganizaciones) o
[canjear un código](#post-apiinvitacionescanjear). Cualquier `/api/organizaciones/:id/...` le
devuelve `403`. Se detecta con `organizacion: null` en [`GET /api/auth/me`](#get-apiauthme).

### Dueño y permisos

> **Cambio de contrato (Dueño y permisos).**
> - **Web — rompe:** sin el permiso, los endpoints de viajes / lugares / series / choferes /
>   invitaciones dan `403` (un miembro invitado con el default **no** puede pedir viajes);
>   `PUT /:id` es solo del dueño; `GET /:id` no trae los datos fiscales a quien no es dueño ni
>   gestiona viajes; `email` / `telefono` de los miembros solo para el dueño; `GET /invitaciones`
>   filtra por tipo (o `403`); el dueño no puede irse ni sacarse (`409`, reemplaza a "último
>   responsable"); desvincular un chofer con un viaje en curso da `409` (antes lo cancelaba); un miembro
>   sin `VER_VIAJES` deja de recibir eventos de viajes. **Eliminado:** `PUT /:id/miembros/:idUsuario/rol`
>   (`404`) y los mensajes "Solo un responsable...".
> - **Web — nuevo:** `es_dueno`, `mis_permisos` y `dueno` en `GET /:id` y en `/me`; `es_dueno`,
>   `permisos` y `permisos_efectivos` en los miembros; `PUT /miembros/:idUsuario/permisos`;
>   `POST /transferir`; `GET /permisos/historial`; `GET /analytics`; vista previa de la desvinculación;
>   `permisos` en las invitaciones de miembro; evento `organizacion:permisos_actualizados`.
>   `mi_rol` / `rol` siguen (derivados).
> - **Mobile (chofer) — rompe:** `DELETE /api/choferes/mis-organizaciones/:id` con un viaje en curso con esa
>   PyME → `409 { error, en_curso }`. **Nuevo:** `GET /api/choferes/mis-organizaciones/:id/desvinculacion`.
>   Nada más cambia para el chofer.

**Todo se decide en el backend y todo está DENEGADO POR DEFECTO.** El front usa `es_dueno` y
`mis_permisos` solo para mostrar u ocultar botones: aunque el front se equivoque, el backend responde
`403` (lee la membresía y el dueño de la base en cada pedido; nunca del token).

**Dueño.** Cada PyME tiene **exactamente un dueño**: quien la crea. Tiene todos los permisos siempre (no
se le pueden quitar) y es el único que puede: dar y quitar permisos, invitar y sacar miembros, editar los
datos de la PyME (nombre, CUIT, razón social, dirección, factura A por defecto), ver el historial de
permisos y [transferir la propiedad](#post-apiorganizacionesidtransferir). El dueño **no puede irse ni
sacarse a sí mismo**: primero transfiere. Es también quien va a gestionar la suscripción (Paso 5).

**Permisos** (lista cerrada; cualquier otro valor → `400`):

| Permiso | Qué habilita |
|---|---|
| `VER_VIAJES` | Todo lo de viajes **sin cambiar nada**: listas, detalle, seguimiento en vivo (mapa, ETA, costo en vivo), estado, tiempos y precios estimados y reales, lugares y series en lectura, remito, leer el precio pagado y los pendientes de feedback. Y recibir los **eventos de viajes** por socket. |
| `GESTIONAR_VIAJES` | Todo lo que cambia algo: pedir, editar, reasignar, cancelar y finalizar viajes; crear / editar / borrar lugares; crear y cancelar series; `estimar-precio`; cargar el precio pagado; listar los choferes y sus vehículos (para asignar). **Incluye `VER_VIAJES` siempre.** |
| `ANALYTICS` | [`GET /api/organizaciones/:id/analytics`](#get-apiorganizacionesidanalytics) (solo agregados; no hace falta `VER_VIAJES`). |
| `CHOFERES` | Generar, listar y revocar códigos de **CHOFER**; listar los choferes vinculados; desvincular (con vista previa). |
| `FINANZAS` (19-12-2026) | Ver y cargar la plata de la mercadería de cada viaje, el catálogo de productos, el resumen de finanzas y las columnas de mercadería del Excel (exportar / importar). Ver "Finanzas, importar y exportar Excel". |
| _(ninguno)_ | Solo `GET /:id` (nombre de la PyME y quién es el dueño) y `GET /:id/miembros`. Nada más. |

- `mis_permisos` (y `permisos_efectivos`) son los **efectivos**: el dueño tiene los 4; quien tiene
  `GESTIONAR_VIAJES` tiene también `VER_VIAJES`.
- Un miembro nuevo entra con los permisos que eligió el dueño al invitar (por defecto `VER_VIAJES` +
  `ANALYTICS`). Una invitación creada antes de este cambio entra **sin permisos**.
- `mi_rol` / `rol` se mantienen por compatibilidad, **derivados**: el dueño es `RESPONSABLE` y el resto
  `MIEMBRO`. No usarlos para decidir nada: usar `es_dueno` y `mis_permisos`.

| Ruta (`/api/organizaciones/:id...`) | Requisito |
|---|---|
| `GET /` · `GET /miembros` · `POST /salir` | cualquier miembro (el dueño no puede irse) |
| `PUT /` · `PUT /miembros/:idUsuario/permisos` · `DELETE /miembros/:idUsuario` · `POST /transferir` · `GET /permisos/historial` | dueño |
| `POST /invitaciones` | `MIEMBRO`: dueño · `CHOFER`: `CHOFERES` |
| `GET /invitaciones` · `DELETE /invitaciones/:idInv` | dueño o `CHOFERES` (cada uno ve / revoca solo sus tipos) |
| `GET /choferes` | `CHOFERES` o `GESTIONAR_VIAJES` |
| `GET /choferes/:idConductor/desvinculacion` · `DELETE /choferes/:idConductor` | `CHOFERES` |
| `/viajes/:idViaje/finanzas` · `/productos` · `GET /finanzas` | `FINANZAS` |
| `GET /exportar` · `GET /viajes-importados` | `VER_VIAJES` |
| `/importaciones/*` | `GESTIONAR_VIAJES` |
| `GET /analytics` | `ANALYTICS` |
| `GET` de viajes, costo-acumulado, remito, precio-pagado (y pendientes), lugares y series | `VER_VIAJES` |
| `POST`/`PUT` de viajes, estimar-precio, reasignar, cancelar, finalizar, precio-pagado; lugares (crear / editar / borrar); series (crear / cancelar) | `GESTIONAR_VIAJES` |

**403 por falta de permiso** (además de `"No perteneces a esta PyME"`):

| Body | Falta |
|---|---|
| `{ "error": "Solo el dueño de la PyME puede hacer esto" }` | ser el dueño |
| `{ "error": "No tenés permiso para ver los viajes de esta PyME" }` | `VER_VIAJES` |
| `{ "error": "No tenés permiso para gestionar los viajes de esta PyME" }` | `GESTIONAR_VIAJES` |
| `{ "error": "No tenés permiso para ver los analytics de esta PyME" }` | `ANALYTICS` |
| `{ "error": "No tenés permiso para gestionar los choferes de esta PyME" }` | `CHOFERES` |

**Cambios de permisos en vivo.** Cuando cambian los permisos, el dueño o la membresía de un usuario, el
REST se corta (o se habilita) en su **próximo pedido**, y todos sus sockets entran o salen **al
instante** de la sala de viajes de la PyME. Además recibe por su sala personal:

```json
{ "evento": "organizacion:permisos_actualizados", "data": { "id_organizacion": 1, "es_dueno": false, "permisos": ["VER_VIAJES", "ANALYTICS"] } }
```
o `{ "id_organizacion": 1, "miembro": false }` si dejó de ser miembro (lo sacaron o se fue). Llega al
crear la PyME, al canjear un código, al cambiar permisos, al transferir (a los dos), al sacar o irse y
cuando el admin reasigna el dueño. Lo recomendado es releer `GET /api/organizaciones/:id`.

**Invariantes que garantiza el backend** (también bajo requests simultáneas):
- Una cuenta `CLIENTE` tiene **una sola PyME activa** a la vez. Dos canjes a la vez, o crear una PyME
  mientras canjea, nunca la dejan en dos: gana uno y el otro recibe `409`.
- Toda PyME tiene **siempre exactamente un dueño activo**. Dos transferencias a la vez: una `200`, la
  otra `409` (o `403` si ya no era dueño al llegar). El dueño no se puede ir ni sacar (`409`).
- Un código se usa **una sola vez**. Dos usuarios con el mismo código a la vez: uno `200`, el otro
  `400 "Codigo invalido"`.
- El **CUIT** es único entre PyMEs (se compara normalizado: `30-71234567-1` = `30712345671`).
- Las operaciones del dueño se re-chequean dentro de su transacción: si mientras tanto dejó de ser dueño
  (otra transferencia, el admin), responden `409 { "error": "Ya no sos el dueño de esta PyME: la propiedad cambió mientras se procesaba tu pedido" }`.

**Códigos de invitación.** 10 caracteres sin ambiguos (sin `0`/`O` ni `1`/`I`/`L`), mostrados como
`XXXXX-XXXXX`. El código en claro se devuelve **una única vez**, al crearlo: el backend solo guarda
un hash, así que no hay forma de volver a verlo (si se pierde, se revoca y se genera otro). Los permisos
de una invitación de miembro quedan guardados con ella y no se pueden cambiar. Vence a las
72 h (`INVITACION_VIGENCIA_HORAS`), es de un solo uso y se puede revocar. Al canjear se ignoran
guiones, espacios y mayúsculas. Si el servidor no tiene configurado el secreto de invitaciones, los
cuatro endpoints de invitaciones (crear, listar, revocar, canjear) responden
`503 { "error": "Las invitaciones no estan disponibles en este momento" }`.

**Errores comunes a todo `/api/organizaciones`:**

| Status | Body | Causa |
|--------|------|-------|
| 401 | `{ "error": "Token no proporcionado" }` / `{ "error": "Token invalido o expirado" }` | Sin token o token inválido |
| 403 | `{ "error": "Acceso denegado" }` | La cuenta no es `CLIENTE` (p. ej. un `CONDUCTOR`) |
| 400 | `{ "error": "id de PyME invalido" }` | `:id` no es un entero positivo |
| 403 | `{ "error": "No perteneces a esta PyME" }` | No tenés membresía activa en `:id` (mismo error exista o no la PyME) |
| 403 | ver la tabla de arriba | Te falta el permiso (o ser el dueño) |

---

### POST /api/organizaciones

Crea una PyME. Quien la crea queda como **dueño** en la misma operación.

**Autenticación:** Requerida — rol `CLIENTE` **sin PyME activa**.

**Body:**
```json
{
  "nombre": "string (requerido)",
  "cuit": "string (requerido, con o sin guiones)",
  "razon_social": "string (opcional)",
  "direccion": "string (opcional)"
}
```

**Respuesta exitosa — 201:**
```json
{
  "id_organizacion": 1,
  "nombre": "Distribuidora Norte",
  "estado": "TRIAL",
  "creado_en": "2026-10-03T22:19:38.120Z",
  "dueno": { "id_usuario": 9, "nombre": "Laura", "apellido": "Pérez" },
  "es_dueno": true,
  "mis_permisos": ["VER_VIAJES", "GESTIONAR_VIAJES", "ANALYTICS", "CHOFERES"],
  "mi_rol": "RESPONSABLE",
  "cuit": "30968935077",
  "razon_social": "Distribuidora Norte SRL",
  "direccion": "Av. Siempreviva 742",
  "factura_a_por_defecto": null,
  "actualizado_en": "2026-10-03T22:19:38.120Z"
}
```
- `cuit` vuelve **normalizado** (sin guiones ni espacios).
- `estado`: `TRIAL` | `ACTIVA` | `SUSPENDIDA`. Toda PyME nueva arranca en `TRIAL` con 30 días de
  prueba (`prueba_hasta`). Ver **Suscripción** abajo.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "nombre es requerido" }` | Falta `nombre` o está vacío |
| 400 | `{ "error": "cuit es requerido" }` | Falta `cuit` |
| 400 | `{ "error": "CUIT con formato invalido: deben ser 11 digitos" }` | Después de sacar guiones y espacios no quedan 11 dígitos |
| 400 | `{ "error": "CUIT con digito verificador invalido" }` | El dígito verificador no coincide |
| 403 | `{ "error": "Acceso denegado" }` | La cuenta no es `CLIENTE` |
| 409 | `{ "error": "Ya perteneces a una PyME" }` | El usuario ya tiene una PyME activa |
| 409 | `{ "error": "Ya existe una PyME con ese CUIT" }` | Otra PyME tiene ese CUIT |

---

### Suscripción de la PyME (07-12-2026)

`GET /api/organizaciones/:id` y `GET /api/auth/me` (en `organizacion`) traen `suscripcion`. Lo ven
todos los miembros (para el cartel de "te quedan N días"):

```json
"suscripcion": {
  "estado": "TRIAL",
  "vence_en": "2027-01-06T15:00:00.000Z",
  "dias_restantes": 5,
  "en_gracia": false,
  "gracia_hasta": "2027-01-09T15:00:00.000Z",
  "aviso": true,
  "puede_operar": true,
  "motivo_suspension": null,
  "suspendida_en": null
}
```
- `vence_en` `null` = no vence (PyMEs habilitadas sin fecha y las creadas antes de la suscripción).
- `aviso` = mostrar el cartel (7 días antes o menos, y durante la gracia).
- `en_gracia`: ya venció pero opera igual hasta `gracia_hasta` (3 días). Después queda `SUSPENDIDA`
  con `motivo_suspension: "VENCIMIENTO"`.
- `SUSPENDIDA`: `puede_operar: false`. Ve todo, pero crear / editar / reasignar viajes, crear
  series y crear / editar lugares dan **403** con
  `{ "error": "...", "codigo": "PYME_SUSPENDIDA", "motivo": "VENCIMIENTO" | "ADMIN" | "CUENTA_ELIMINADA", "suscripcion": {...} }`.
  Los viajes en curso terminan normal y cancelar sigue permitido.
- WebSocket `organizacion:suscripcion_actualizada` (sala de viajes de la PyME) cuando el admin la
  cambia: `{ "id_organizacion": 3, "suscripcion": {...} }`.

### GET /api/organizaciones/:id

Datos de la PyME.

**Autenticación:** Requerida — cualquier miembro activo (aun sin permisos).

**Respuesta exitosa — 200:** mismo objeto que en la creación, con `es_dueno`, `mis_permisos` y `mi_rol`
de quien pregunta. **Los datos fiscales** (`cuit`, `razon_social`, `direccion`,
`factura_a_por_defecto`, `actualizado_en`) **solo vienen para el dueño y para quien tiene
`GESTIONAR_VIAJES`**; para el resto esas claves no vienen:
```json
{
  "id_organizacion": 1,
  "nombre": "Distribuidora Norte",
  "estado": "TRIAL",
  "creado_en": "2026-10-03T22:19:38.120Z",
  "dueno": { "id_usuario": 9, "nombre": "Laura", "apellido": "Pérez" },
  "es_dueno": false,
  "mis_permisos": ["VER_VIAJES", "ANALYTICS"],
  "mi_rol": "MIEMBRO"
}
```

**Errores posibles:** los [comunes](#identidad--pymes-miembros-invitaciones-y-choferes).

---

### PUT /api/organizaciones/:id

Edita la PyME. Solo se tocan los campos presentes (al menos uno).

**Autenticación:** Requerida — **dueño** de la PyME.

**Body (todos opcionales, al menos uno):**
```json
{
  "nombre": "string",
  "cuit": "string",
  "razon_social": "string | null",
  "direccion": "string | null",
  "factura_a_por_defecto": "boolean | null"
}
```
`razon_social`, `direccion` y `factura_a_por_defecto` aceptan `null` para borrarlos.

**Respuesta exitosa — 200:** el objeto de la PyME (como en la creación).

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "Mandá al menos un campo para editar" }` | Body vacío |
| 400 | `{ "error": "CUIT con formato invalido: deben ser 11 digitos" }` / `{ "error": "CUIT con digito verificador invalido" }` | CUIT inválido |
| 403 | `{ "error": "Solo el dueño de la PyME puede hacer esto" }` | No es el dueño |
| 409 | `{ "error": "Ya existe una PyME con ese CUIT" }` | El CUIT es de **otra** PyME (re-guardar el propio no choca) |
| 409 | `{ "error": "Ya no sos el dueño de esta PyME: ..." }` | Dejó de ser dueño mientras se procesaba |

---

### GET /api/organizaciones/:id/miembros

Miembros **activos** de la PyME, del más antiguo al más nuevo.

**Autenticación:** Requerida — cualquier miembro activo. **`email` y `telefono` solo los ve el dueño**
(para el resto esas claves no vienen).

**Respuesta exitosa — 200 (vista del dueño):**
```json
[
  {
    "id_usuario": 9,
    "nombre": "Laura",
    "apellido": "Pérez",
    "email": "laura@distribuidoranorte.com",
    "telefono": "+5491189350001",
    "es_dueno": true,
    "permisos": ["VER_VIAJES", "GESTIONAR_VIAJES", "ANALYTICS", "CHOFERES"],
    "permisos_efectivos": ["VER_VIAJES", "GESTIONAR_VIAJES", "ANALYTICS", "CHOFERES"],
    "rol": "RESPONSABLE",
    "fecha_alta": "2026-10-03T22:19:38.120Z"
  },
  {
    "id_usuario": 10,
    "nombre": "Martín",
    "apellido": "Ruiz",
    "email": "martin@distribuidoranorte.com",
    "telefono": null,
    "es_dueno": false,
    "permisos": ["GESTIONAR_VIAJES"],
    "permisos_efectivos": ["VER_VIAJES", "GESTIONAR_VIAJES"],
    "rol": "MIEMBRO",
    "fecha_alta": "2026-10-03T22:19:41.860Z"
  }
]
```
`permisos` = lo que eligió el dueño (lo que se edita); `permisos_efectivos` = lo que vale.

---

### PUT /api/organizaciones/:id/miembros/:idUsuario/permisos

Reemplaza los permisos de un miembro por la lista **completa** que se manda. Reemplaza al viejo
`PUT .../rol` (eliminado: da `404`).

**Autenticación:** Requerida — **dueño** de la PyME.

**Body:**
```json
{ "permisos": ["GESTIONAR_VIAJES", "ANALYTICS"] }
```
`[]` = sin permisos. Repetidos se ignoran; se guarda en el orden canónico.

**Respuesta exitosa — 200:**
```json
{
  "mensaje": "Permisos actualizados",
  "id_usuario": 10,
  "es_dueno": false,
  "permisos": ["GESTIONAR_VIAJES", "ANALYTICS"],
  "permisos_efectivos": ["VER_VIAJES", "GESTIONAR_VIAJES", "ANALYTICS"]
}
```
El miembro recibe `organizacion:permisos_actualizados` y sus sockets entran o salen de la sala de viajes
al instante.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "Permiso desconocido. Valores válidos: VER_VIAJES, GESTIONAR_VIAJES, ANALYTICS, CHOFERES" }` | Un valor que no está en la lista |
| 400 | `{ "error": "El campo permisos ..." }` | Falta `permisos` o no es una lista |
| 400 | `{ "error": "Al dueño no se le cambian los permisos: los tiene todos siempre" }` | `:idUsuario` es el dueño |
| 400 | `{ "error": "id de usuario invalido" }` | `:idUsuario` inválido |
| 403 | `{ "error": "Solo el dueño de la PyME puede hacer esto" }` | No es el dueño |
| 404 | `{ "error": "Miembro no encontrado" }` | Ese usuario no es miembro activo de la PyME |
| 409 | `{ "error": "Ya no sos el dueño de esta PyME: ..." }` | Dejó de ser dueño mientras se procesaba |

---

### POST /api/organizaciones/:id/transferir

Transfiere la propiedad a otro miembro **activo**. El dueño anterior queda como miembro con **todos** los
permisos (el nuevo dueño los ajusta). El front pide confirmación antes; el backend solo valida.

**Autenticación:** Requerida — **dueño** de la PyME.

**Body:**
```json
{ "id_usuario": 10 }
```

**Respuesta exitosa — 200:**
```json
{ "mensaje": "Propiedad transferida", "id_organizacion": 1, "id_dueno": 10, "dueno_anterior": 9 }
```
Los dos reciben `organizacion:permisos_actualizados`.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "Ya sos el dueño de esta PyME" }` | `id_usuario` es el propio dueño |
| 400 | `{ "error": "El campo id_usuario ..." }` / `{ "error": "id_usuario ..." }` | Falta o es inválido |
| 403 | `{ "error": "Solo el dueño de la PyME puede hacer esto" }` | No es el dueño |
| 404 | `{ "error": "Miembro no encontrado" }` | El destino no es miembro activo |
| 409 | `{ "error": "Ya no sos el dueño de esta PyME: ..." }` / `{ "error": "La PyME cambió de dueño mientras se procesaba tu pedido" }` | Otra transferencia (o el admin) ganó la carrera |

---

### GET /api/organizaciones/:id/permisos/historial

Historial de cambios de dueño, permisos y membresías, del más nuevo al más viejo. Paginado:
`?page=1&limit=20` (`limit` hasta 100).

**Autenticación:** Requerida — **dueño** de la PyME.

**Respuesta exitosa — 200:**
```json
{
  "page": 1,
  "limit": 20,
  "total": 12,
  "items": [
    {
      "id_historial": 78,
      "accion": "PERMISOS",
      "fecha": "2026-11-15T19:08:28.033Z",
      "afectado": { "id_usuario": 10, "nombre": "Martín", "apellido": "Ruiz" },
      "actor": { "id_usuario": 9, "nombre": "Laura", "apellido": "Pérez" },
      "id_invitacion": null,
      "antes": { "es_dueno": false, "permisos": ["VER_VIAJES"] },
      "despues": { "es_dueno": false, "permisos": ["VER_VIAJES", "GESTIONAR_VIAJES"] }
    }
  ]
}
```
- `accion`: `CREAR` | `INVITAR` | `CANJE` | `PERMISOS` | `SACAR` | `IRSE` | `TRANSFERIR` |
  `REASIGNAR_ADMIN` | `DUENO_PEREZOSO` (el sistema eligió un dueño porque la PyME no tenía uno válido).
- `antes` / `despues`: `{ es_dueno, permisos }` con los permisos **efectivos**, o `null` (al entrar no
  hay `antes`; al salir no hay `despues`). En `INVITAR`, `afectado` es `null` y `despues` son los
  permisos de la invitación. `actor` es `null` cuando fue el sistema.
- Una transferencia deja dos filas (el nuevo dueño y el anterior).

---

### DELETE /api/organizaciones/:id/miembros/:idUsuario

Da de baja a un miembro (motivo `ELIMINADO`). El eliminado queda huérfano y puede volver a entrar más
adelante con un código nuevo; recibe `organizacion:permisos_actualizados` con `miembro: false`.

**Autenticación:** Requerida — **dueño** de la PyME.

**Respuesta exitosa — 200:**
```json
{ "mensaje": "Miembro eliminado", "id_usuario": 10 }
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "id de usuario invalido" }` | `:idUsuario` inválido |
| 403 | `{ "error": "Solo el dueño de la PyME puede hacer esto" }` | No es el dueño |
| 404 | `{ "error": "Miembro no encontrado" }` | Ese usuario no es miembro activo de la PyME |
| 409 | `{ "error": "Sos el dueño de esta PyME: transferí la propiedad antes de irte." }` | El dueño se intenta sacar a sí mismo |
| 409 | `{ "error": "Ya no sos el dueño de esta PyME: ..." }` | Dejó de ser dueño mientras se procesaba |

---

### POST /api/organizaciones/:id/salir

El usuario se va de la PyME (motivo `SE_FUE`) y queda huérfano. Puede volver a entrar más adelante con
un código nuevo.

**Autenticación:** Requerida — miembro activo de la PyME. Sin body.

**Respuesta exitosa — 200:**
```json
{ "mensaje": "Saliste de la PyME", "id_organizacion": 1 }
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 409 | `{ "error": "Sos el dueño de esta PyME: transferí la propiedad antes de irte." }` | Es el dueño (también si le transfirieron la propiedad en ese mismo instante) |

---

### POST /api/organizaciones/:id/invitaciones

Genera un código de invitación.

**Autenticación:** Requerida. Tipo `MIEMBRO`: solo el **dueño**. Tipo `CHOFER`: permiso `CHOFERES`.

**Body:**
```json
{ "tipo": "MIEMBRO | CHOFER", "permisos": ["GESTIONAR_VIAJES", "ANALYTICS"] }
```
- `permisos` (solo `MIEMBRO`, opcional): con los que va a entrar el miembro. Sin `permisos`:
  `["VER_VIAJES", "ANALYTICS"]`. `[]` = entra sin permisos. Con `tipo: "CHOFER"` → `400`.

**Respuesta exitosa — 201:**
```json
{
  "id_invitacion": 1,
  "tipo": "MIEMBRO",
  "codigo": "GZ32F-JNQSR",
  "permisos": ["GESTIONAR_VIAJES", "ANALYTICS"],
  "fecha_creacion": "2026-10-03T22:19:40.478Z",
  "fecha_vencimiento": "2026-10-06T22:19:40.462Z"
}
```
`permisos` solo viene en las de `MIEMBRO`.
> ⚠️ `codigo` aparece **solo en esta respuesta**. El backend no lo guarda (solo un hash): mostralo /
> compartilo en ese momento.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "tipo debe ser MIEMBRO o CHOFER" }` | `tipo` inválido |
| 400 | `{ "error": "Permiso desconocido. Valores válidos: ..." }` | Un permiso que no está en la lista |
| 400 | `{ "error": "permisos solo aplica a invitaciones de MIEMBRO" }` | `permisos` con `tipo: "CHOFER"` |
| 403 | `{ "error": "Solo el dueño de la PyME puede hacer esto" }` | Una de `MIEMBRO` sin ser el dueño |
| 403 | `{ "error": "No tenés permiso para gestionar los choferes de esta PyME" }` | Una de `CHOFER` sin `CHOFERES` |
| 503 | `{ "error": "Las invitaciones no estan disponibles en este momento" }` | Falta el secreto de invitaciones en el servidor |

---

### GET /api/organizaciones/:id/invitaciones

Invitaciones **pendientes** (sin usar, sin revocar y sin vencer), de la más nueva a la más vieja,
**solo de los tipos que el que pide puede ver**: el dueño ve las de `MIEMBRO` (con sus `permisos`) y las
de `CHOFER`; quien tiene `CHOFERES`, solo las de `CHOFER`. **Nunca** incluye el código.

**Autenticación:** Requerida — dueño o `CHOFERES` (si no, `403`).

**Respuesta exitosa — 200:**
```json
[
  {
    "id_invitacion": 1,
    "tipo": "MIEMBRO",
    "permisos": ["VER_VIAJES", "ANALYTICS"],
    "fecha_creacion": "2026-10-03T22:19:40.478Z",
    "fecha_vencimiento": "2026-10-06T22:19:40.462Z",
    "creada_por": { "id_usuario": 9, "nombre": "Laura", "apellido": "Pérez" }
  }
]
```

**Errores posibles:** `403 { "error": "No tenés permiso para gestionar los choferes de esta PyME" }` sin
ninguno de los dos; `503` si falta el secreto de invitaciones.

---

### DELETE /api/organizaciones/:id/invitaciones/:idInv

Revoca una invitación pendiente.

**Autenticación:** Requerida. Las de tipo `MIEMBRO` solo las revoca el **dueño**; las de tipo `CHOFER`,
quien tiene `CHOFERES`.

**Respuesta exitosa — 200:**
```json
{ "mensaje": "Invitacion revocada", "id_invitacion": 2 }
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "id de invitacion invalido" }` | `:idInv` inválido |
| 403 | `{ "error": "Solo el dueño de la PyME puede hacer esto" }` | Una de `MIEMBRO` sin ser el dueño |
| 403 | `{ "error": "No tenés permiso para gestionar los choferes de esta PyME" }` | Sin `CHOFERES` (ni dueño) |
| 404 | `{ "error": "Invitacion no encontrada" }` | No existe o es de otra PyME |
| 409 | `{ "error": "La invitacion ya no esta pendiente" }` | Ya fue usada, revocada o venció |
| 503 | `{ "error": "Las invitaciones no estan disponibles en este momento" }` | Falta el secreto de invitaciones |

---

### POST /api/invitaciones/canjear

Endpoint **único** de canje. Una cuenta `CLIENTE` solo canjea códigos de **MIEMBRO** y queda como
miembro de la PyME **con los permisos de la invitación**. Una cuenta `CONDUCTOR` solo canjea códigos de
**CHOFER** y queda vinculada.

**Autenticación:** Requerida — rol `CLIENTE` o `CONDUCTOR`.

**Body:**
```json
{ "codigo": "GZ32F-JNQSR" }
```
Se ignoran guiones, espacios y mayúsculas: `" gz32f - jnqsr "` también vale.

**Respuesta exitosa — 200 (CLIENTE):**
```json
{
  "mensaje": "Te uniste a la PyME",
  "tipo": "MIEMBRO",
  "organizacion": {
    "id_organizacion": 1,
    "nombre": "Distribuidora Norte",
    "estado": "TRIAL",
    "rol": "MIEMBRO",
    "es_dueno": false,
    "mis_permisos": ["VER_VIAJES", "ANALYTICS"]
  }
}
```

**Respuesta exitosa — 200 (CONDUCTOR):**
```json
{
  "mensaje": "Quedaste vinculado a la PyME",
  "tipo": "CHOFER",
  "organizacion": { "id_organizacion": 1, "nombre": "Distribuidora Norte" }
}
```

**Errores posibles** — se evalúan **en este orden**:
| Status | Body | Causa |
|--------|------|-------|
| 503 | `{ "error": "Las invitaciones no estan disponibles en este momento" }` | Falta el secreto de invitaciones |
| 429 | `{ "error": "Demasiados intentos. Proba de nuevo en unos minutos" }` | Más de 5 intentos en 15 minutos **por usuario o por IP** (cuenta cualquier intento, bueno o malo) |
| 400 | `{ "error": "codigo es requerido" }` | Falta `codigo` |
| 409 | `{ "error": "Ya perteneces a una PyME" }` | `CLIENTE` que ya tiene PyME activa. Se chequea **antes** de mirar el código |
| 400 | `{ "error": "Codigo invalido" }` | **Cualquier** falla del código: no existe, venció, ya se usó, fue revocado, es del otro tipo (`CLIENTE` con código de chofer o al revés) o lo canjeó otro un instante antes. La respuesta es **idéntica** en todos los casos a propósito |
| 409 | `{ "error": "Ya estas vinculado a esta PyME" }` | `CONDUCTOR` con un código **válido** de una PyME a la que ya está vinculado. El código no se consume |

---

### GET /api/organizaciones/:id/choferes

Choferes vinculados (activos) a la PyME. De cada uno se ve nombre, teléfono y sus vehículos propios
(patente y características). **Nunca** a qué otras PyMEs está vinculado.

**Autenticación:** Requerida — `CHOFERES` o `GESTIONAR_VIAJES` (para asignar).

**Respuesta exitosa — 200:**
```json
[
  {
    "id_conductor": 4,
    "id_usuario": 12,
    "nombre": "Carlos",
    "apellido": "Gómez",
    "telefono": "+5491189350006",
    "fecha_alta": "2026-10-03T22:19:53.244Z",
    "metodo_cobro": "CALCULO_PLATAFORMA",
    "vehiculos": [
      {
        "id_vehiculo": 1,
        "patente": "AB123CD",
        "marca": "Ford",
        "modelo": "Transit",
        "anio": 2022,
        "color": "Blanco",
        "tipo_vehiculo": "FURGON",
        "condiciones": ["FRAGIL"]
      }
    ]
  }
]
```
`metodo_cobro` tiene un único valor por ahora (`CALCULO_PLATAFORMA`, el cálculo actual de la
plataforma) y todavía no se puede cambiar.

---

### GET /api/organizaciones/:id/choferes/:idConductor/desvinculacion

**Vista previa** de lo que pasaría al desvincular al chofer. No escribe nada.

**Autenticación:** Requerida — `CHOFERES`.

**Respuesta exitosa — 200:**
```json
{ "viajes_a_cancelar": [102, 103], "en_curso": 101, "series_a_borrar": [7] }
```
- `viajes_a_cancelar`: los viajes **no iniciados** (`ASIGNADO` / `CONFIRMADO`) del chofer con esta PyME.
- `en_curso`: el viaje en curso, o `null`. **Si no es `null`, desvincular da `409`**: primero hay que
  cancelarlo o esperar a que termine.
- `series_a_borrar`: las series `ACTIVA` del chofer con esta PyME.

**Errores posibles:** `404 { "error": "No hay un vinculo activo con ese chofer" }`; `403` sin `CHOFERES`.

---

### DELETE /api/organizaciones/:id/choferes/:idConductor

Desvincula a un chofer de la PyME. `:idConductor` es el `id_conductor` del listado. El chofer puede
volver a vincularse más adelante con un código nuevo.

**Autenticación:** Requerida — `CHOFERES`.

**Respuesta exitosa — 200:**
```json
{ "mensaje": "Chofer desvinculado", "id_conductor": 4, "viajes_cancelados": [102, 103], "series_borradas": [7] }
```
- En la misma operación se cancelan los viajes **no iniciados** de ese chofer con esta PyME
  (`causa_cancelacion: "DESVINCULACION"`; `viajes_cancelados` trae sus ids). La PyME y el chofer reciben
  `viaje:cancelado` por cada uno. Las [series](#series-de-viajes) **ACTIVAS** de ese chofer con esta PyME
  pasan a `BORRADA` (`series_borradas`). Lo del chofer con otras PyMEs no se toca.
- **Con un viaje EN CURSO se niega** (`409`) y **no se toca nada**. Antes lo cancelaba.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "id de conductor invalido" }` | `:idConductor` inválido |
| 404 | `{ "error": "No hay un vinculo activo con ese chofer" }` | No está vinculado (o ya se desvinculó) |
| 409 | `{ "error": "El chofer tiene un viaje en curso: cancelalo o esperá a que termine para desvincularlo.", "en_curso": 101 }` | Tiene un viaje en curso con esta PyME (también si lo inició en ese mismo instante) |

---

### GET /api/organizaciones/:id/analytics

Métricas **agregadas** de los viajes de la PyME (la pestaña de analytics de web). Nunca la lista de viajes.

**Autenticación:** Requerida — `ANALYTICS` (no hace falta `VER_VIAJES`).

**Query:**
| Param | Formato | Default |
|---|---|---|
| `desde` | `YYYY-MM-DD` (hora argentina, inclusivo) | Sin `desde`: desde la creación de la PyME ("Todo", sin máximo) |
| `hasta` | `YYYY-MM-DD` (hora argentina, inclusivo) | Hoy |
| `agrupar` | `dia` \| `semana` \| `mes` | Hasta 14 días `dia`; hasta 92 `semana`; más, `mes` |

Sin `desde` ni `hasta`: el **mes actual** (del día 1 al último). Un viaje entra por el **día local de su
`fecha_programada`** (el mismo criterio para el filtro y los intervalos). `semana` = bloques de 7 días
contados desde `desde` (con `desde` = día 1: 1-7, 8-14, 15-21, 22-28, 29-fin), **no** semanas de lunes;
`mes` = meses calendario recortados al rango.

**Respuesta exitosa — 200:**
```json
{
  "id_organizacion": 7,
  "rango": { "desde": "2026-11-01", "hasta": "2026-11-30", "todo": false, "agrupar": "semana", "dias": 30,
             "zona_horaria": "America/Argentina/Buenos_Aires", "criterio": "fecha_programada" },
  "total_gastado": 5180000,
  "costo_promedio": 178621,
  "solicitados": 42,
  "finalizados": 30,
  "cancelados": 5,
  "tasa_cancelacion": 0.119,
  "puntualidad": { "iniciados": 31, "A_TIEMPO": 25, "TARDE": 4, "MUY_TARDE": 1, "SIN_DATO": 1 },
  "por_estado": { "ASIGNADO": 2, "CONFIRMADO": 1, "CARGANDO": 0, "EN_RUTA": 1, "DESCARGANDO": 0,
                  "FINALIZADO": 30, "CANCELADO": 5, "RECHAZADO": 1, "VENCIDO": 2 },
  "fuentes_gasto": { "precio_pagado": 24, "precio_real": 5, "sin_dato": 1 },
  "duracion_promedio_min": 186,
  "duracion_viajes_medidos": 27,
  "evolucion": [
    { "desde": "2026-11-01", "hasta": "2026-11-07", "etiqueta": "01/11–07/11", "solicitados": 9, "finalizados": 7, "gasto": 1200000 }
  ],
  "gasto_por_zona": {
    "CABA": { "gasto": 2100000, "finalizados": 14 },
    "PROVINCIA": { "gasto": 1900000, "finalizados": 9 },
    "MIXTO": { "gasto": 1180000, "finalizados": 6 }
  },
  "flete_mas_caro": { "monto": 420000, "fecha": "2026-11-12T13:00:00.000Z", "zona": "MIXTO",
                      "id_viaje": 1612, "origen": "Av. Corrientes 1234, CABA", "destino": "Calle 7 880, La Plata" },
  "flete_mas_barato": { "monto": 61000, "fecha": "2026-11-03T12:00:00.000Z", "zona": "CABA",
                        "id_viaje": 1590, "origen": "...", "destino": "..." },
  "distancia_km": { "estimada": 1234.5, "real": 1188.2, "viajes_con_real": 29 },
  "horas": { "manejo_estimado": 80.5, "peon_estimado": 45, "manejo_real": 77.2, "peon_real": 41.3 },
  "gasto": { "estimado": 5400000, "real": 5210000, "pagado": 4980000, "viajes_con_pagado": 24, "moneda": "ARS" },
  "feedback_pendiente": 4,
  "por_tipo_servicio": [ { "tipo_servicio": "LIVIANO", "solicitados": 30, "finalizados": 22, "km_real": 800.1, "gasto": 3100000 } ],
  "por_chofer": [ { "id_conductor": 4, "nombre": "Juan", "apellido": "Pérez", "solicitados": 20, "finalizados": 15, "km_real": 600.3, "gasto": 2500000 } ],
  "alertas": { "total": 7, "viajes_con_alertas": 5, "por_tipo": { "VIAJE_RECHAZADO": 2, "DESVIO": 5 }, "ultimo_viaje_alertado": 1612 },
  "periodo_anterior": {
    "desde": "2026-10-02", "hasta": "2026-10-31",
    "total_gastado": 4700000, "costo_promedio": 168000, "solicitados": 38, "finalizados": 28, "cancelados": 6,
    "tasa_cancelacion": 0.158,
    "puntualidad": { "iniciados": 29, "A_TIEMPO": 22, "TARDE": 5, "MUY_TARDE": 1, "SIN_DATO": 1 }
  }
}
```
- **Gasto de un viaje FINALIZADO** = el monto del **precio pagado** (feedback) si existe; si no,
  `precio_real` (pesos enteros; el monto pagado se toma tal cual, diga o no `incluye_iva`). Los
  finalizados sin ninguno de los dos cuentan en `fuentes_gasto.sin_dato` y quedan **afuera** de
  `total_gastado` y de `costo_promedio`. La misma regla vale en `evolucion`, `gasto_por_zona`, los
  fletes extremos, `por_tipo_servicio` y `por_chofer`. `gasto.real` y `gasto.pagado` son las sumas
  crudas de cada fuente (para comparar); `gasto.estimado` excluye `RECHAZADO` / `VENCIDO` / `CANCELADO`.
- `costo_promedio`: `null` sin finalizados con gasto. `tasa_cancelacion` = `cancelados / solicitados`
  (3 decimales), `null` sin solicitados.
- **`puntualidad`** se mide sobre los viajes **iniciados**: llegada al origen contra `fecha_programada`
  con los umbrales de siempre (`SIN_DATO` = iniciado sin llegada registrada). **Sin iniciados viene
  `iniciados: 0` y todo en 0** (nunca `null`).
- `duracion_promedio_min`: finalizados, desde la llegada a la parada 1 hasta la salida de la última;
  quedan afuera los que tienen alguna parada con peón no medido (`duracion_viajes_medidos` dice cuántos
  entraron). `null` si no entra ninguno.
- `evolucion`: **todos** los intervalos del rango, con 0 si no hubo nada. Etiquetas: `dia` `"15/11"`,
  `semana` `"01/11–07/11"`, `mes` `"nov 2026"`.
- `gasto_por_zona`: siempre las tres zonas.
- **`flete_mas_caro` / `flete_mas_barato`**: `{ monto, fecha, zona }` siempre; **`id_viaje`, `origen` y
  `destino` (dirección de la primera y la última parada) SOLO si el que pide tiene `VER_VIAJES` (o es el
  dueño)**: sin ese permiso esas claves **no vienen** (ausentes, no `null`). `null` sin finalizados con
  gasto. Empate: el más reciente.
- `por_tipo_servicio`: `tipo_servicio: null` = no declarado. `por_chofer`: solo viajes con chofer.
- `periodo_anterior`: el período de igual duración inmediatamente anterior; `null` en "Todo".
- Antes de contar se ponen al día los viajes vencidos / colgados (como en las listas).
- **`alertas`** (desde el 27-11-2026, ver [Notificaciones push y alertas](#notificaciones-push-y-alertas-de-la-pyme-desde-el-27-11-2026)):
  las alertas del historial cuya **fecha** cae en el rango.
  `{ "total": 7, "viajes_con_alertas": 5, "por_tipo": { "VIAJE_RECHAZADO": 2, "DESVIO": 5 }, "ultimo_viaje_alertado": 1612 }`.
  `por_tipo` solo trae los tipos con al menos una. `ultimo_viaje_alertado` (id del viaje de la alerta más
  reciente, o `null`) **solo con `VER_VIAJES`** (o dueño); sin ese permiso la clave no viene.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "desde debe ser una fecha YYYY-MM-DD válida" }` / `hasta ...` | Fecha inválida |
| 400 | `{ "error": "desde no puede ser posterior a hasta" }` | Rango al revés |
| 400 | `{ "error": "agrupar debe ser dia, semana, mes" }` | `agrupar` inválido |
| 400 | `{ "error": "El rango genera más de 400 intervalos: usá semana o mes" }` | Demasiados intervalos (p. ej. `dia` sobre años) |
| 403 | `{ "error": "No tenés permiso para ver los analytics de esta PyME" }` | Sin `ANALYTICS` |

---

### GET /api/choferes/mis-organizaciones

Las PyMEs a las que está vinculado el chofer.

**Autenticación:** Requerida — rol `CONDUCTOR`.

**Respuesta exitosa — 200:**
```json
[
  { "id_organizacion": 1, "nombre": "Distribuidora Norte", "fecha_alta": "2026-10-03T22:19:53.244Z" },
  { "id_organizacion": 2, "nombre": "Mayorista Sur", "fecha_alta": "2026-10-03T22:19:54.049Z" }
]
```
`[]` si no tiene vínculos.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 403 | `{ "error": "Acceso denegado" }` | La cuenta no es `CONDUCTOR` |

---

### GET /api/choferes/mis-organizaciones/:id/desvinculacion

**Vista previa** para el chofer de lo que pasaría al desvincularse de una PyME (`:id` = `id_organizacion`).
Misma forma que la [vista previa de la PyME](#get-apiorganizacionesidchoferesidconductordesvinculacion).

**Autenticación:** Requerida — rol `CONDUCTOR`, vinculado a esa PyME.

**Respuesta exitosa — 200:**
```json
{ "viajes_a_cancelar": [105], "en_curso": null, "series_a_borrar": [] }
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "id de PyME invalido" }` | `:id` inválido |
| 403 | `{ "error": "Acceso denegado" }` | La cuenta no es `CONDUCTOR` |
| 404 | `{ "error": "No hay un vinculo activo con ese chofer" }` | No está vinculado a esa PyME |

---

### DELETE /api/choferes/mis-organizaciones/:id

El chofer se desvincula de una PyME (`:id` = `id_organizacion`).

**Autenticación:** Requerida — rol `CONDUCTOR`.

**Respuesta exitosa — 200:**
```json
{ "mensaje": "Te desvinculaste de la PyME", "id_organizacion": 2, "viajes_cancelados": [105], "series_borradas": [] }
```
- Mismo efecto que desvincular desde la PyME: se cancelan tus viajes **no iniciados** con esa PyME y sus
  series activas con esa PyME pasan a `BORRADA`. **Con un viaje en curso con esa PyME se niega** (`409`) y
  no se toca nada: primero terminalo.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "id de PyME invalido" }` | `:id` inválido |
| 404 | `{ "error": "No hay un vinculo activo con ese chofer" }` | No estaba vinculado a esa PyME |
| 409 | `{ "error": "Tenés un viaje en curso con esta PyME: terminalo antes de desvincularte.", "en_curso": 101 }` | Tiene un viaje en curso con esa PyME |

---

### PUT /api/admin/organizaciones/:id/dueno

El **admin de Fleter** pone de dueño a un miembro **activo** de la PyME (soporte: el dueño perdió el
acceso, se fue la persona, etc.). Misma atomicidad que transferir. El dueño anterior, si sigue activo,
queda como miembro con todos los permisos.

**Autenticación:** Requerida — rol `ADMIN`.

**Body:**
```json
{ "id_usuario": 10 }
```

**Respuesta exitosa — 200:**
```json
{ "mensaje": "Dueño reasignado", "id_organizacion": 1, "id_dueno": 10, "dueno_anterior": 9 }
```
`dueno_anterior` es `null` si la PyME no tenía un dueño activo.

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "El usuario tiene que ser un miembro activo de la PyME" }` | No es miembro activo |
| 400 | `{ "error": "Ese usuario ya es el dueño de la PyME" }` | Ya es el dueño |
| 403 | `{ "error": "Acceso denegado" }` | La cuenta no es `ADMIN` |
| 404 | `{ "error": "PyME no encontrada" }` | La PyME no existe |
| 409 | `{ "error": "La PyME cambió de dueño mientras se procesaba tu pedido" }` | Carrera con otra transferencia |

---

## Notificaciones push y alertas de la PyME (desde el 27-11-2026)

Capacidad `push-alertas` en `/health`. Tres piezas:
1. **Tokens de push** de Expo por usuario (varios celulares por cuenta).
2. **Push** al chofer y a la PyME en cada evento del viaje (tabla de abajo).
3. **Historial de alertas** de la PyME: lo que la PyME tiene que mirar o resolver queda guardado, con
   "vista" **por usuario**, y llega en vivo por `alerta:nueva`.

El envío de push tiene un interruptor: `PUSH_HABILITADO` (apagado por defecto). **Con el push apagado el
historial se guarda igual** y `alerta:nueva` sale igual: web puede usarlo desde ya.

### POST /api/auth/push-token

Registra el token de Expo del celular. La app lo manda **cada vez que abre y al iniciar sesión** (si el
token cambió, se actualiza solo).

**Autenticación:** Requerida (cualquier rol).

**Body:**
```json
{ "token": "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]", "plataforma": "android" }
```
- `token`: `ExponentPushToken[...]` o `ExpoPushToken[...]` (lo que da `getExpoPushTokenAsync`).
- `plataforma` (opcional): `ios` | `android` | `web`.

**Respuesta — 200:** `{ "registrado": true }`. Idempotente.
- Un token es de **un** usuario: si otra cuenta lo registra en el mismo celular, pasa a esa cuenta.
- Hasta `PUSH_MAX_TOKENS_POR_USUARIO` (10) celulares por cuenta: se borran los más viejos.
- Si Expo responde que el token ya no existe (`DeviceNotRegistered`), el backend lo borra solo.

**Errores:** `400 { "error": "token invalido: tiene que ser un ExponentPushToken[...] de Expo" }`,
`400 { "error": "plataforma invalida: ios, android o web" }`, `401` sin token.

### DELETE /api/auth/push-token

Al **cerrar sesión**, para que ese celular deje de recibir los avisos de esa cuenta.

**Body:** `{ "token": "ExponentPushToken[...]" }` → **200** `{ "eliminado": true }` (o `false` si no
estaba o era de otra cuenta: no se toca). Borrar la cuenta (`DELETE /api/auth/cuenta`) borra todos sus
tokens.

### Formato del push

```json
{
  "title": "Viaje rechazado",
  "body": "Juan Perez rechazó el viaje del vie 04/12 10:00. Asignalo a otro chofer.",
  "sound": "default",
  "priority": "high",
  "data": { "tipo": "VIAJE_RECHAZADO", "id_viaje": 457, "id_organizacion": 7, "id_alerta": 31 }
}
```
- `data.tipo`: el tipo de aviso (columna "Tipo" de la tabla). `data.id_viaje` (o `null` en
  `CHOFER_DESVINCULADO` / `DESVINCULADO`), `data.id_organizacion` siempre, `data.id_alerta` solo si quedó
  en el historial, `data.id_serie` en `SERIE_ASIGNADA`. Al tocar la notificación, la app abre el viaje.
- Textos con voseo, fecha y hora de Buenos Aires. **Nunca precios** (se ven en la pantalla bloqueada).
- Nadie recibe push de su propia acción. En la PyME le llega al **dueño y a los miembros activos con
  `VER_VIAJES`** (o `GESTIONAR_VIAJES`), en todos sus celulares.
- Canal de Android: el default de Expo (si mobile quiere un `channelId` propio, se agrega).

### Qué se avisa y a quién

| Evento | Chofer (tipo) | PyME (tipo) | Historial |
|---|---|---|---|
| Viaje asignado (crear / reasignar) | `VIAJE_ASIGNADO` | — | — |
| Serie asignada | `SERIE_ASIGNADA` (uno solo, con la cantidad) | — | — |
| Viaje editado | `VIAJE_EDITADO` ("Volvé a confirmarlo" si estaba confirmado) | — | — |
| Reasignado a otro chofer | `VIAJE_DESASIGNADO` (al chofer anterior) | — | — |
| El chofer confirma | — | `VIAJE_CONFIRMADO` | — |
| El chofer rechaza | — | `VIAJE_RECHAZADO` | sí |
| El chofer inicia | — | `VIAJE_INICIADO` | — |
| El chofer termina (sale de la última) | — | `VIAJE_FINALIZADO` | — |
| Cancela el chofer | — | `VIAJE_CANCELADO_POR_CHOFER` | sí |
| Cancela la PyME | `VIAJE_CANCELADO` | — | — |
| Cancela Fleter (admin) | `VIAJE_CANCELADO` | `VIAJE_CANCELADO_POR_ADMIN` | sí |
| El chofer se desvincula | — | `CHOFER_DESVINCULADO` (uno solo, con los viajes cancelados) | sí |
| La PyME desvincula al chofer | `DESVINCULADO` (uno solo) | — | — |
| La PyME finaliza el viaje | `VIAJE_CERRADO` | — | — |
| Cierre automático de fin del día | `VIAJE_CERRADO` | `VIAJE_CERRADO_AUTOMATICO` | sí |
| Se habilita el cierre manual | — | `CIERRE_HABILITADO` | sí |
| Venció sin iniciarse | `VIAJE_VENCIDO` | `VIAJE_VENCIDO` | sí |
| **Recordatorio**: sigue sin confirmar 2 h antes | `RECORDATORIO_CONFIRMAR` | — | — |
| **Recordatorio**: abre la ventana de inicio | `VENTANA_ABIERTA` (o `RECORDATORIO_CONFIRMAR` si no confirmó) | — | — |
| **Por vencer**: 30 min antes del fin de la ventana sin iniciar | — | `VIAJE_POR_VENCER` | sí |
| Desvío de la ruta (una vez por episodio) | — | `DESVIO` | sí |
| Parada larga fuera de las paradas (una vez por episodio) | — | `PARADA_LARGA` | sí |

- La cancelación por desvinculación **no** manda un push por viaje: va uno solo (`CHOFER_DESVINCULADO` /
  `DESVINCULADO`) con la cantidad.
- Los recordatorios y el "por vencer" usan timers por viaje (como el vencimiento): se arman al crear,
  editar y reasignar, se cortan al iniciar / cancelar / rechazar, y al reiniciar el server solo se
  rearman los que todavía no pasaron (no se repiten). `RECORDATORIO_CONFIRMAR_MINUTOS` (120) y
  `AVISO_POR_VENCER_MINUTOS` (30, antes del fin de la ventana = `ventana_inicio_hasta`).
- Desvío: el primer ping desviado de cada episodio (volver a la ruta lo cierra). Parada larga: una vez por
  detención (moverse la cierra).

### WebSocket — `viaje:por_vencer`

A la PyME (sala de viajes) y al chofer, 30 min antes de `ventana_inicio_hasta` si el viaje sigue
`ASIGNADO` o `CONFIRMADO`:
```json
{ "id_viaje": 457, "id_organizacion": 7, "estado": "CONFIRMADO", "vence_en": "2026-12-04T14:30:00.000Z" }
```

### WebSocket — `alerta:nueva`

A la sala de viajes de la PyME (dueño y `VER_VIAJES`) cada vez que se guarda una alerta. Mismo objeto que
devuelve el listado:
```json
{
  "id_alerta": 31, "id_organizacion": 7, "id_viaje": 457, "id_parada": null,
  "tipo": "VIAJE_RECHAZADO",
  "mensaje": "Juan Perez rechazó el viaje del vie 04/12 10:00. Asignalo a otro chofer.",
  "datos": null, "fecha": "2026-12-03T18:02:11.000Z", "vista": false
}
```
`datos`: `{ distancia_metros }` en `DESVIO`, `{ minutos_detenido }` en `PARADA_LARGA`,
`{ vence_en, estado }` en `VIAJE_POR_VENCER`; `null` en el resto. El chofer **no** recibe alertas.

### GET /api/organizaciones/:id/alertas

El historial de alertas de la PyME, las más nuevas primero.

**Autenticación:** Requerida — `VER_VIAJES` (o dueño).

**Query:** `page` (1), `limit` (30, máximo 100), `solo_no_vistas` (`true` = las que **este usuario** no
vio), `id_viaje`, `tipo` (uno de los tipos de la columna "Historial").

**Respuesta — 200:**
```json
{ "alertas": [ { "id_alerta": 31, "tipo": "VIAJE_RECHAZADO", "mensaje": "...", "vista": false, "...": "..." } ],
  "total": 12, "no_vistas": 3, "page": 1, "limit": 30 }
```
- `total`: con los filtros aplicados. `no_vistas`: las no vistas por este usuario en toda la PyME (para
  el globito), sin filtros.
- "Vista" es **por usuario**: que la vea el dueño no la marca para otro miembro.

**Errores:** `400` query inválida, `403 "No tenés permiso para ver los viajes de esta PyME"`.

### PATCH /api/organizaciones/:id/alertas/vistas

**Autenticación:** Requerida — `VER_VIAJES` (o dueño).

**Body:** `{ "ids": [31, 32] }` **o** `{ "todas": true }` (una de las dos).

**Respuesta — 200:** `{ "marcadas": 2, "no_vistas": 1 }`. Idempotente; ids de otra PyME se ignoran.

**Errores:** `400` sin `ids` ni `todas`, con las dos, o `ids` vacío.

### `alertas_count` en el viaje

Las listas, el detalle y las respuestas de crear / editar / reasignar del viaje **de la PyME** traen
`alertas_count` (cuántas alertas tiene ese viaje). El chofer no lo recibe.

### Alertas en analytics

`GET /api/organizaciones/:id/analytics` suma `alertas` (ver esa sección), sobre la **fecha de la
alerta** dentro del rango.

---

## Duración estimada, manejo y peón (Paso 3)

Toda llamada a Google pasa por una capa única (Routes API). El paso 3 cambia **cómo se estima la
duración**, separa el tiempo de **manejo** del de **peón** (carga / descarga), estimados y reales, por
viaje y por parada, y guarda la distancia estimada y la real. **El precio no cambia.**

<a id="algoritmo-de-duración-estimada"></a>
### Algoritmo de duración estimada

- Arranca en `fecha_programada` (si no hay, o ya pasó, en "ahora").
- En **cada** parada (origen, intermedias y destino) suma `TIEMPO_PEON_MINUTOS` (default 30) de **peón**.
- Cada tramo es **manejo**, calculado con el tráfico de su hora de salida = llegada a la parada anterior
  + peón. Los tramos se piden en orden: cada uno depende del anterior.

Ejemplo, A → B → C a las 10:00:

| Parada | Llega | Peón | Sale | Manejo del tramo que llega |
|---|---|---|---|---|
| A (origen) | 10:00 | 30 min | 10:30 | — |
| B | 11:10 | 30 min | 11:40 | A→B saliendo 10:30: 40 min |
| C (destino) | 12:05 | 30 min | 12:35 | B→C saliendo 11:40: 25 min |

**Total 2 h 35 = manejo 1 h 05 + peón 1 h 30.** `duracion_estimada_horas` (y `duracion_estimada` en
minutos) es ese **total**. El precio se sigue calculando con el **manejo** (`desglose.tiempo_horas`) y la
distancia, igual que antes; lo único que cambia es que el manejo ahora tiene tráfico.

### Errores de Google — nunca valores inventados

Crear un viaje, editarlo (si cambian paradas o fecha) y `estimar-costo` responden:

| Status | Body | Causa |
|---|---|---|
| 400 | `{ "error": "No hay una ruta en auto entre la parada 1 y la parada 2. Revisá las direcciones." }` | Google no encuentra una ruta en auto entre dos paradas consecutivas |
| 503 | `{ "error": "No se pudo calcular la ruta. Probá de nuevo en unos minutos." }` | Google no respondió (caído, timeout, key inválida o sin cuota). No se creó ni modificó nada |

Antes, si Google fallaba, se guardaba en silencio 10 km / 0,5 h por tramo. Eso ya no existe. En el
tracking en vivo, si Google falla, **no se emite** `eta:actualizar` en ese ciclo (antes se estimaba por
línea recta) y un desvío mantiene la ruta anterior.

### Bloques `estimado` y `real` (por viaje)

Las listas y el detalle de la PyME y del chofer, la respuesta de crear y de editar, el admin (lista y
detalle) y `viaje:finalizado` suman:

| Campo | Qué es |
|---|---|
| `estimado` | `{ manejo_horas, peon_horas, total_horas, distancia_km }`. `null` en viajes anteriores al Paso 3. |
| `real` | Lo mismo, medido. **`null` mientras el viaje no terminó.** En un `FINALIZADO`, el viaje entero; en un `CANCELADO` en curso, lo medido hasta la cancelación; en uno que nunca arrancó, `null`. |

En horas (los nombres llevan la unidad). La fila del viaje trae además las columnas
`manejo_estimado_horas`, `peon_estimado_horas`, `distancia_estimada_km`, `manejo_real_horas`,
`peon_real_horas` y `distancia_real_km` (la distancia real es la del GPS).

### Tiempos por parada

Cada parada trae, además de sus columnas (`llegada_estimada`, `salida_estimada`, `llegada_real`,
`salida_real` y los `*_horas`), los campos en **minutos**:

| Campo | Qué es |
|---|---|
| `peon_estimado_min` | Peón estimado en esta parada |
| `manejo_estimado_min` / `distancia_estimada_km` | Manejo / distancia estimados del tramo que **llega** a esta parada (`null` en la primera) |
| `peon_real_min` | `salida_real − llegada_real` (en un cancelado estando en la parada: hasta la cancelación) |
| `manejo_real_min` | `llegada_real − salida_real` de la parada anterior |
| `diferencia_min` | `llegada_real − llegada_estimada` (positivo = llegó tarde). `null` mientras no llegó |

Detalle real de un viaje de 4 paradas finalizado (recortado; el test hace las paradas en segundos, por
eso los reales son chicos):
```json
{
  "id_viaje": 888,
  "estado": "FINALIZADO",
  "duracion_estimada_horas": 2.343333333333333,
  "manejo_estimado_horas": 0.3433333333333334,
  "peon_estimado_horas": 2,
  "distancia_estimada_km": 4.085,
  "manejo_real_horas": 0.002185277777777778,
  "peon_real_horas": 0.001925277777777778,
  "distancia_real_km": null,
  "duracion_estimada": 141,
  "duracion_real": 0,
  "estimado": {
    "manejo_horas": 0.3433333333333334,
    "peon_horas": 2,
    "total_horas": 2.3433333333333333,
    "distancia_km": 4.085
  },
  "real": {
    "manejo_horas": 0.002185277777777778,
    "peon_horas": 0.001925277777777778,
    "total_horas": 0.0041105555555555565,
    "distancia_km": null
  }
}
```
Una parada de ese viaje:
```json
{
  "id_parada": 1801,
  "orden": 2,
  "direccion": "Tribunales, CABA",
  "estado": "ENTREGADO",
  "fecha_entrega": "2026-10-09T21:36:55.614Z",
  "llegada_estimada": "2026-10-09T22:18:09.777Z",
  "salida_estimada": "2026-10-09T22:48:09.777Z",
  "peon_estimado_horas": 0.5,
  "manejo_estimado_horas": 0.1566666666666667,
  "distancia_estimada_km": 1.825,
  "llegada_real": "2026-10-09T21:36:55.614Z",
  "salida_real": "2026-10-09T21:36:56.797Z",
  "peon_real_horas": 0.0003286111111111111,
  "manejo_real_horas": 0.0009641666666666667,
  "peon_estimado_min": 30,
  "manejo_estimado_min": 9,
  "peon_real_min": 0,
  "manejo_real_min": 0,
  "diferencia_min": -41
}
```
Un viaje cancelado por la PyME **manejando** hacia la parada 2 (el tramo parcial suma al manejo del
viaje, no a la parada):
```json
{
  "estado": "CANCELADO",
  "causa_cancelacion": "ORGANIZACION",
  "estimado": {
    "manejo_horas": 0.2422222222222222,
    "peon_horas": 1,
    "total_horas": 1.2422222222222221,
    "distancia_km": 4.337
  },
  "real": {
    "manejo_horas": 0.0006897222222222222,
    "peon_horas": 0.0004258333333333333,
    "total_horas": 0.0011155555555555554,
    "distancia_km": null
  }
}
```

<a id="cambio-de-contrato-para-mobile"></a>
### Cambio de contrato para mobile (viajes de PyME)

Para medir la llegada y la salida de **cada** parada, el ciclo en curso cambió:

1. **Botón "Salir" en cada parada:** [`POST /api/choferes/viajes/:id/salir`](#post-apichoferesviajesidsalir)
   (sin body). Iniciar = llegaste a la parada 1; "Salir" = te vas de la parada en la que estás.
2. **Confirmar parada** = llegaste a la **siguiente** parada (solo en `EN_RUTA`, en orden). Pasa a
   `DESCARGANDO`, que ahora significa "en una parada" (carga o descarga).
3. **Confirmar la última ya NO finaliza el viaje**: lo finaliza "Salir" de la última.
4. **`PATCH /api/viajes/:id/estado` ya no aplica** a viajes de PyME: responde `400`.

```
iniciar (parada 1) → CARGANDO ─salir→ EN_RUTA ─confirmar parada 2→ DESCARGANDO ─salir→ EN_RUTA ─ … ─confirmar última→ DESCARGANDO ─salir→ FINALIZADO
```

Los viajes del marketplace (legacy) no cambian.

**Paso 4 (lugares y series), también para mobile:**

5. Las paradas que recibe el chofer (REST y sockets) **no** traen `id_lugar` ni `lugar`: solo
   dirección y coordenadas. Nada cambia en cómo se muestran.
6. Una [serie](#series-de-viajes) genera muchos viajes de una vez y el chofer recibe **un solo**
   evento [`serie:asignada`](#websocket--serieasignada-y-seriecancelada) con todos (no un
   `viaje:asignado` por cada uno). Los viajes de una serie se listan, confirman y rechazan **uno por
   uno** como cualquier otro, y traen `id_serie` (null en un viaje suelto).

**Pedido del front 20-10-2026, también para mobile:**

7. **Sin condiciones especiales** en los viajes de PyME: los viajes (REST y sockets) ya **no** traen
   `condiciones_requeridas`, y confirmar acepta **cualquier** vehículo propio (aunque el viaje sea viejo
   y tenga condiciones guardadas). Un cliente que todavía haga `.map` sobre `condiciones_requeridas`
   tiene que tolerar que no venga.
8. Los viajes traen **`motivo`** (para qué es el viaje, 1 a 120 caracteres) y `descripcion` (las
   indicaciones). Los dos son obligatorios al crear; `motivo` es `null` en viajes anteriores al cambio.
9. Las condiciones del **vehículo** (`/api/conductores/mis-vehiculos`) siguen igual: son opcionales y
   son del marketplace; el ciclo de la PyME no las usa.

---

## Viaje interno — la PyME asigna, el chofer confirma (Paso 2)

Ciclo nuevo del viaje: una **PyME** crea el viaje y lo asigna **directo** a un chofer vinculado; el
chofer lo **confirma** (eligiendo con qué vehículo) o lo **rechaza**, lo **inicia en el origen** y lo
ejecuta. Reemplaza al marketplace, que queda dormido (ver [Flags](#flags--lo-que-queda-dormido)).

> **Precio v2:** el precio, los datos que declara la PyME (servicio, ayudantes, factura A, peajes,
> carga, acceso por parada), `estimar-precio`, el feedback del precio pagado y lo que el chofer ya
> **no** recibe (precios, tarifas, datos del creador) están en [Precio v2](#precio-v2). Donde los
> ejemplos de esta sección muestran `precio_estimado` / `precio_real` / `desglose` al chofer o la
> forma v1 del desglose, vale lo de esa sección.

**Estados del ciclo:**

```
ASIGNADO ──confirmar──▶ CONFIRMADO ──iniciar──▶ CARGANDO ──salir──▶ EN_RUTA ◀──salir── DESCARGANDO ──salir (última)──▶ FINALIZADO
                                                                       └──confirmar parada──▶┘
   │  ▲                     │  │
   │  └──reasignar/editar───┘  │
   ├──rechazar──▶ RECHAZADO    │
   ├──────────────────────────┴──▶ VENCIDO   (la ventana de inicio cerró)
   └── cancelar ──▶ CANCELADO   (desde cualquier estado no final; el chofer solo antes de iniciar)
```

Finales: `RECHAZADO`, `VENCIDO`, `CANCELADO`, `FINALIZADO`. No existe `EN_CAMINO_A_ORIGEN`: el chofer
inicia el viaje **estando en el origen** y pasa directo a `CARGANDO`. Desde el Paso 3 el viaje en curso
se recorre **parada por parada** (ver [Cambio de contrato para mobile](#cambio-de-contrato-para-mobile))
y `PATCH /api/viajes/:id/estado` no aplica a estos viajes.

| Desde | Hacia | Quién | Cómo |
|---|---|---|---|
| — | `ASIGNADO` | PyME | [`POST /api/organizaciones/:id/viajes`](#post-apiorganizacionesidviajes) |
| `ASIGNADO` | `CONFIRMADO` | Chofer | [`POST /api/choferes/viajes/:id/confirmar`](#post-apichoferesviajesidconfirmar) |
| `ASIGNADO` | `RECHAZADO` | Chofer | [`POST /api/choferes/viajes/:id/rechazar`](#post-apichoferesviajesidrechazar) |
| `ASIGNADO` / `CONFIRMADO` | `ASIGNADO` | PyME | reasignar o editar (si estaba `CONFIRMADO`, hay que reconfirmar) |
| `CONFIRMADO` | `CARGANDO` | Chofer | [`POST /api/choferes/viajes/:id/iniciar`](#post-apichoferesviajesidiniciar) (única forma) |
| `CARGANDO` / `DESCARGANDO` | `EN_RUTA` | Chofer | salir de la parada actual ([`POST /api/choferes/viajes/:id/salir`](#post-apichoferesviajesidsalir)) |
| `EN_RUTA` | `DESCARGANDO` | Chofer | llegar a la **siguiente** parada ([`POST /api/viajes/:id/confirmar-parada`](#post-apiviajesidconfirmar-parada)) |
| `DESCARGANDO` | `FINALIZADO` | Chofer | salir de la **última** parada (`POST /api/choferes/viajes/:id/salir`) |
| `ASIGNADO` / `CONFIRMADO` | `CANCELADO` | Chofer, PyME, admin | cancelar, o desvincular al chofer |
| `CARGANDO` / `EN_RUTA` / `DESCARGANDO` | `CANCELADO` | PyME, admin | el chofer **no** puede cancelar en curso |
| `ASIGNADO` / `CONFIRMADO` | `VENCIDO` | Sistema | la ventana de inicio cerró |

**Ventana de inicio.** El chofer puede iniciar entre `fecha_programada − VENTANA_INICIO_ANTES_MINUTOS`
y `fecha_programada + VENTANA_INICIO_DESPUES_MINUTOS` (60 y 90 min por default: un viaje a las 10:00 se
inicia de 9:00 a 11:30). Si la ventana cierra y el viaje sigue `ASIGNADO` o `CONFIRMADO`, pasa a
**`VENCIDO`** (final). El backend lo hace solo (por timer, al arrancar y al leer o accionar sobre el
viaje); el front ve `estado: "VENCIDO"` y `vencido: true`, y recibe `viaje:vencido`.

**Quién ve qué.**
- La **PyME** ve todos los viajes de su organización, los haya creado quien sea, por
  `/api/organizaciones/:id/viajes` (leer: `VER_VIAJES`; cambiar: `GESTIONAR_VIAJES`; ver [Dueño y permisos](#dueño-y-permisos); un `CLIENTE` sin membresía recibe `403`).
  Un viaje de **otra** PyME da `404 { "error": "Viaje no encontrado" }`, exista o no.
- El **chofer** ve solo sus viajes, de todas sus PyMEs, por `/api/choferes/viajes`, cada uno con el
  nombre de la PyME. Una PyME nunca ve los viajes que el chofer hace para otra.
- Las rutas viejas **no** sirven para los viajes de PyME: `GET /api/viajes/mis-viajes` no los lista, y
  `GET /api/viajes/:id` le da `403` al miembro (solo lo abre el chofer asignado).

**Forma del viaje.** Las listas y el detalle devuelven la fila del viaje más:
- `organizacion` `{ id_organizacion, nombre, cuit }`, `creador` `{ id_usuario, nombre, apellido }`,
  `conductor` `{ id_conductor, id_usuario, nombre, apellido, telefono }` (o `null`), `vehiculo` (`null`
  hasta que el chofer confirma) y `paradas` (con `id_parada`, ordenadas). **No** trae
  `condiciones_requeridas` (pedido del front 20-10-2026: el ciclo de la PyME no tiene condiciones).
- `motivo` (para qué es el viaje; `null` en viajes anteriores al 20-10-2026) y `descripcion` (las
  indicaciones para el chofer).
- `metodo_cobro` (copiado del vínculo con el chofer), `fecha_confirmacion`, `fecha_rechazo`,
  `causa_cancelacion` (`CHOFER` | `ORGANIZACION` | `ADMIN` | `DESVINCULACION`) y `motivo_cancelacion`.
- Paso 3: `estimado` / `real` y, en cada parada, sus tiempos (ver
  [Manejo y peón](#duración-estimada-manejo-y-peón-paso-3)).
- Los campos calculados de siempre: `duracion_estimada` (min), `duracion_real`, `duracion_carga`,
  `duracion_descarga`, `duracion_aproximacion_origen` (siempre `0` en este ciclo: el viaje se inicia en
  el origen), `puntualidad_inicio` (contra `fecha_programada`, medida en la llegada al origen =
  el inicio), `vencido` y `remito_url` (solo `FINALIZADO`). El detalle suma `ruta_planeada`.
- **`ventana_inicio_desde`** y **`ventana_inicio_hasta`** (ISO, desde el 27-11-2026, pedido de mobile
  #5): entre cuándo y cuándo el chofer puede tocar **Iniciar** = `fecha_programada` −
  `VENTANA_INICIO_ANTES_MINUTOS` y + `VENTANA_INICIO_DESPUES_MINUTOS` (los dos bordes incluidos). Pasado
  `ventana_inicio_hasta`, un viaje `ASIGNADO` o `CONFIRMADO` vence. Vienen en las listas y el detalle de la
  PyME y del chofer, y en `viaje:asignado`, `viaje:editado` y `serie:asignada`. La app no tiene que
  calcularla: usá estos dos campos para mostrar "podés iniciar de 9:00 a 11:30" y habilitar el botón.
- `historial_estados`: una fila por cambio de estado (`origen` `CLIENTE` = la PyME, `CONDUCTOR` = el
  chofer, `ADMIN`, `SISTEMA`).

**Errores de carrera.** Si dos acciones compiten por el mismo viaje (p. ej. el chofer confirma mientras
la PyME cancela), gana una y la otra recibe
`409 { "error": "El viaje cambio de estado mientras se procesaba tu pedido: volve a cargarlo" }`.
En el caso secuencial (el estado ya no lo permite) la respuesta es un `400` que dice el estado actual.

---

### POST /api/organizaciones/:id/viajes

La PyME crea un viaje asignado a un chofer vinculado. Queda **`ASIGNADO`**, sin vehículo: el vehículo
lo elige el chofer al confirmar.

**Autenticación:** Requerida — `GESTIONAR_VIAJES` (o el dueño).

**Body:**
```json
{
  "id_conductor": 34,
  "fecha_programada": "2026-10-05T13:00:00.000Z",
  "paradas": [
    { "lat": -34.6037, "lng": -58.3816, "direccion": "Plaza de Mayo, CABA" },
    { "lat": -34.5895, "lng": -58.3974, "direccion": "Recoleta, CABA" }
  ],
  "motivo": "Reposición sucursal Pilar",
  "descripcion": "Portón azul, tocar timbre"
}
```
- `id_conductor`: el `id_conductor` de [`GET /api/organizaciones/:id/choferes`](#get-apiorganizacionesidchoferes).
- `motivo` (**obligatorio**): para qué es el viaje. Texto libre, se guarda sin espacios en los bordes,
  1 a 120 caracteres.
- `descripcion` (**obligatoria**): las indicaciones para el chofer, 1 a 500 caracteres (mismo trim).
- `condiciones_requeridas`: ya **no existe** en este ciclo. Si llega (un cliente viejo), se ignora sin error.
- `paradas`: mismo formato que la ruta vieja. La primera parada es el **origen**
  (ahí se inicia el viaje). `zona` se acepta y se ignora (la calcula el servidor). Entre 2 y
  `MAX_PARADAS_POR_VIAJE` (default 10) paradas.
- **Paso 4:** cada parada puede ser `{ "id_lugar": 40 }` (un [lugar guardado](#lugares-guardados) de
  la PyME) en vez de coordenadas: se **copian** su dirección y coordenadas a la parada y la parada
  guarda `id_lugar`. La PyME ve `parada.lugar = { id_lugar, nombre, activo }` (`null` si la parada no
  vino de un lugar); el chofer nunca. Lo mismo en el `PUT` de edición.
- `fecha_programada`: futura, con al menos `ANTICIPACION_MINIMA_MINUTOS` de anticipación (mismo mensaje
  que la ruta vieja).
- El precio sale del mismo cálculo de siempre; la duración, del [algoritmo nuevo](#algoritmo-de-duración-estimada).
  Todo antes de escribir: si Google falla no se crea nada. `metodo_cobro` se copia del vínculo.

**Respuesta exitosa — 201** (viaje real de una corrida del test; `ruta_planeada` recortada):
```json
{
  "id_viaje": 882,
  "id_cliente": 300,
  "id_conductor": 287,
  "id_vehiculo": null,
  "id_empresa": null,
  "zona": "CABA",
  "tarifa_hora": 5000,
  "tarifa_km": null,
  "distancia_provincia": null,
  "tiempo_capital": null,
  "duracion_estimada_horas": 1.244722222222222,
  "fecha_programada": "2026-10-09T21:38:09.241Z",
  "descripcion": "Portón azul, tocar timbre",
  "motivo": "Reposición sucursal Pilar",
  "estado": "ASIGNADO",
  "fecha_inicio": null,
  "puntualidad_inicio": null,
  "fecha_llegada_origen": null,
  "fecha_reserva": null,
  "iniciado_por": null,
  "precio_estimado": 1223.611111111111,
  "precio_real": null,
  "creado_en": "2026-10-09T21:36:10.010Z",
  "motivo_cancelacion": null,
  "cancelado_por_admin_id": null,
  "id_organizacion": 127,
  "id_creador": 611,
  "metodo_cobro": "CALCULO_PLATAFORMA",
  "fecha_confirmacion": null,
  "fecha_rechazo": null,
  "causa_cancelacion": null,
  "manejo_estimado_horas": 0.2447222222222222,
  "peon_estimado_horas": 1,
  "distancia_estimada_km": 4.337,
  "manejo_real_horas": null,
  "peon_real_horas": null,
  "distancia_real_km": null,
  "paradas": [
    {
      "id_parada": 1785,
      "id_viaje": 882,
      "orden": 1,
      "direccion": "Plaza de Mayo, CABA",
      "latitud": -34.6037,
      "longitud": -58.3816,
      "qr_token": "cmv1hj1220000x9u4giaqa3je",
      "estado": "PENDIENTE",
      "fecha_entrega": null,
      "llegada_estimada": "2026-10-09T21:38:09.241Z",
      "salida_estimada": "2026-10-09T22:08:09.241Z",
      "peon_estimado_horas": 0.5,
      "manejo_estimado_horas": null,
      "distancia_estimada_km": null,
      "llegada_real": null,
      "salida_real": null,
      "peon_real_horas": null,
      "manejo_real_horas": null,
      "peon_estimado_min": 30,
      "manejo_estimado_min": null,
      "peon_real_min": null,
      "manejo_real_min": null,
      "diferencia_min": null
    },
    {
      "id_parada": 1786,
      "id_viaje": 882,
      "orden": 2,
      "direccion": "Recoleta, CABA",
      "latitud": -34.5895,
      "longitud": -58.3974,
      "qr_token": "cmv1hj1220001x9u417vgap6v",
      "estado": "PENDIENTE",
      "fecha_entrega": null,
      "llegada_estimada": "2026-10-09T22:22:50.241Z",
      "salida_estimada": "2026-10-09T22:52:50.241Z",
      "peon_estimado_horas": 0.5,
      "manejo_estimado_horas": 0.2447222222222222,
      "distancia_estimada_km": 4.337,
      "llegada_real": null,
      "salida_real": null,
      "peon_real_horas": null,
      "manejo_real_horas": null,
      "peon_estimado_min": 30,
      "manejo_estimado_min": 15,
      "peon_real_min": null,
      "manejo_real_min": null,
      "diferencia_min": null
    }
  ],
  "organizacion": {
    "id_organizacion": 127,
    "nombre": "PyME A 1791581743355",
    "cuit": "30743405079"
  },
  "creador": {
    "id_usuario": 611,
    "nombre": "Pym1",
    "apellido": "Vin"
  },
  "vehiculo": null,
  "historial_estados": [
    {
      "id_historial": 2706,
      "id_viaje": 882,
      "estado": "ASIGNADO",
      "fecha": "2026-10-09T21:36:10.478Z",
      "id_usuario": 611,
      "origen": "CLIENTE"
    }
  ],
  "estimado": {
    "manejo_horas": 0.2447222222222222,
    "peon_horas": 1,
    "total_horas": 1.2447222222222223,
    "distancia_km": 4.337
  },
  "real": null,
  "conductor": {
    "id_conductor": 287,
    "id_usuario": 614,
    "nombre": "Cho1",
    "apellido": "Vin",
    "telefono": "+5491133550004"
  },
  "duracion_estimada": 75,
  "duracion_real": null,
  "duracion_carga": null,
  "duracion_descarga": null,
  "duracion_aproximacion_origen": null,
  "vencido": false,
  "remito_url": null,
  "ruta_planeada": [
    [
      -58.38162,
      -34.60361
    ],
    [
      -58.38125,
      -34.60359
    ],
    "... (60 puntos [lng, lat])"
  ],
  "desglose_estimado": {
    "precio_por_tiempo": 1223.611111111111,
    "precio_por_distancia": null,
    "tiempo_horas": 0.24472222222222223,
    "distancia_km": 4.337,
    "tiempo_capital": 0.24472222222222223,
    "distancia_provincia": null,
    "fraccion_caba": 1,
    "tarifa_hora": 5000,
    "tarifa_km": null,
    "es_hora_pico": true
  }
}
```
- `ruta_planeada` sale de la **misma** estimación (las polilíneas de los tramos), ya no es `null`.
- `duracion_estimada` / `duracion_estimada_horas` = manejo + peón; `estimado`, `real` (`null`) y los
  tiempos por parada: ver [Manejo y peón](#duración-estimada-manejo-y-peón-paso-3).

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{"error": "El chofer no esta vinculado a esta PyME"}` | El chofer no tiene vínculo activo con esta PyME |
| 400 | `{ "error": "El chofer no tiene vehiculos propios registrados" }` | El chofer no tiene vehículos **propios** (la flota de empresas no cuenta) |
| 400 | `{ "error": "motivo es requerido" }` / `"motivo no puede estar vacio"` / `"motivo puede tener como máximo 120 caracteres"` | `motivo` ausente, vacío (o solo espacios) o largo |
| 400 | `{ "error": "descripcion es requerida" }` / `"descripcion no puede estar vacia"` / `"descripcion puede tener como máximo 500 caracteres"` | Ídem `descripcion` |
| 400 | `{ "error": "id_conductor es requerido" }` / errores de `paradas` / `fecha_programada` | Body inválido |
| 400 | `{ "error": "Un viaje puede tener como máximo 10 paradas" }` | Más de `MAX_PARADAS_POR_VIAJE` paradas |
| 400 | `{ "error": "El lugar 42 no existe o no esta activo" }` | Un `id_lugar` borrado, inexistente o de otra PyME (mismo mensaje) |
| 400 | `{ "error": "Cada parada lleva id_lugar o lat y lng, no las dos cosas" }` | Una parada con `id_lugar` y coordenadas |
| 403 | `{"error": "La PyME esta suspendida: no puede crear ni modificar viajes"}` | La PyME está `SUSPENDIDA` |
| 400 | `{ "error": "No hay una ruta en auto entre la parada 1 y la parada 2. Revisá las direcciones." }` | Google no encuentra una ruta en auto entre dos paradas consecutivas |
| 503 | `{ "error": "No se pudo calcular la ruta. Probá de nuevo en unos minutos." }` | Google no respondió (caído, timeout, key inválida o sin cuota). No se creó ni modificó nada |

Emite `viaje:asignado` al chofer y a la sala de la PyME.

---

### GET /api/organizaciones/:id/viajes

Todos los viajes de la PyME (de cualquier miembro). Antes de responder, vence los que tengan la ventana
cerrada.

**Autenticación:** Requerida — `VER_VIAJES` (o el dueño).

**Query (opcional, uno de los dos):**
- `grupo`: `activos` (no finales) | `en_curso` (`CARGANDO`, `EN_RUTA`, `DESCARGANDO`) | `historial` (finales)
- `estado`: un estado del ciclo (`ASIGNADO`, `CONFIRMADO`, ..., `VENCIDO`)

**Respuesta exitosa — 200:** array de viajes, más reciente primero. Un elemento real (recortado):
```json
{
  "id_viaje": 460,
  "id_cliente": 172,
  "id_conductor": 189,
  "id_vehiculo": 204,
  "id_empresa": null,
  "zona": "CABA",
  "tarifa_hora": 3500,
  "tarifa_km": null,
  "distancia_provincia": null,
  "tiempo_capital": null,
  "duracion_estimada_horas": 0.5,
  "fecha_programada": "2026-10-04T05:02:57.061Z",
  "descripcion": "Portón azul, tocar timbre",
  "motivo": "Reposición sucursal Pilar",
  "estado": "CANCELADO",
  "fecha_inicio": null,
  "puntualidad_inicio": null,
  "fecha_llegada_origen": null,
  "fecha_reserva": null,
  "iniciado_por": null,
  "precio_estimado": 1750,
  "precio_real": null,
  "creado_en": "2026-10-04T02:02:57.545Z",
  "motivo_cancelacion": null,
  "cancelado_por_admin_id": null,
  "id_organizacion": 77,
  "id_creador": 369,
  "metodo_cobro": "CALCULO_PLATAFORMA",
  "fecha_confirmacion": "2026-10-04T02:02:58.665Z",
  "fecha_rechazo": null,
  "causa_cancelacion": "ORGANIZACION",
  "paradas": [
    {
      "id_parada": 924,
      "id_viaje": 460,
      "orden": 1,
      "direccion": "Plaza de Mayo, CABA",
      "latitud": -34.6037,
      "longitud": -58.3816,
      "estado": "PENDIENTE",
      "fecha_entrega": null
    },
    {
      "id_parada": 925,
      "id_viaje": 460,
      "orden": 2,
      "direccion": "Recoleta, CABA",
      "latitud": -34.5895,
      "longitud": -58.3974,
      "estado": "PENDIENTE",
      "fecha_entrega": null
    }
  ],
  "organizacion": {
    "id_organizacion": 77,
    "nombre": "PyME A 1791079343293",
    "cuit": "30343343074"
  },
  "creador": {
    "id_usuario": 369,
    "nombre": "Pym1",
    "apellido": "Vin"
  },
  "vehiculo": {
    "id_vehiculo": 204,
    "patente": "V329301",
    "marca": "Fiat",
    "modelo": "Fiorino",
    "anio": 2020,
    "color": "Blanco",
    "tipo_vehiculo": "Utilitario"
  },
  "historial_estados": [
    {
      "id_historial": 1368,
      "id_viaje": 460,
      "estado": "ASIGNADO",
      "fecha": "2026-10-04T02:02:57.761Z",
      "id_usuario": 369,
      "origen": "CLIENTE"
    },
    {
      "id_historial": 1369,
      "id_viaje": 460,
      "estado": "CONFIRMADO",
      "fecha": "2026-10-04T02:02:58.882Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    },
    {
      "id_historial": 1376,
      "id_viaje": 460,
      "estado": "CANCELADO",
      "fecha": "2026-10-04T02:03:06.867Z",
      "id_usuario": 369,
      "origen": "CLIENTE"
    }
  ],
  "conductor": {
    "id_conductor": 189,
    "id_usuario": 373,
    "nombre": "Cho1",
    "apellido": "Vin",
    "telefono": "+5491132930004"
  },
  "duracion_estimada": 30,
  "duracion_real": null,
  "duracion_carga": null,
  "duracion_descarga": null,
  "duracion_aproximacion_origen": null,
  "vencido": false,
  "remito_url": null
}
```

**Errores posibles:** `400 { "error": "Estado invalido" }`, `400` con un `grupo` inválido, `403` si no
sos miembro.

---

### GET /api/organizaciones/:id/viajes/:idViaje

Detalle de un viaje de la PyME, con `ruta_planeada` (`[[lng, lat], ...]` o `null`) y
`ultima_posicion`.

- `ultima_posicion` (20-12-2026): `{ "lat": -34.6037, "lng": -58.3816, "timestamp": 1766300000000 }`
  = el último ping GPS del chofer, para dibujar el camión apenas se abre el viaje (después
  lo mueve `mapa:actualizar`, con el mismo formato). `timestamp` es el del celular, en ms.
  Solo en un viaje en curso (`CARGANDO`, `EN_RUTA`, `DESCARGANDO`); `null` en cualquier
  otro estado, si todavía no llegó ningún ping, si el último tiene más de 2 h o si Redis
  no responde (el detalle nunca espera más de 0,5 s por esto). No está en la lista ni en
  el detalle del chofer.

**Autenticación:** Requerida — `VER_VIAJES` (o el dueño).

**Respuesta exitosa — 200** (viaje real `FINALIZADO`, recortado):
```json
{
  "id_viaje": 464,
  "id_cliente": 172,
  "id_conductor": 189,
  "id_vehiculo": 204,
  "id_empresa": null,
  "zona": "CABA",
  "tarifa_hora": 3500,
  "tarifa_km": null,
  "distancia_provincia": null,
  "tiempo_capital": 0,
  "duracion_estimada_horas": 0.5,
  "fecha_programada": "2026-10-04T02:05:08.761Z",
  "descripcion": "Portón azul, tocar timbre",
  "motivo": "Reposición sucursal Pilar",
  "estado": "FINALIZADO",
  "fecha_inicio": "2026-10-04T02:03:11.939Z",
  "puntualidad_inicio": "A_TIEMPO",
  "fecha_llegada_origen": "2026-10-04T02:03:11.939Z",
  "fecha_reserva": null,
  "iniciado_por": "CONDUCTOR",
  "precio_estimado": 1750,
  "precio_real": 0,
  "creado_en": "2026-10-04T02:03:09.271Z",
  "motivo_cancelacion": null,
  "cancelado_por_admin_id": null,
  "id_organizacion": 77,
  "id_creador": 369,
  "metodo_cobro": "CALCULO_PLATAFORMA",
  "fecha_confirmacion": "2026-10-04T02:03:10.454Z",
  "fecha_rechazo": null,
  "causa_cancelacion": null,
  "paradas": [
    {
      "id_parada": 932,
      "id_viaje": 464,
      "orden": 1,
      "direccion": "Plaza de Mayo, CABA",
      "latitud": -34.6037,
      "longitud": -58.3816,
      "estado": "ENTREGADO",
      "fecha_entrega": "2026-10-04T02:03:16.341Z"
    },
    {
      "id_parada": 933,
      "id_viaje": 464,
      "orden": 2,
      "direccion": "Recoleta, CABA",
      "latitud": -34.5895,
      "longitud": -58.3974,
      "estado": "ENTREGADO",
      "fecha_entrega": "2026-10-04T02:03:17.738Z"
    }
  ],
  "organizacion": {
    "id_organizacion": 77,
    "nombre": "PyME A 1791079343293",
    "cuit": "30343343074"
  },
  "creador": {
    "id_usuario": 369,
    "nombre": "Pym1",
    "apellido": "Vin"
  },
  "vehiculo": {
    "id_vehiculo": 204,
    "patente": "V329301",
    "marca": "Fiat",
    "modelo": "Fiorino",
    "anio": 2020,
    "color": "Blanco",
    "tipo_vehiculo": "Utilitario"
  },
  "historial_estados": [
    {
      "id_historial": 1379,
      "id_viaje": 464,
      "estado": "ASIGNADO",
      "fecha": "2026-10-04T02:03:09.481Z",
      "id_usuario": 369,
      "origen": "CLIENTE"
    },
    {
      "id_historial": 1380,
      "id_viaje": 464,
      "estado": "CONFIRMADO",
      "fecha": "2026-10-04T02:03:10.670Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    },
    {
      "id_historial": 1381,
      "id_viaje": 464,
      "estado": "CARGANDO",
      "fecha": "2026-10-04T02:03:12.156Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    },
    {
      "id_historial": 1382,
      "id_viaje": 464,
      "estado": "EN_RUTA",
      "fecha": "2026-10-04T02:03:15.083Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    },
    {
      "id_historial": 1383,
      "id_viaje": 464,
      "estado": "DESCARGANDO",
      "fecha": "2026-10-04T02:03:17.476Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    },
    {
      "id_historial": 1384,
      "id_viaje": 464,
      "estado": "FINALIZADO",
      "fecha": "2026-10-04T02:03:18.519Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    }
  ],
  "conductor": {
    "id_conductor": 189,
    "id_usuario": 373,
    "nombre": "Cho1",
    "apellido": "Vin",
    "telefono": "+5491132930004"
  },
  "duracion_estimada": 30,
  "duracion_real": 0,
  "duracion_carga": 0,
  "duracion_descarga": 0,
  "duracion_aproximacion_origen": 0,
  "vencido": false,
  "remito_url": "https://pub-259e35cb295345b4b029cc3b28a349e8.r2.dev/remitos/464.pdf",
  "ruta_planeada": null
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 404 | `{"error": "Viaje no encontrado"}` | No existe, o es de otra PyME |

---

### PUT /api/organizaciones/:id/viajes/:idViaje

Edita un viaje que todavía no arrancó. Mandá solo lo que cambia (al menos un campo).

**Autenticación:** Requerida — `GESTIONAR_VIAJES` (o el dueño).

**Body:**
```json
{
  "paradas": [ { "lat": -34.6037, "lng": -58.3816 }, { "lat": -34.5895, "lng": -58.3974 } ],
  "fecha_programada": "2026-10-05T14:00:00.000Z",
  "motivo": "string (1 a 120)",
  "descripcion": "string (1 a 500)"
}
```
- Solo en `ASIGNADO` o `CONFIRMADO`. Si estaba **`CONFIRMADO` vuelve a `ASIGNADO`**: se borra el
  vehículo y el chofer tiene que volver a confirmar.
- Si cambian las paradas o la fecha se recalculan precio, zona y duración (y la ruta si cambian las
  paradas). Se reprograma el vencimiento.
- **Estado resultante:** el viaje tiene que **quedar** con `motivo` y `descripcion`. En el body son
  opcionales, pero si vienen siguen las reglas de crear (`null` o vacío → `400`). Un viaje viejo sin
  `motivo` (o sin `descripcion`) no se puede editar sin mandarlo; sí se puede leer, cancelar y reasignar.
- `condiciones_requeridas` ya no existe: si llega, se ignora (un body con **solo** eso → `400`, no hay
  nada que editar).

**Respuesta exitosa — 200:** el viaje actualizado (misma forma que el detalle). Real, recortado:
```json
{
  "id_viaje": 469,
  "id_cliente": 172,
  "id_conductor": 189,
  "id_vehiculo": null,
  "id_empresa": null,
  "zona": "CABA",
  "tarifa_hora": 3500,
  "tarifa_km": null,
  "distancia_provincia": null,
  "tiempo_capital": null,
  "duracion_estimada_horas": 1,
  "fecha_programada": "2026-10-04T02:33:50.189Z",
  "descripcion": "editado",
  "motivo": "Motivo editado",
  "estado": "ASIGNADO",
  "fecha_inicio": null,
  "puntualidad_inicio": null,
  "fecha_llegada_origen": null,
  "fecha_reserva": null,
  "iniciado_por": null,
  "precio_estimado": 3500,
  "precio_real": null,
  "creado_en": "2026-10-04T02:03:48.755Z",
  "motivo_cancelacion": null,
  "cancelado_por_admin_id": null,
  "id_organizacion": 77,
  "id_creador": 369,
  "metodo_cobro": "CALCULO_PLATAFORMA",
  "fecha_confirmacion": null,
  "fecha_rechazo": null,
  "causa_cancelacion": null,
  "paradas": [
    {
      "id_parada": 944,
      "id_viaje": 469,
      "orden": 1,
      "direccion": "Plaza de Mayo, CABA",
      "latitud": -34.6037,
      "longitud": -58.3816,
      "estado": "PENDIENTE",
      "fecha_entrega": null
    },
    {
      "id_parada": 945,
      "id_viaje": 469,
      "orden": 2,
      "direccion": "Tribunales, CABA",
      "latitud": -34.5975,
      "longitud": -58.3923,
      "estado": "PENDIENTE",
      "fecha_entrega": null
    },
    {
      "id_parada": 946,
      "id_viaje": 469,
      "orden": 3,
      "direccion": "Recoleta, CABA",
      "latitud": -34.5895,
      "longitud": -58.3974,
      "estado": "PENDIENTE",
      "fecha_entrega": null
    }
  ],
  "organizacion": {
    "id_organizacion": 77,
    "nombre": "PyME A 1791079343293",
    "cuit": "30343343074"
  },
  "creador": {
    "id_usuario": 369,
    "nombre": "Pym1",
    "apellido": "Vin"
  },
  "vehiculo": null,
  "historial_estados": [
    {
      "id_historial": 1400,
      "id_viaje": 469,
      "estado": "ASIGNADO",
      "fecha": "2026-10-04T02:03:49.014Z",
      "id_usuario": 369,
      "origen": "CLIENTE"
    },
    {
      "id_historial": 1401,
      "id_viaje": 469,
      "estado": "CONFIRMADO",
      "fecha": "2026-10-04T02:03:50.134Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    },
    {
      "id_historial": 1402,
      "id_viaje": 469,
      "estado": "ASIGNADO",
      "fecha": "2026-10-04T02:03:51.547Z",
      "id_usuario": 369,
      "origen": "CLIENTE"
    }
  ],
  "conductor": {
    "id_conductor": 189,
    "id_usuario": 373,
    "nombre": "Cho1",
    "apellido": "Vin",
    "telefono": "+5491132930004"
  },
  "duracion_estimada": 60,
  "duracion_real": null,
  "duracion_carga": null,
  "duracion_descarga": null,
  "duracion_aproximacion_origen": null,
  "vencido": false,
  "remito_url": null,
  "ruta_planeada": null
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "Mandá al menos un campo para editar (paradas, fecha_programada, motivo o descripcion)" }` | Body vacío (o solo campos que se ignoran) |
| 400 | `{ "error": "El viaje no tiene motivo: completalo para poder editarlo" }` | Viaje viejo sin `motivo` y el body no lo trae (ídem `descripcion`; las dos: `"El viaje no tiene motivo ni descripcion: completalos para poder editarlo"`) |
| 400 | `{ "error": "descripcion debe ser texto" }` / `"motivo no puede estar vacio"` / … | `motivo` o `descripcion` en `null`, vacíos o largos |
| 400 | `{ "error": "Solo se puede editar un viaje ASIGNADO o CONFIRMADO; este esta en estado CARGANDO" }` | Ya arrancó o terminó |
| 403 | `{ "error": "La PyME esta suspendida: no puede crear ni modificar viajes" }` | PyME `SUSPENDIDA` |
| 404 | `{ "error": "Viaje no encontrado" }` | No existe o es de otra PyME |
| 409 | `{ "error": "El viaje cambio de estado mientras se procesaba tu pedido: volve a cargarlo" }` | Carrera |

Emite `viaje:editado` al chofer y a la PyME.

---

### POST /api/organizaciones/:id/viajes/:idViaje/reasignar

Pasa el viaje a otro chofer vinculado. Solo en `ASIGNADO` o `CONFIRMADO`. Vuelve a `ASIGNADO`, sin
vehículo, con el `metodo_cobro` del vínculo nuevo. El chofer nuevo necesita al menos un vehículo propio
(sin condiciones). **No** exige `motivo` ni `descripcion`: un viaje viejo sin ellos se reasigna igual.

**Autenticación:** Requerida — `GESTIONAR_VIAJES` (o el dueño).

**Body:** `{ "id_conductor": 35 }`

**Respuesta exitosa — 200:** el viaje actualizado. Real, recortado:
```json
{
  "id_viaje": 468,
  "id_cliente": 172,
  "id_conductor": 188,
  "id_vehiculo": null,
  "id_empresa": null,
  "zona": "CABA",
  "tarifa_hora": 3500,
  "tarifa_km": null,
  "distancia_provincia": null,
  "tiempo_capital": null,
  "duracion_estimada_horas": 0.5,
  "fecha_programada": "2026-10-04T02:05:41.840Z",
  "descripcion": "Portón azul, tocar timbre",
  "motivo": "Reposición sucursal Pilar",
  "estado": "ASIGNADO",
  "fecha_inicio": null,
  "puntualidad_inicio": null,
  "fecha_llegada_origen": null,
  "fecha_reserva": null,
  "iniciado_por": null,
  "precio_estimado": 1750,
  "precio_real": null,
  "creado_en": "2026-10-04T02:03:42.355Z",
  "motivo_cancelacion": null,
  "cancelado_por_admin_id": null,
  "id_organizacion": 77,
  "id_creador": 369,
  "metodo_cobro": "CALCULO_PLATAFORMA",
  "fecha_confirmacion": null,
  "fecha_rechazo": null,
  "causa_cancelacion": null,
  "paradas": [
    {
      "id_parada": 940,
      "id_viaje": 468,
      "orden": 1,
      "direccion": "Plaza de Mayo, CABA",
      "latitud": -34.6037,
      "longitud": -58.3816,
      "estado": "PENDIENTE",
      "fecha_entrega": null
    },
    {
      "id_parada": 941,
      "id_viaje": 468,
      "orden": 2,
      "direccion": "Recoleta, CABA",
      "latitud": -34.5895,
      "longitud": -58.3974,
      "estado": "PENDIENTE",
      "fecha_entrega": null
    }
  ],
  "organizacion": {
    "id_organizacion": 77,
    "nombre": "PyME A 1791079343293",
    "cuit": "30343343074"
  },
  "creador": {
    "id_usuario": 369,
    "nombre": "Pym1",
    "apellido": "Vin"
  },
  "vehiculo": null,
  "historial_estados": [
    {
      "id_historial": 1396,
      "id_viaje": 468,
      "estado": "ASIGNADO",
      "fecha": "2026-10-04T02:03:42.629Z",
      "id_usuario": 369,
      "origen": "CLIENTE"
    },
    {
      "id_historial": 1397,
      "id_viaje": 468,
      "estado": "CONFIRMADO",
      "fecha": "2026-10-04T02:03:43.779Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    },
    {
      "id_historial": 1398,
      "id_viaje": 468,
      "estado": "ASIGNADO",
      "fecha": "2026-10-04T02:03:44.858Z",
      "id_usuario": 369,
      "origen": "CLIENTE"
    }
  ],
  "conductor": {
    "id_conductor": 188,
    "id_usuario": 372,
    "nombre": "Cho2",
    "apellido": "Vin",
    "telefono": "+5491132930005"
  },
  "duracion_estimada": 30,
  "duracion_real": null,
  "duracion_carga": null,
  "duracion_descarga": null,
  "duracion_aproximacion_origen": null,
  "vencido": false,
  "remito_url": null
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "El viaje ya esta asignado a ese chofer" }` | Mismo chofer |
| 400 | `{ "error": "El chofer no esta vinculado a esta PyME" }` / sin vehículo compatible | Mismas validaciones que crear |
| 400 | `{ "error": "Solo se puede reasignar un viaje ASIGNADO o CONFIRMADO; este esta en estado ..." }` | Ya arrancó o terminó |
| 403 | PyME `SUSPENDIDA` | |
| 404 / 409 | como en editar | |

Emite `viaje:desasignado` al chofer anterior y `viaje:asignado` al nuevo (los dos también a la PyME).

---

### POST /api/organizaciones/:id/viajes/:idViaje/cancelar

La PyME cancela el viaje, **en cualquier estado no final, incluido en curso**. Corta el tracking (ETA,
GPS y Redis).

**Autenticación:** Requerida — `GESTIONAR_VIAJES` (o el dueño). Funciona aunque la PyME esté `SUSPENDIDA`.

**Body (opcional):** `{ "motivo": "string" }` (queda en `motivo_cancelacion`).

**Respuesta exitosa — 200:**
```json
{
  "mensaje": "Viaje cancelado",
  "id_viaje": 466,
  "estado": "CANCELADO",
  "causa_cancelacion": "ORGANIZACION"
}
```

**Errores posibles:** `400 { "error": "No se puede cancelar un viaje en estado RECHAZADO" }` (u otro
final), `404`, `409` (carrera).

Emite `viaje:cancelado` al chofer y a la PyME.

---

### GET /api/organizaciones/:id/viajes/:idViaje/costo-acumulado

> **Precio v2:** elige v1 o v2 por `version_precio` y suma `version_precio`; en v2 el `desglose` es
> el v2 (reloj desde la llegada a la parada 1, km GPS con fallback). Ver [Precio v2](#precio-v2).

Precio acumulado en vivo de un viaje en curso. Mismo cálculo y misma forma que
[`GET /api/viajes/:id/costo-acumulado`](#get-apiviajesidcosto-acumulado). `404` si el viaje no es de la PyME.
**Autenticación:** `VER_VIAJES` (o el dueño).

### GET /api/organizaciones/:id/viajes/:idViaje/remito

**Autenticación:** Requerida — `VER_VIAJES` (o el dueño).

**Respuesta exitosa — 200:**
```json
{
  "remito_url": "https://pub-259e35cb295345b4b029cc3b28a349e8.r2.dev/remitos/464.pdf"
}
```
`400 { "error": "El remito solo esta disponible para viajes finalizados" }` si no está `FINALIZADO`.
El PDF de un viaje de PyME muestra en el encabezado la **PyME** (nombre, CUIT y razón social), no a
quien lo creó.

---

### GET /api/choferes/viajes

Los viajes del chofer, de **todas** sus PyMEs. Antes de responder, vence los que tengan la ventana
cerrada.

**Autenticación:** Requerida — rol `CONDUCTOR`.

**Query (opcional, uno de los dos):**
- `grupo`: `asignados` | `confirmados` | `en_curso` | `historial`
- `estado`: un estado del ciclo

**Respuesta exitosa — 200:** array, por `fecha_programada` ascendente. Un elemento real (recortado):
```json
{
  "id_viaje": 464,
  "id_cliente": 172,
  "id_conductor": 189,
  "id_vehiculo": 204,
  "id_empresa": null,
  "zona": "CABA",
  "tarifa_hora": 3500,
  "tarifa_km": null,
  "distancia_provincia": null,
  "tiempo_capital": 0,
  "duracion_estimada_horas": 0.5,
  "fecha_programada": "2026-10-04T02:05:08.761Z",
  "descripcion": "Portón azul, tocar timbre",
  "motivo": "Reposición sucursal Pilar",
  "estado": "FINALIZADO",
  "fecha_inicio": "2026-10-04T02:03:11.939Z",
  "puntualidad_inicio": "A_TIEMPO",
  "fecha_llegada_origen": "2026-10-04T02:03:11.939Z",
  "fecha_reserva": null,
  "iniciado_por": "CONDUCTOR",
  "precio_estimado": 1750,
  "precio_real": 0,
  "creado_en": "2026-10-04T02:03:09.271Z",
  "motivo_cancelacion": null,
  "cancelado_por_admin_id": null,
  "id_organizacion": 77,
  "id_creador": 369,
  "metodo_cobro": "CALCULO_PLATAFORMA",
  "fecha_confirmacion": "2026-10-04T02:03:10.454Z",
  "fecha_rechazo": null,
  "causa_cancelacion": null,
  "paradas": [
    {
      "id_parada": 932,
      "id_viaje": 464,
      "orden": 1,
      "direccion": "Plaza de Mayo, CABA",
      "latitud": -34.6037,
      "longitud": -58.3816,
      "estado": "ENTREGADO",
      "fecha_entrega": "2026-10-04T02:03:16.341Z"
    },
    {
      "id_parada": 933,
      "id_viaje": 464,
      "orden": 2,
      "direccion": "Recoleta, CABA",
      "latitud": -34.5895,
      "longitud": -58.3974,
      "estado": "ENTREGADO",
      "fecha_entrega": "2026-10-04T02:03:17.738Z"
    }
  ],
  "organizacion": {
    "id_organizacion": 77,
    "nombre": "PyME A 1791079343293",
    "cuit": "30343343074"
  },
  "creador": {
    "id_usuario": 369,
    "nombre": "Pym1",
    "apellido": "Vin"
  },
  "vehiculo": {
    "id_vehiculo": 204,
    "patente": "V329301",
    "marca": "Fiat",
    "modelo": "Fiorino",
    "anio": 2020,
    "color": "Blanco",
    "tipo_vehiculo": "Utilitario"
  },
  "historial_estados": [
    {
      "id_historial": 1379,
      "id_viaje": 464,
      "estado": "ASIGNADO",
      "fecha": "2026-10-04T02:03:09.481Z",
      "id_usuario": 369,
      "origen": "CLIENTE"
    },
    {
      "id_historial": 1380,
      "id_viaje": 464,
      "estado": "CONFIRMADO",
      "fecha": "2026-10-04T02:03:10.670Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    },
    {
      "id_historial": 1381,
      "id_viaje": 464,
      "estado": "CARGANDO",
      "fecha": "2026-10-04T02:03:12.156Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    },
    {
      "id_historial": 1382,
      "id_viaje": 464,
      "estado": "EN_RUTA",
      "fecha": "2026-10-04T02:03:15.083Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    },
    {
      "id_historial": 1383,
      "id_viaje": 464,
      "estado": "DESCARGANDO",
      "fecha": "2026-10-04T02:03:17.476Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    },
    {
      "id_historial": 1384,
      "id_viaje": 464,
      "estado": "FINALIZADO",
      "fecha": "2026-10-04T02:03:18.519Z",
      "id_usuario": 373,
      "origen": "CONDUCTOR"
    }
  ],
  "conductor": {
    "id_conductor": 189,
    "id_usuario": 373,
    "nombre": "Cho1",
    "apellido": "Vin",
    "telefono": "+5491132930004"
  },
  "duracion_estimada": 30,
  "duracion_real": 0,
  "duracion_carga": 0,
  "duracion_descarga": 0,
  "duracion_aproximacion_origen": 0,
  "vencido": false,
  "remito_url": "https://pub-259e35cb295345b4b029cc3b28a349e8.r2.dev/remitos/464.pdf"
}
```
`organizacion.nombre` es lo único que el chofer ve de cada PyME.

### GET /api/choferes/viajes/:id

Detalle de un viaje del chofer (misma forma, con `ruta_planeada`). `404` si no es suyo (incluido uno que
le reasignaron a otro chofer).

---

### POST /api/choferes/viajes/:id/confirmar

El chofer acepta el viaje y elige con qué vehículo lo hace. `ASIGNADO` → `CONFIRMADO`.

**Autenticación:** Requerida — rol `CONDUCTOR`, el chofer asignado.

**Body:** `{ "id_vehiculo": 25 }` — **cualquier** vehículo **propio** (de `GET /api/conductores/mis-vehiculos`).
El ciclo de la PyME no tiene condiciones (pedido del front 20-10-2026): un viaje viejo con condiciones
guardadas se confirma igual.

**Respuesta exitosa — 200:**
```json
{
  "mensaje": "Viaje confirmado",
  "id_viaje": 458,
  "estado": "CONFIRMADO",
  "fecha_confirmacion": "2026-10-04T02:02:53.801Z",
  "vehiculo": {
    "id_vehiculo": 204,
    "patente": "V329301",
    "marca": "Fiat",
    "modelo": "Fiorino",
    "tipo_vehiculo": "Utilitario"
  }
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{"error": "El vehiculo no es tuyo"}` | El vehículo no es suyo |
| 400 | `{ "error": "No se puede confirmar un viaje en estado CONFIRMADO" }` | Ya no está `ASIGNADO` (incluye `VENCIDO`) |
| 404 | `{ "error": "Viaje no encontrado" }` | No es su viaje |
| 409 | `{ "error": "El viaje cambio de estado mientras se procesaba tu pedido: volve a cargarlo" }` | Carrera (la PyME lo canceló, lo reasignó o lo editó en ese instante) |

Emite `viaje:confirmado` a la PyME.

---

### POST /api/choferes/viajes/:id/rechazar

El chofer rechaza el viaje. `ASIGNADO` → `RECHAZADO` (final). Sin body.

**Respuesta exitosa — 200:**
```json
{
  "mensaje": "Viaje rechazado",
  "id_viaje": 459,
  "estado": "RECHAZADO",
  "fecha_rechazo": "2026-10-04T02:02:56.038Z"
}
```
`400` si ya no está `ASIGNADO`, `404` si no es suyo. Emite `viaje:rechazado` a la PyME.

---

### POST /api/choferes/viajes/:id/iniciar

El chofer inicia el viaje **en el origen**. `CONFIRMADO` → **`CARGANDO`** (directo, no hay
`EN_CAMINO_A_ORIGEN`). `fecha_inicio` y `fecha_llegada_origen` quedan en este instante; la
`puntualidad_inicio` se calcula en el read contra `fecha_programada`.

**Autenticación:** Requerida — rol `CONDUCTOR`, el chofer asignado.

**Body:** `{ "lat": -34.6037, "lng": -58.3816 }` — la posición actual del celular (la misma fuente que
`confirmar-parada`).

Valida las dos cosas y, si fallan, el `400` dice cuál (o las dos):
- estar dentro de la **ventana de inicio** (`ventana_inicio_desde` / `ventana_inicio_hasta` del viaje). Las
  horas de los mensajes son `HH:MM` de Buenos Aires, en 24 h;
- estar a ≤ `RADIO_CONFIRMACION_METROS` (50 m) de la **primera parada** (el origen).

**Respuesta exitosa — 200** (real):
```json
{
  "mensaje": "Viaje iniciado",
  "id_viaje": 883,
  "estado": "CARGANDO",
  "fecha_inicio": "2026-10-09T21:36:15.690Z",
  "fecha_llegada_origen": "2026-10-09T21:36:15.690Z",
  "id_parada": 1787,
  "llegada_real": "2026-10-09T21:36:15.690Z"
}
```
Iniciar es también la **llegada a la parada 1** (`llegada_real`; queda confirmada). Recién después de
este `200` el mobile tiene que arrancar el GPS (`conductor:ubicacion`). Los pings de un viaje `ASIGNADO`
o `CONFIRMADO` se rechazan con `error { "error": "El viaje no fue iniciado" }`. Después se recorre parada
por parada con [`salir`](#post-apichoferesviajesidsalir) y
[`confirmar-parada`](#post-apiviajesidconfirmar-parada).

**Errores posibles** (reales):
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{"error": "No podes iniciar el viaje: el viaje solo puede iniciarse a partir de las 01:02"}` | Antes de la ventana |
| 400 | `{"error": "No podes iniciar el viaje: estas a 1112m del origen y debes estar a menos de 50m"}` | Lejos del origen |
| 400 | `{"error": "No podes iniciar el viaje: el viaje solo puede iniciarse a partir de las 01:02; estas a 1112m del origen y debes estar a menos de 50m"}` | Las dos cosas |
| 400 | `{"error": "La ventana para iniciar el viaje cerro a las 22:53; el viaje vencio"}` | La ventana cerró (el viaje queda `VENCIDO`) |
| 400 | `{"error": "No podes iniciar el viaje: la ventana para iniciar el viaje cerro a las 11:30"}` | La ventana cerró justo mientras se procesaba (raro: normalmente el viaje ya vence antes y sale el `400` de arriba). Puede venir junto con la distancia, separado por `; ` |
| 400 | `{ "error": "Tenes que confirmar el viaje (elegir el vehiculo) antes de iniciarlo" }` | Sigue `ASIGNADO` |
| 404 | `{ "error": "Viaje no encontrado" }` | No es su viaje |
| 409 | `{"error": "Ya tenes un viaje en curso (#2115): terminalo antes de iniciar otro"}` | El chofer ya tiene **otro** viaje en curso (de cualquier PyME o del marketplace). Va después de los `400` de estado y antes de la ventana y la proximidad. Dos `iniciar` a la vez del mismo chofer: arranca uno, el otro recibe este `409` |
| 409 | `{ "error": "El viaje cambio de estado mientras se procesaba tu pedido: volve a cargarlo" }` | Carrera (lo cancelaron o lo desvincularon en ese instante) |

Emite `viaje:iniciado` y `viaje:estado_cambiado` a la PyME. Desde la Tarea 5, iniciar arma el
[cierre automático](#cierre-automático) del viaje (fin del día).

---

### POST /api/choferes/viajes/:id/salir

El chofer **sale de la parada en la que está** (Paso 3). Sin body. Guarda `salida_real` y el peón real
de esa parada.

- Desde `CARGANDO` (parada 1) o `DESCARGANDO` (cualquier otra) → **`EN_RUTA`** si quedan paradas.
- Desde la **última** parada → **`FINALIZADO`** (`cerrado_por: "CHOFER"`): el cierre de siempre
  (precio real, remito, distancia real) más los tiempos reales. Emite `viaje:finalizado`.
- No valida proximidad: salir es irse.
- **Salida detectada por GPS (Tarea 5):** si el GPS ya detectó la salida de esa parada **antes** del
  toque, `salida_real` es la hora detectada y `origen_salida` es `"GPS"`; si no, `salida_real` es la
  hora del toque y `origen_salida` es `"CHOFER"`. El manejo del tramo siguiente parte de esa
  `salida_real`. Ver [Detección de salida](#detección-de-salida-por-gps).

**Autenticación:** Requerida — rol `CONDUCTOR`, el chofer asignado.

**Respuesta exitosa — 200** (real, quedan paradas):
```json
{
  "mensaje": "Saliste de la parada",
  "id_viaje": 883,
  "id_parada": 1787,
  "estado": "EN_RUTA",
  "salida_real": "2026-10-09T21:36:19.192Z",
  "origen_salida": "CHOFER",
  "viaje_finalizado": false
}
```
Con salida detectada antes del toque (real):
```json
{
  "mensaje": "Saliste de la parada",
  "id_viaje": 2108,
  "id_parada": 4278,
  "estado": "EN_RUTA",
  "salida_real": "2026-10-23T20:42:36.329Z",
  "origen_salida": "GPS",
  "viaje_finalizado": false
}
```
**Respuesta exitosa — 200** (real, era la última):
```json
{
  "mensaje": "Viaje finalizado",
  "id_viaje": 883,
  "id_parada": 1788,
  "estado": "FINALIZADO",
  "salida_real": "2026-10-09T21:36:23.652Z",
  "origen_salida": "CHOFER",
  "viaje_finalizado": true,
  "precio_real": 6.013888888888889,
  "remito_url": "https://pub-259e35cb295345b4b029cc3b28a349e8.r2.dev/remitos/883.pdf",
  "estimado": {
    "manejo_horas": 0.2297222222222222,
    "peon_horas": 1,
    "total_horas": 1.2297222222222222,
    "distancia_km": 4.322
  },
  "real": {
    "manejo_horas": 0.0009533333333333334,
    "peon_horas": 0.001258333333333333,
    "total_horas": 0.0022116666666666665,
    "distancia_km": 2.141186210529206
  }
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "No estas en ninguna parada: confirma la llegada a la siguiente antes de salir" }` | El viaje está `EN_RUTA` |
| 400 | `{ "error": "No se puede salir de una parada en un viaje en estado CONFIRMADO" }` | No está en curso |
| 404 | `{ "error": "Viaje no encontrado" }` | No es su viaje |
| 409 | `{ "error": "El viaje ya fue cerrado por la empresa" }` / `{ "error": "El viaje ya fue cerrado automaticamente" }` | La PyME lo [finalizó](#post-apiorganizacionesidviajesidviajefinalizar) o se [cerró solo](#cierre-automático) (también si pierde la carrera contra ese cierre) |
| 409 | `{ "error": "El viaje cambio de estado mientras se procesaba tu pedido: volve a cargarlo" }` | Carrera (doble "salir", o lo cancelaron en ese instante) |

Emite `viaje:estado_cambiado` (con `id_parada`) a la PyME.

---

### POST /api/choferes/viajes/:id/cancelar

El chofer cancela el viaje, **solo antes de iniciarlo** (`ASIGNADO` o `CONFIRMADO`). → `CANCELADO` con
`causa_cancelacion: "CHOFER"`. Sin body.

**Respuesta exitosa — 200:**
```json
{
  "mensaje": "Viaje cancelado",
  "id_viaje": 465,
  "estado": "CANCELADO",
  "causa_cancelacion": "CHOFER"
}
```

**Errores posibles:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{"error": "El viaje ya esta en curso: no lo podes cancelar. Pedile a la PyME que lo cancele"}` | Ya está en curso |
| 400 | `{ "error": "No se puede cancelar un viaje en estado VENCIDO" }` | Ya es final |
| 404 / 409 | | No es suyo / carrera |

Emite `viaje:cancelado` a la PyME.

---

### Desvincular a un chofer cancela sus viajes

[`DELETE /api/organizaciones/:id/choferes/:idConductor`](#delete-apiorganizacionesidchoferesidconductor)
y [`DELETE /api/choferes/mis-organizaciones/:id`](#delete-apichoferesmis-organizacionesid) cancelan,
en la misma operación, **todos** los viajes no finales de ese chofer con esa PyME, **incluso uno en
curso** (`causa_cancelacion: "DESVINCULACION"`). Respuesta real:
```json
{
  "mensaje": "Chofer desvinculado",
  "id_conductor": 192,
  "viajes_cancelados": [
    474,
    475,
    476,
    477
  ]
}
```

---

### WebSocket — eventos del viaje interno

**Salas.** Al conectarse, un `CLIENTE` entra a la **sala de viajes** de su PyME
(`organizacion:{id}:viajes`) **solo si es el dueño o tiene `VER_VIAJES`** (o `GESTIONAR_VIAJES`), según
la base; entra o sale sola al instante cuando cambian sus permisos, al crear la PyME, canjear un código,
transferir, irse o ser eliminado (y recibe `organizacion:permisos_actualizados`, ver
[Dueño y permisos](#dueño-y-permisos)). Un miembro sin `VER_VIAJES` **no recibe ningún evento de
viajes**. El chofer recibe todo por su sala personal. Todos los payloads traen `id_viaje` e
`id_organizacion`.

| Evento | Quién lo recibe | Cuándo |
|---|---|---|
| `viaje:asignado` | PyME + chofer | Al crear, y al chofer nuevo al reasignar. Trae `motivo`, `descripcion`, `ventana_inicio_desde` y `ventana_inicio_hasta`; **no** trae `condiciones_requeridas` |
| `viaje:desasignado` | PyME + chofer anterior | Al reasignar |
| `viaje:editado` | PyME + chofer | Al editar. `confirmacion_anulada: true` si estaba `CONFIRMADO` |
| `viaje:confirmado` | PyME | El chofer confirma |
| `viaje:rechazado` | PyME | El chofer rechaza |
| `viaje:iniciado`, `viaje:estado_cambiado`, `viaje:finalizado` | PyME | Iniciar, salir, confirmar parada, cierre. `estado_cambiado` trae `{ id_viaje, estado_anterior, estado_nuevo, id_parada }` (salir de la **última** no lo emite: solo `viaje:finalizado`); `finalizado` trae `estimado`, `real` y `paradas` |
| `viaje:cancelado` | PyME + chofer | Cualquier cancelación. `causa`: `CHOFER` / `ORGANIZACION` / `ADMIN` / `DESVINCULACION` |
| `viaje:vencido` | PyME + chofer | Pasó a `VENCIDO`. Trae `estado_anterior` |
| `mapa:actualizar`, `costo:actualizar`, `alerta:parada` | PyME | Tracking en vivo de sus viajes en curso. El chofer no los recibe (la posición es la suya y no ve precios) |
| `eta:actualizar`, `alerta:desvio`, `ruta:recalculada` | PyME + **chofer** | Tracking en vivo. Desde el 27-11-2026 (pedido de mobile #5) también al chofer por su sala personal: el tiempo hasta la próxima parada, el aviso de desvío y la ruta nueva para dibujar. Mismos payloads que en la [sección de GPS](#evento-etaactualizar) |
| `serie:asignada` (Paso 4) | PyME + chofer | Al crear una serie: **un** evento con todos sus viajes. Ver [Series](#websocket--serieasignada-y-seriecancelada) |
| `serie:cancelada` (Paso 4) | PyME | Al cancelar una serie (sus viajes no cambian) |
| `parada:salida_detectada` (Tarea 5) | PyME + chofer | El GPS detectó la salida de una parada (una vez por parada). Ver [Detección de salida](#detección-de-salida-por-gps) |
| `viaje:cierre_habilitado` (Tarea 5) | PyME | Se habilitó el cierre manual (por tiempo o por GPS), una vez por viaje |
| `viaje:finalizado` (Tarea 5) | PyME + **chofer** | Desde la Tarea 5 también al chofer, con `cerrado_por`, `incompleto`, `paradas_no_visitadas` y `fecha_corte_precio` |
| `viaje:por_vencer` (27-11-2026) | PyME + chofer | 30 min antes de `ventana_inicio_hasta` si sigue sin iniciar: `{ estado, vence_en }`. Ver [push y alertas](#websocket--viajepor_vencer) |
| `alerta:nueva` (27-11-2026) | PyME | Se guardó una alerta en el historial. Ver [push y alertas](#websocket--alertanueva) |

`viaje:asignado` y `viaje:vencido` tienen el mismo nombre que eventos del marketplace pero otro payload:
en un viaje de PyME siempre traen `id_organizacion`.

Payloads reales:

`viaje:asignado`
```json
{
  "id_viaje": 457,
  "id_organizacion": 77,
  "organizacion": {
    "id_organizacion": 77,
    "nombre": "PyME A 1791079343293"
  },
  "estado": "ASIGNADO",
  "fecha_programada": "2026-10-04T02:04:48.340Z",
  "precio_estimado": 1750,
  "descripcion": "Portón azul, tocar timbre",
  "motivo": "Reposición sucursal Pilar",
  "paradas": [
    {
      "id_parada": 918,
      "orden": 1,
      "direccion": "Plaza de Mayo, CABA",
      "latitud": -34.6037,
      "longitud": -58.3816
    },
    {
      "id_parada": 919,
      "orden": 2,
      "direccion": "Recoleta, CABA",
      "latitud": -34.5895,
      "longitud": -58.3974
    }
  ]
}
```
`viaje:confirmado`
```json
{
  "id_viaje": 458,
  "id_organizacion": 77,
  "estado": "CONFIRMADO",
  "vehiculo": {
    "id_vehiculo": 204,
    "patente": "V329301",
    "marca": "Fiat",
    "modelo": "Fiorino",
    "tipo_vehiculo": "Utilitario"
  }
}
```
`viaje:rechazado`
```json
{
  "id_viaje": 459,
  "id_organizacion": 77,
  "estado": "RECHAZADO"
}
```
`viaje:desasignado`
```json
{
  "id_viaje": 468,
  "id_organizacion": 77,
  "motivo": "reasignado"
}
```
`viaje:editado`
```json
{
  "id_viaje": 469,
  "id_organizacion": 77,
  "organizacion": {
    "id_organizacion": 77,
    "nombre": "PyME A 1791079343293"
  },
  "estado": "ASIGNADO",
  "fecha_programada": "2026-10-04T02:33:50.189Z",
  "precio_estimado": 3500,
  "descripcion": "editado",
  "motivo": "Motivo editado",
  "paradas": [
    {
      "id_parada": 944,
      "orden": 1,
      "direccion": "Plaza de Mayo, CABA",
      "latitud": -34.6037,
      "longitud": -58.3816
    },
    {
      "id_parada": 945,
      "orden": 2,
      "direccion": "Tribunales, CABA",
      "latitud": -34.5975,
      "longitud": -58.3923
    },
    {
      "id_parada": 946,
      "orden": 3,
      "direccion": "Recoleta, CABA",
      "latitud": -34.5895,
      "longitud": -58.3974
    }
  ],
  "confirmacion_anulada": true
}
```
`viaje:cancelado`
```json
{
  "id_viaje": 466,
  "id_organizacion": 77,
  "estado": "CANCELADO",
  "estado_anterior": "CARGANDO",
  "causa": "ORGANIZACION",
  "motivo": "cliente cancelo el pedido"
}
```
`viaje:vencido`
```json
{
  "id_viaje": 470,
  "id_organizacion": 77,
  "estado": "VENCIDO",
  "estado_anterior": "ASIGNADO",
  "fecha_programada": "2026-10-04T00:23:56.985Z"
}
```
`viaje:finalizado` (real; el test recorre las paradas en segundos)
```json
{
  "id_viaje": 883,
  "precio_real": 6.013888888888889,
  "desglose": {
    "precio_por_tiempo": 6.013888888888889,
    "precio_por_distancia": null,
    "tiempo_horas": 0.0012027777777777779,
    "distancia_km": 2.1411862105292063,
    "tiempo_capital": 0.0012027777777777779,
    "distancia_provincia": null,
    "tarifa_hora": 5000,
    "tarifa_km": null
  },
  "remito_url": "https://pub-259e35cb295345b4b029cc3b28a349e8.r2.dev/remitos/883.pdf",
  "duracion_real": 0,
  "duracion_carga": 0,
  "duracion_descarga": 0,
  "duracion_aproximacion_origen": 0,
  "puntualidad_inicio": "A_TIEMPO",
  "estimado": {
    "manejo_horas": 0.2297222222222222,
    "peon_horas": 1,
    "total_horas": 1.2297222222222222,
    "distancia_km": 4.322
  },
  "real": {
    "manejo_horas": 0.0009533333333333334,
    "peon_horas": 0.001258333333333333,
    "total_horas": 0.0022116666666666665,
    "distancia_km": 2.141186210529206
  },
  "paradas": [
    {
      "id_parada": 1787,
      "orden": 1,
      "llegada_estimada": "2026-10-09T21:38:12.072Z",
      "salida_estimada": "2026-10-09T22:08:12.072Z",
      "llegada_real": "2026-10-09T21:36:15.690Z",
      "salida_real": "2026-10-09T21:36:19.192Z",
      "peon_estimado_min": 30,
      "manejo_estimado_min": null,
      "peon_real_min": 0,
      "manejo_real_min": null,
      "diferencia_min": -2
    },
    {
      "id_parada": 1788,
      "orden": 2,
      "llegada_estimada": "2026-10-09T22:21:59.072Z",
      "salida_estimada": "2026-10-09T22:51:59.072Z",
      "llegada_real": "2026-10-09T21:36:22.624Z",
      "salida_real": "2026-10-09T21:36:23.652Z",
      "peon_estimado_min": 30,
      "manejo_estimado_min": 14,
      "peon_real_min": 0,
      "manejo_real_min": 0,
      "diferencia_min": -46
    }
  ]
}
```
`mapa:actualizar` (en la sala de la PyME)
```json
{
  "id_viaje": 464,
  "lat": -34.6037,
  "lng": -58.3816,
  "timestamp": 1791079393328,
  "velocidad_kmh": 0
}
```

---

### Flags — lo que queda dormido

| Variable | Default | Con `false` |
|---|---|---|
| `MARKETPLACE_HABILITADO` | `false` | `404 { "error": "No encontrado" }` en `POST /api/viajes`, `GET /api/viajes/disponibles`, `POST /api/viajes/:id/reservar`, `/asignar`, `/reasignar`, `/cancelar-reserva`, todo `/api/empresas`, todo `/api/afiliaciones` y `POST /api/auth/registro-gerente`. El socket `viaje:aceptar` responde `error { "mensaje": "Funcion no disponible" }` y no se emite `viaje:disponible`. |
| `CALIFICACIONES_HABILITADAS` | `false` | `404` en `POST /api/viajes/:id/calificacion` |

El `404` sale **antes** de mirar el token (con o sin `Authorization`). Respuesta real:
```json
{
  "error": "No encontrado"
}
```
Con los dos en `true`, todo lo del marketplace funciona como antes. Siguen activos sin flag, porque
sirven a viajes viejos todavía vivos: `estimar-costo`, `mis-viajes`, `mis-viajes-conductor`,
`asignados`, `cancelar-cliente`, `cancelar-conductor`, el iniciar viejo, `costo-acumulado`, `remito` y
`GET /api/viajes/:id`.

### Admin

`GET /api/admin/viajes` y `GET /api/admin/viajes/:id` traen `organizacion`
`{ id_organizacion, nombre, cuit, estado }` (`null` en los viajes del marketplace) y el detalle suma
`creador`. El filtro `estado` y `estadisticas.viajes.por_estado` incluyen `ASIGNADO`, `CONFIRMADO`,
`RECHAZADO` y `VENCIDO`. Cancelar un viaje de PyME desde el admin deja `causa_cancelacion: "ADMIN"` y
emite `viaje:cancelado` a la PyME y al chofer. Real (recortado):
```json
{
  "id_viaje": 482,
  "organizacion": {
    "id_organizacion": 77,
    "nombre": "PyME A 1791079343293",
    "cuit": "30343343074",
    "estado": "TRIAL"
  },
  "creador": {
    "id_usuario": 369,
    "nombre": "Pym1",
    "apellido": "Vin",
    "email": "pym1-vin-1791079343293-1@test.com"
  },
  "causa_cancelacion": null
}
```

---

## Cierre sin "Salir" y detección de salida (Tarea 5)

Un viaje de PyME se cierra normalmente cuando el chofer toca [**Salir**](#post-apichoferesviajesidsalir)
en la última parada. Si no lo toca, el viaje ya no queda abierto para siempre:

1. El **GPS detecta la salida** de cada parada y avisa ("parece que ya saliste, tocá Salir").
2. La **PyME puede finalizar** el viaje a mano una vez que el chofer llegó a la última parada y pasó la
   hora prevista de fin, o el GPS detectó la salida.
3. A **fin del día** el viaje se **cierra solo**.

Definiciones:
- **Hora prevista de fin** = `llegada_real` a la última parada + peón estimado de esa parada.
- **Fin del día** = 23:59:59 (hora argentina) del día en que se inició el viaje.

### Detección de salida por GPS

Corre con cada ping `conductor:ubicacion` mientras el chofer está **en** una parada cuya llegada ya se
confirmó (`CARGANDO` en la 1, `DESCARGANDO` en las demás). Solo cuentan los pings con `timestamp`
posterior a la llegada. Si el chofer está a más de `SALIDA_DETECCION_METROS` (500 m) de la parada durante
`SALIDA_DETECCION_SEGUNDOS` (240 s) seguidos, la parada queda con `salida_detectada` = la hora del
**primer** ping afuera. Un ping de vuelta adentro antes de cumplirse el tiempo resetea la cuenta. Un ping
con `timestamp` más de 60 s en el futuro respecto del server se ignora.

La salida detectada **no cierra nada por sí sola**:
- Se emite `parada:salida_detectada` al chofer y a la PyME (una vez por parada).
- Si después el chofer toca **Salir**, `salida_real` = la detectada (`origen_salida: "GPS"`).
- En la **última** parada, habilita el cierre manual de la PyME (`viaje:cierre_habilitado`, motivo `GPS`).

`parada:salida_detectada` (real)
```json
{
  "id_viaje": 2106,
  "id_organizacion": 242,
  "id_parada": 4275,
  "orden": 2,
  "salida_detectada": "2026-10-23T20:42:00.473Z",
  "es_ultima": true,
  "mensaje": "Parece que ya saliste de la parada 2: tocá \"Salir\""
}
```

### POST /api/organizaciones/:id/viajes/:idViaje/finalizar

La PyME **finaliza** (no cancela) un viaje en curso cuyo chofer no tocó "Salir". Sin body.

**Autenticación:** Requerida — `GESTIONAR_VIAJES` (o el dueño). Se permite con la
PyME `SUSPENDIDA` (igual que cancelar).

Solo si el chofer **ya llegó a la última parada** y se cumple al menos una:
- pasó la **hora prevista de fin**, o
- la última parada tiene **salida detectada** por GPS.

Qué queda escrito:
- La salida de la última parada es la detectada, si existe (`origen_salida: "GPS"`). Si no, queda
  **vacía** y su peón **no medido** (`peon_medido: false`): no se inventa. Ese peón queda afuera de
  `real.peon_horas`, `duracion_real` y `duracion_descarga`, y `real.peon_completo` es `false`.
- El precio real se **corta** en la salida detectada, o si no la hay en la hora prevista de fin
  (`fecha_corte_precio`). El precio no sigue creciendo con el GPS.
- `cerrado_por: "ORGANIZACION"`.
- La limpieza es la del cierre de siempre: GPS, ETA, Redis y timers.

**Respuesta exitosa — 200** (real, sin salida detectada: peón no medido. `precio_real` 0 porque el test
recorre las paradas en segundos y el acumulado GPS al corte es de un solo ping):
```json
{
  "mensaje": "Viaje finalizado",
  "id_viaje": 2105,
  "estado": "FINALIZADO",
  "cerrado_por": "ORGANIZACION",
  "precio_real": 0,
  "remito_url": "https://pub-259e35cb295345b4b029cc3b28a349e8.r2.dev/remitos/2105.pdf",
  "salida_real": null,
  "origen_salida": null,
  "peon_medido": false,
  "fecha_corte_precio": "2026-10-23T20:41:49.270Z",
  "estimado": {
    "manejo_horas": 0.2602777777777778,
    "peon_horas": 1,
    "total_horas": 1.2602777777777778,
    "distancia_km": 4.337
  },
  "real": {
    "manejo_horas": 0.0002622222222222222,
    "peon_horas": 0.0002427777777777778,
    "total_horas": 0.000505,
    "distancia_km": 0,
    "peon_completo": false
  }
}
```
Con salida detectada (real): `salida_real` = la detectada, `origen_salida: "GPS"`, `peon_medido: true`. El
corte es el primer ping afuera: lo que el GPS siguio midiendo despues (4 s afuera) ya no suma:
```json
{
  "mensaje": "Viaje finalizado",
  "id_viaje": 2106,
  "estado": "FINALIZADO",
  "cerrado_por": "ORGANIZACION",
  "precio_real": 0,
  "remito_url": "https://pub-259e35cb295345b4b029cc3b28a349e8.r2.dev/remitos/2106.pdf",
  "salida_real": "2026-10-23T20:42:00.473Z",
  "origen_salida": "GPS",
  "peon_medido": true,
  "fecha_corte_precio": "2026-10-23T20:42:00.473Z",
  "estimado": {
    "manejo_horas": 0.2586111111111111,
    "peon_horas": 1,
    "total_horas": 1.2586111111111111,
    "distancia_km": 4.337
  },
  "real": {
    "manejo_horas": 0.0002666666666666667,
    "peon_horas": 0.0003972222222222222,
    "total_horas": 0.0006638888888888889,
    "distancia_km": 0,
    "peon_completo": true
  }
}
```

**Errores posibles** (en este orden):
| Status | Body | Causa |
|--------|------|-------|
| 404 | `{ "error": "Viaje no encontrado" }` | No existe o es de otra PyME |
| 409 | `{ "error": "El viaje ya fue cerrado por el chofer" }` (o `por la empresa` / `automaticamente`) | Ya está `FINALIZADO` |
| 400 | `{ "error": "No se puede finalizar un viaje en estado CONFIRMADO" }` | No está en curso |
| 409 | `{ "error": "El chofer todavia no llego a la ultima parada: no se puede finalizar el viaje" }` | No llegó a la última |
| 409 | `{"error": "Todavia no se puede finalizar: el cierre manual se habilita a las 18:11 (hora prevista de fin) o cuando el GPS detecte la salida de la ultima parada"}` | Antes de la hora prevista y sin salida detectada |
| 409 | `{ "error": "El viaje ya fue cerrado por el chofer" }` | Carrera: el chofer tocó Salir (o se cerró solo) en ese instante. Gana uno solo |

Emite `viaje:finalizado` a la PyME y al chofer.

### Cierre automático

Todo viaje de PyME en curso (`CARGANDO`, `EN_RUTA` o `DESCARGANDO`) se **cierra solo** (`FINALIZADO`,
`cerrado_por: "AUTOMATICO"`):
- a fin del día;
- si el chofer ya llegó a la última parada y la hora prevista de fin cae **después** del fin del día, a
  la hora prevista de fin + `CIERRE_EXTENSION_MINUTOS` (2 h).

Qué queda escrito:
- **Llegó a la última:** se cierra completo, con las mismas reglas de datos que el finalizar de la PyME.
- **No llegó:** se cierra **incompleto**. Las paradas que no visitó quedan `no_visitada: true` y el
  bloque `cierre.incompleto` es `true`.
- La parada en la que estaba usa su salida detectada si la hay; si no, queda vacía y su peón no medido.
- El precio se corta así:
  - en esa parada: en la salida detectada, o si no en la llegada + su peón estimado;
  - manejando (`EN_RUTA`): en el menor entre el último ping y la salida de la parada anterior + el
    manejo estimado del tramo, y nunca antes de esa salida.

Emite `viaje:finalizado` a la PyME y al chofer. No hay pollers: hay un timer por viaje (armado al
iniciar y re-armado al llegar a la última), un barrido al arrancar el server y un chequeo perezoso
antes de las lecturas y acciones de la PyME y del chofer.

Cualquier acción del chofer sobre un viaje cerrado por la empresa o por el automático (`salir`,
`confirmar-parada`) da `409` con `"El viaje ya fue cerrado por la empresa"` /
`"El viaje ya fue cerrado automaticamente"`. Los pings GPS de un viaje cerrado se ignoran sin error.

### Campos nuevos en el viaje

Las listas y el detalle de la PyME y del chofer suman el bloque **`cierre`** (real, en la última parada
antes de la hora prevista):
```json
"cierre": {
  "cerrado_por": null,
  "incompleto": false,
  "cierre_manual_desde": "2026-10-23T21:11:33.713Z",
  "cierre_manual_habilitado": false,
  "motivo_habilitacion": null,
  "hora_prevista_fin": "2026-10-23T21:11:33.713Z",
  "salida_detectada": null,
  "cierre_automatico_en": "2026-10-24T02:59:59.000Z",
  "fecha_corte_precio": null
}
```
| Campo | Qué es |
|---|---|
| `cerrado_por` | `CHOFER` (Salir) / `ORGANIZACION` (finalizar) / `AUTOMATICO`. `null` si no está `FINALIZADO` o es anterior a este cambio |
| `incompleto` | `true` si se cerró solo sin que el chofer llegara a la última parada |
| `cierre_manual_desde` | Desde cuándo la PyME puede finalizar: `min(hora prevista de fin, salida detectada de la última)`. `null` si no llegó a la última o si no está en curso |
| `cierre_manual_habilitado` | `true` si ese momento ya pasó |
| `motivo_habilitacion` | `TIEMPO` / `GPS` (lo que lo habilitó primero), si está habilitado |
| `hora_prevista_fin` | `llegada_real` a la última + su peón estimado |
| `salida_detectada` | La salida detectada de la **última** parada, si hay |
| `cierre_automatico_en` | Cuándo se va a cerrar solo, si está en curso |
| `fecha_corte_precio` | En qué instante terminó la medición del precio real (cuando está `FINALIZADO`) |

Cada parada suma `salida_detectada`, `origen_salida` (`CHOFER` / `GPS`), `no_visitada` y `peon_medido`:
- `true`: se midió;
- `false`: el viaje terminó sin salida ni peón (no medido, excluido de las métricas);
- `null`: no llegó, o todavía está en la parada.

El bloque `real` suma `peon_completo` (`false` si alguna parada visitada quedó sin peón medido). La fila
del viaje trae también las columnas `cerrado_por` y `fecha_corte_precio`.

`viaje:cierre_habilitado` (solo a la PyME, una vez por viaje; real, por TIEMPO)
```json
{
  "id_viaje": 2105,
  "id_organizacion": 242,
  "motivo": "TIEMPO",
  "cierre_manual_desde": "2026-10-23T20:41:49.270Z",
  "hora_prevista_fin": "2026-10-23T20:41:49.270Z",
  "salida_detectada": null
}
```
Por GPS (real):
```json
{
  "id_viaje": 2106,
  "id_organizacion": 242,
  "motivo": "GPS",
  "cierre_manual_desde": "2026-10-23T20:42:00.473Z",
  "hora_prevista_fin": "2026-10-23T21:11:59.806Z",
  "salida_detectada": "2026-10-23T20:42:00.473Z"
}
```

`viaje:finalizado` suma `cerrado_por`, `incompleto`, `paradas_no_visitadas` (ids) y
`fecha_corte_precio`. Cada parada del evento suma `salida_detectada`, `origen_salida`, `no_visitada` y
`peon_medido`.

`viaje:finalizado` de un cierre automatico **incompleto** (real). El chofer salio de la parada 1, mando
un ping manejando y no llego a la 2. El corte es ese ping (el minimo entre el ultimo ping y la salida
+ el manejo estimado del tramo). `real.manejo_horas` es justo salida de la 1 -> corte: el tramo en curso
suma al manejo. `precio_real` da 0 porque el acumulado GPS al corte es de un solo ping:
```json
{
  "id_viaje": 2363,
  "precio_real": 0,
  "desglose": {
    "precio_por_tiempo": 0,
    "precio_por_distancia": null,
    "tiempo_horas": 0,
    "distancia_km": 0,
    "tiempo_capital": 0,
    "distancia_provincia": null,
    "tarifa_hora": 3500,
    "tarifa_km": null
  },
  "remito_url": "https://pub-259e35cb295345b4b029cc3b28a349e8.r2.dev/remitos/2363.pdf",
  "duracion_real": null,
  "duracion_carga": 0,
  "duracion_descarga": null,
  "duracion_aproximacion_origen": 0,
  "puntualidad_inicio": "A_TIEMPO",
  "estimado": {
    "manejo_horas": 0.2088888888888889,
    "peon_horas": 1,
    "total_horas": 1.208888888888889,
    "distancia_km": 4.337
  },
  "real": {
    "manejo_horas": 0.0002033333333333333,
    "peon_horas": 0.0002069444444444444,
    "total_horas": 0.00041027777777777775,
    "distancia_km": 0,
    "peon_completo": true
  },
  "paradas": [
    {
      "id_parada": 4797,
      "orden": 1,
      "llegada_estimada": "2026-10-24T03:05:59.884Z",
      "salida_estimada": "2026-10-24T03:35:59.884Z",
      "llegada_real": "2026-10-24T03:04:02.342Z",
      "salida_real": "2026-10-24T03:04:03.087Z",
      "salida_detectada": null,
      "origen_salida": "CHOFER",
      "no_visitada": false,
      "peon_medido": true,
      "peon_estimado_min": 30,
      "manejo_estimado_min": null,
      "peon_real_min": 0,
      "manejo_real_min": null,
      "diferencia_min": -2
    },
    {
      "id_parada": 4798,
      "orden": 2,
      "llegada_estimada": "2026-10-24T03:48:31.884Z",
      "salida_estimada": "2026-10-24T04:18:31.884Z",
      "llegada_real": null,
      "salida_real": null,
      "salida_detectada": null,
      "origen_salida": null,
      "no_visitada": true,
      "peon_medido": null,
      "peon_estimado_min": 30,
      "manejo_estimado_min": 13,
      "peon_real_min": null,
      "manejo_real_min": null,
      "diferencia_min": null
    }
  ],
  "cerrado_por": "AUTOMATICO",
  "incompleto": true,
  "paradas_no_visitadas": [
    4798
  ],
  "fecha_corte_precio": "2026-10-24T03:04:03.819Z"
}
```

---

## Lugares guardados y series de viajes (Paso 4)

Dos herramientas de la PyME para no cargar lo mismo cada vez:

- **Lugares guardados**: direcciones frecuentes con nombre ("Depósito Pilar"). Se usan como parada
  al crear o editar un viaje y en las series.
- **Series**: una recurrencia (todos los días, ciertos días de la semana, semanal o mensual, a una
  hora) que genera **de una vez** todos los viajes de los próximos 30 días.

Todas las rutas: **Autenticación** requerida; leer (listar / detalle) con `VER_VIAJES`, crear / editar /
borrar / cancelar con `GESTIONAR_VIAJES` (ver [Dueño y permisos](#dueño-y-permisos)). Un
lugar o una serie de **otra** PyME responde `404` (por su ruta) o `403` (por la ruta de la otra PyME),
igual que los viajes.

### Lo que ve el chofer

El chofer **nunca** ve el nombre de un lugar guardado. Las paradas que recibe (lista y detalle de
[`/api/choferes/viajes`](#get-apichoferesviajes), `GET /api/viajes/:id`, todos los sockets y el remito
PDF) traen solo dirección y coordenadas: ni `lugar` ni `id_lugar`. Ningún evento de socket lleva el
nombre, tampoco los que recibe la PyME: el nombre se ve por REST.

| Campo de la parada | PyME | Chofer |
|---|---|---|
| `direccion`, `latitud`, `longitud`, tiempos | ✔ | ✔ |
| `id_lugar` | ✔ | — |
| `lugar` `{ id_lugar, nombre, activo }` | ✔ | — |

Parada de un viaje creado con `{ "id_lugar": 40 }` como origen. **PyME** (`GET
/api/organizaciones/:id/viajes/:idViaje`, real, recortado):
```json
{
  "id_parada": 2343,
  "orden": 1,
  "direccion": "Ruta 8 km 50, Pilar",
  "latitud": -34.6037,
  "longitud": -58.3816,
  "estado": "PENDIENTE",
  "llegada_estimada": "2026-10-10T04:15:44.206Z",
  "peon_estimado_min": 30,
  "id_lugar": 40,
  "lugar": { "id_lugar": 40, "nombre": "Deposito Pilar", "activo": true }
}
```
La misma parada para el **chofer** (`GET /api/choferes/viajes/:id`, real, recortado):
```json
{
  "id_parada": 2343,
  "orden": 1,
  "direccion": "Ruta 8 km 50, Pilar",
  "latitud": -34.6037,
  "longitud": -58.3816,
  "estado": "PENDIENTE",
  "llegada_estimada": "2026-10-10T04:15:44.206Z",
  "peon_estimado_min": 30
}
```

**Snapshot.** La dirección y las coordenadas se **copian** a la parada al crear o editar el viaje (o la
serie). Editar o borrar el lugar después **no** cambia viajes ni series existentes. Lo que sí sigue al
lugar es el **nombre** que ve la PyME (`lugar.nombre` es el actual, y `lugar.activo` es `false` si se
borró).

### Lugares guardados

#### POST /api/organizaciones/:id/lugares

**Body:**
```json
{ "nombre": "Deposito Pilar", "direccion": "Ruta 8 km 50, Pilar", "lat": -34.6037, "lng": -58.3816 }
```
- `nombre`: 1 a 80 caracteres. Se guarda sin espacios de más. **Único entre los lugares activos de la
  PyME, sin distinguir mayúsculas** ("deposito PILAR" choca con "Deposito Pilar"). Otra PyME puede
  usar el mismo nombre.
- `direccion`: 1 a 300 caracteres. Es lo que verá el chofer.
- `lat` (-90 a 90) y `lng` (-180 a 180).

**Respuesta — 201** (real):
```json
{
  "id_lugar": 40,
  "id_organizacion": 153,
  "nombre": "Deposito Pilar",
  "direccion": "Ruta 8 km 50, Pilar",
  "lat": -34.6037,
  "lng": -58.3816,
  "activo": true,
  "creado_en": "2026-10-10T03:05:40.021Z",
  "actualizado_en": "2026-10-10T03:05:40.021Z"
}
```

**Errores:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "Ya existe un lugar con ese nombre" }` | Otro lugar **activo** de la PyME con ese nombre |
| 400 | `{ "error": "lat invalida" }` (y similares) | Body inválido |
| 403 | `{ "error": "La PyME esta suspendida: no puede crear ni modificar lugares" }` | PyME `SUSPENDIDA` |
| 403 | `{ "error": "No perteneces a esta PyME" }` | No sos miembro activo |

#### GET /api/organizaciones/:id/lugares

Los lugares **activos**, ordenados por nombre. **200** (real):
```json
[
  { "id_lugar": 41, "id_organizacion": 153, "nombre": "Cliente Recoleta", "direccion": "Av. Alvear 1800, CABA", "lat": -34.5895, "lng": -58.3974, "activo": true, "creado_en": "2026-10-10T03:05:40.469Z", "actualizado_en": "2026-10-10T03:05:40.469Z" },
  { "id_lugar": 40, "id_organizacion": 153, "nombre": "Deposito Pilar", "direccion": "Ruta 8 km 50, Pilar", "lat": -34.6037, "lng": -58.3816, "activo": true, "creado_en": "2026-10-10T03:05:40.021Z", "actualizado_en": "2026-10-10T03:05:40.021Z" }
]
```

#### PUT /api/organizaciones/:id/lugares/:idLugar

Edición parcial: `nombre`, `direccion`, `lat` y/o `lng` (al menos uno; si no → `400 { "error": "Mandá
al menos un campo para editar (nombre, direccion, lat o lng)" }`). Responde **200** con el lugar, como
el `POST`. Los viajes y series que ya lo usaron **no** cambian.

| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "Ya existe un lugar con ese nombre" }` | El nombre nuevo choca con otro activo (renombrarlo a sí mismo con otras mayúsculas vale) |
| 403 | `{ "error": "La PyME esta suspendida: no puede crear ni modificar lugares" }` | PyME `SUSPENDIDA` |
| 404 | `{ "error": "Lugar no encontrado" }` | No existe, es de otra PyME o está borrado |
| 409 | `{ "error": "El lugar cambio mientras se procesaba tu pedido: volve a cargarlo" }` | Otro pedido lo borró al mismo tiempo |

#### DELETE /api/organizaciones/:id/lugares/:idLugar

Borrado **lógico**: deja de aparecer en la lista y ya no se puede usar en viajes nuevos (`400 "El lugar
N no existe o no esta activo"`). Su nombre queda libre. Permitido aunque la PyME esté `SUSPENDIDA`.
**200** (real):
```json
{ "mensaje": "Lugar borrado", "id_lugar": 42 }
```
`404 { "error": "Lugar no encontrado" }` si no existe, es de otra PyME o ya estaba borrado.

### Series de viajes

#### POST /api/organizaciones/:id/series

Crea la serie y **todos** sus viajes de una vez. Cada viaje es un viaje de PyME normal: queda
`ASIGNADO` al chofer, con su propia estimación de Google (tráfico y hora pico según **su** fecha), su
vencimiento y su historial. **Todo o nada:** primero se estiman todos los viajes; si Google falla en
cualquiera → `503` y **no se crea nada** (ni la serie ni ningún viaje).

**Body** (`DIARIA`):
```json
{
  "id_conductor": 357,
  "frecuencia": "DIARIA",
  "hora": "09:00",
  "fecha_desde": "2026-10-11",
  "fecha_hasta": "2026-10-12",
  "paradas": [{ "id_lugar": 40 }, { "lat": -34.5895, "lng": -58.3974, "direccion": "Recoleta, CABA" }],
  "motivo": "Reparto diario Pilar",
  "descripcion": "Reparto diario"
}
```

| Campo | |
|---|---|
| `frecuencia` | `DIARIA` · `DIAS_SEMANA` (con `dias_semana`, p. ej. `[1, 3, 5]`) · `SEMANAL` (con `dia_semana`) · `MENSUAL` (con `dia_mes`, 1 a 31) |
| `dias_semana` / `dia_semana` | **1 = lunes … 7 = domingo** |
| `hora` | `"HH:MM"` (00:00 a 23:59), **hora de Argentina** (`America/Argentina/Buenos_Aires`). "Todos los días a las 9:00" son las 9:00 en Argentina (`12:00Z`) |
| `fecha_desde` | `"YYYY-MM-DD"` (fecha de Argentina), de hoy a hoy + 90 días |
| `fecha_hasta` | Opcional, por defecto `fecha_desde` + 30 días; como máximo eso. La ventana es **inclusiva**: una serie diaria genera hasta **31** viajes |
| `paradas` | Igual que un viaje (coordenadas o `{ id_lugar }`), máximo `MAX_PARADAS_POR_VIAJE` |
| `id_conductor`, `motivo`, `descripcion` | Igual que [crear un viaje](#post-apiorganizacionesidviajes): chofer vinculado con vehículo propio, `motivo` (1 a 120) y `descripcion` (1 a 500) **obligatorios**. Se copian a cada viaje generado (después cada viaje se edita por su cuenta). `condiciones_requeridas` ya no existe: se ignora |

- **Ocurrencias salteadas:** las que no cumplen `ANTICIPACION_MINIMA_MINUTOS` (la misma regla que
  crear un viaje) no se crean y vuelven en `salteadas` con `motivo`: `PASADA` (ya pasó) o
  `SIN_ANTICIPACION`.
- **`MENSUAL` con día 29, 30 o 31** en un mes que no lo tiene: el viaje va el **último día de ese mes**
  (el 31 de noviembre → el 30) y aparece en `ajustadas` con `motivo: "FIN_DE_MES"`.
- La serie **no se renueva sola**.

**Respuesta — 201** (real; `viajes` recortados: cada uno tiene **el mismo formato** que
[`GET /api/organizaciones/:id/viajes/:idViaje`](#get-apiorganizacionesidviajesidviaje), con `id_serie`):
```json
{
  "serie": {
    "id_serie": 38,
    "id_organizacion": 153,
    "id_creador": 762,
    "id_conductor": 357,
    "conductor": { "id_conductor": 357, "id_usuario": 763, "nombre": "Chofer", "apellido": "Ejemplo" },
    "frecuencia": "DIARIA",
    "dias_semana": [],
    "dia_semana": null,
    "dia_mes": null,
    "hora": "09:00",
    "zona_horaria": "America/Argentina/Buenos_Aires",
    "fecha_desde": "2026-10-11",
    "fecha_hasta": "2026-10-12",
    "paradas": [
      { "lat": -34.6037, "lng": -58.3816, "orden": 1, "id_lugar": 40, "direccion": "Ruta 8 km 50, Pilar", "lugar": { "id_lugar": 40, "nombre": "Deposito Pilar", "activo": true } },
      { "lat": -34.5895, "lng": -58.3974, "orden": 2, "id_lugar": null, "direccion": "Recoleta, CABA", "lugar": null }
    ],
    "descripcion": "Reparto diario",
    "motivo": "Reparto diario Pilar",
    "estado": "ACTIVA",
    "fecha_baja": null,
    "creado_en": "2026-10-10T03:05:48.681Z",
    "actualizado_en": "2026-10-10T03:05:48.681Z"
  },
  "viajes": [
    { "id_viaje": 1159, "id_serie": 38, "estado": "ASIGNADO", "fecha_programada": "2026-10-11T12:00:00.000Z", "precio_estimado": 1026.388888888889, "paradas": ["…"], "…": "…" },
    { "id_viaje": 1160, "id_serie": 38, "estado": "ASIGNADO", "fecha_programada": "2026-10-12T12:00:00.000Z", "precio_estimado": 1223.611111111111, "paradas": ["…"], "…": "…" }
  ],
  "salteadas": [],
  "ajustadas": []
}
```
`MENSUAL` con `dia_mes: 31` desde el 10/11 (real, recortado):
```json
{ "viajes": [{ "fecha_programada": "2026-11-30T21:00:00.000Z", "…": "…" }], "salteadas": [], "ajustadas": [{ "fecha": "2026-11-30", "motivo": "FIN_DE_MES" }] }
```

**Errores:**
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "La serie no genera ningun viaje en esa ventana", "salteadas": [{ "fecha": "2026-10-10", "fecha_programada": "2026-10-10T03:01:00.000Z", "motivo": "PASADA" }] }` | Todas las ocurrencias quedaron salteadas (real) |
| 400 | `{ "error": "fecha_hasta puede ser como maximo 30 dias despues de fecha_desde" }` | Ventana de más de 30 días |
| 400 | `{ "error": "fecha_desde no puede ser anterior a hoy" }` / `"... mas de 90 dias despues de hoy"` | `fecha_desde` fuera de rango |
| 400 | `{ "error": "dias_semana tiene dias repetidos" }`, `"dia_mes es requerido para MENSUAL"`, `"hora debe tener el formato HH:MM (00:00 a 23:59), hora de Argentina"`, `"frecuencia debe ser DIARIA, DIAS_SEMANA, SEMANAL o MENSUAL"` | Body inválido |
| 400 | `{ "error": "Un viaje puede tener como máximo 10 paradas" }` | Más de `MAX_PARADAS_POR_VIAJE` paradas |
| 400 | `{ "error": "El lugar 42 no existe o no esta activo" }` | Lugar borrado, inexistente o de otra PyME |
| 400 | `{ "error": "El chofer no esta vinculado a esta PyME" }` / sin vehículo compatible | Igual que crear un viaje (también si se desvinculó mientras se creaba la serie) |
| 400 | `{ "error": "No hay una ruta en auto entre la parada 1 y la parada 2. Revisá las direcciones." }` | Google no encuentra ruta. No se creó nada |
| 403 | `{ "error": "La PyME esta suspendida: no puede crear ni modificar viajes" }` | PyME `SUSPENDIDA` |
| 503 | `{ "error": "No se pudo calcular la ruta. Probá de nuevo en unos minutos." }` | Google no respondió (o se superó `SERIE_TIMEOUT_MS` en total). **No se creó nada** |

**Tiempo de respuesta:** una serie diaria de 30 viajes de 2 paradas tarda unos **3 a 4 segundos**
(medido: estimaciones ~0.8 s con 4 en paralelo, transacción ~0.6 s). Conviene mostrar un "Creando…".

Emite **un solo** [`serie:asignada`](#websocket--serieasignada-y-seriecancelada) al chofer y a la PyME
(no un `viaje:asignado` por viaje).

#### GET /api/organizaciones/:id/series

Las series de la PyME, las más nuevas primero, cada una con `resumen_viajes` (cuántos viajes hay en cada
estado). Filtro opcional `?estado=ACTIVA|CANCELADA|BORRADA`. **200** (real):
```json
[
  {
    "id_serie": 38,
    "id_organizacion": 153,
    "id_conductor": 357,
    "conductor": { "id_conductor": 357, "id_usuario": 763, "nombre": "Chofer", "apellido": "Ejemplo" },
    "frecuencia": "DIARIA",
    "hora": "09:00",
    "zona_horaria": "America/Argentina/Buenos_Aires",
    "fecha_desde": "2026-10-11",
    "fecha_hasta": "2026-10-12",
    "estado": "ACTIVA",
    "…": "…",
    "resumen_viajes": { "total": 2, "por_estado": { "ASIGNADO": 2 } }
  }
]
```

#### GET /api/organizaciones/:id/series/:idSerie

La serie (mismo formato que en la respuesta de crear) con sus `viajes`: todos los que generó, con el
estado **actual** de cada uno (incluidos los que se editaron, reasignaron o cancelaron por separado).
`404 { "error": "Serie no encontrada" }` si no existe o es de otra PyME.

#### POST /api/organizaciones/:id/series/:idSerie/cancelar

La serie pasa a `CANCELADA`. **Los viajes ya creados no se tocan**: cada uno se cancela (o no) por su
ruta. Permitido aunque la PyME esté `SUSPENDIDA`. Sin body. **200** (real):
```json
{
  "mensaje": "Serie cancelada. Sus viajes no se modificaron",
  "id_serie": 38,
  "estado": "CANCELADA",
  "fecha_baja": "2026-10-10T03:05:53.654Z"
}
```
| Status | Body | Causa |
|--------|------|-------|
| 400 | `{ "error": "No se puede cancelar una serie en estado CANCELADA" }` | Ya estaba cancelada (o `BORRADA`) |
| 404 | `{ "error": "Serie no encontrada" }` | No existe o es de otra PyME |
| 409 | `{ "error": "La serie cambio de estado mientras se procesaba tu pedido: volve a cargarla" }` | Otro pedido la canceló (o se desvinculó el chofer) al mismo tiempo |

#### Viajes de una serie

- Se editan, reasignan y cancelan **uno por uno** con las rutas de siempre
  ([`PUT`](#put-apiorganizacionesidviajesidviaje),
  [`reasignar`](#post-apiorganizacionesidviajesidviajereasignar),
  [`cancelar`](#post-apiorganizacionesidviajesidviajecancelar)). El cambio **no** se propaga a la
  serie ni a los otros viajes; el viaje conserva su `id_serie`.
- El chofer los confirma o rechaza **uno por uno** (no hay confirmación masiva) y los ve como viajes
  normales en [`GET /api/choferes/viajes`](#get-apichoferesviajes), con `id_serie`. No tiene rutas de
  series.
- **Desvincular al chofer** cancela sus viajes con la PyME (como siempre) y pasa sus series activas
  con esa PyME a `BORRADA` (`series_borradas` en la respuesta).

#### WebSocket — serie:asignada y serie:cancelada

`serie:asignada` — al chofer y a la sala de la PyME, **una vez** por serie. Cada viaje con el mismo
formato que [`viaje:asignado`](#websocket--eventos-del-viaje-interno) (sin nombres de lugar). Real:
```json
{
  "id_serie": 38,
  "id_organizacion": 153,
  "organizacion": { "id_organizacion": 153, "nombre": "Distribuidora Ejemplo" },
  "frecuencia": "DIARIA",
  "hora": "09:00",
  "zona_horaria": "America/Argentina/Buenos_Aires",
  "fecha_desde": "2026-10-11",
  "fecha_hasta": "2026-10-12",
  "cantidad_viajes": 2,
  "viajes": [
    {
      "id_viaje": 1159,
      "id_organizacion": 153,
      "organizacion": { "id_organizacion": 153, "nombre": "Distribuidora Ejemplo" },
      "estado": "ASIGNADO",
      "fecha_programada": "2026-10-11T12:00:00.000Z",
      "precio_estimado": 1026.388888888889,
      "descripcion": "Reparto diario",
      "motivo": "Reparto diario Pilar",
      "id_serie": 38,
      "paradas": [
        { "id_parada": 2349, "orden": 1, "direccion": "Ruta 8 km 50, Pilar", "latitud": -34.6037, "longitud": -58.3816 },
        { "id_parada": 2350, "orden": 2, "direccion": "Recoleta, CABA", "latitud": -34.5895, "longitud": -58.3974 }
      ]
    },
    { "id_viaje": 1160, "…": "…" }
  ]
}
```
`serie:cancelada` — solo a la PyME. Real: `{ "id_serie": 38, "id_organizacion": 153, "estado": "CANCELADA" }`

`viaje:asignado`, `viaje:editado` y los demás eventos del viaje traen ahora `id_serie` (`null` si el
viaje no es de una serie).

---

<a id="precio-v2"></a>
## Precio v3 de los viajes de PyME (desde el 21-11-2026)

Los viajes **nuevos** (crear, crear serie, editar, `estimar-precio`) salen con `version_precio: 3`.
La v2 (sección siguiente) sigue para los viajes creados con ella: **un viaje se cierra, se muestra en
vivo y se calcula siempre con la versión con la que se estimó**. Editar un viaje v1 o v2 lo pasa a
la versión activa (se recalcula aunque solo cambie el motivo). El backend puede volver a la v2 para los
viajes nuevos con `PRECIO_VERSION_ACTIVA=2`: el front tiene que aceptar `version_precio` 2 y 3.

Por qué: la v2 daba precios muy altos en viajes simples (bloque mínimo de 2 h, cobro fijo de $25.000
por parada además de su tiempo, y todos los km de un recorrido cobrados como "de ida" con la vuelta
incluida). La v3 usa la estructura de las apps (bandera + km + minutos) y cobra la vuelta con los km
reales del regreso.

```
precio = max(MÍNIMO, BANDERA + (km recorridos + km de regreso) × KM + minutos × MINUTO)
         + ayudantes + recargo Provincia + escalera por piso, + IVA (factura A) + peajes
```

- **minutos**: estimado = manejo con tránsito + 15 por parada; medido = reloj desde la llegada a la
  parada 1 hasta el corte. Se suben a fracciones de 5 minutos.
- **km de regreso**: con 2 paradas, los mismos km del recorrido; con más, la distancia de la última
  parada a la primera (línea recta × 1,3, con tope en los km recorridos).
- **ayudantes** (LIVIANO / CAMION): $12.000 la hora cada uno, mínimo 2 horas. EQUIPO los incluye.
- **Provincia**: 10 % de bandera + minutos si alguna parada está fuera de CABA (no en CAMION).
- **escalera**: $10.000 por piso (suma de las paradas con acceso `ESCALERA`).
- **paradas extra**: sin cobro fijo (las paga el tiempo).

Parámetros por defecto (ARS, sin IVA):

| Servicio | Bandera | Por km | Por minuto | Mínimo |
|---|---|---|---|---|
| LIVIANO | 11.500 | 1.370 | 350 | 45.000 |
| EQUIPO | 35.000 | 1.800 | 1.400 | 150.000 |
| CAMION | 40.000 | 2.500 | 930 | 260.000 |

Ejemplos (LIVIANO, sin ayudante, sin factura, sin peajes): Palermo → Caballito (6 km) **$47.000**
(v2: $84.000); Belgrano → San Cristóbal (9,4 km) **$60.000** (v2: $84.000); reparto de 6 paradas
en CABA (30 km) **$134.000** (v2: $240.000); Belgrano → La Plata **$235.000** (v2: $298.000).

### Desglose v3

Mismas claves comunes que la v2: `version` (3), `servicio`, `horas`, `horas_facturables`,
`tiempo`, `km_ida` (= km recorridos), `distancia`, `regimen`, `precio_base`, `ayudantes`,
`costo_ayudantes`, `recargo_provincia`, `recargo_escalera`, `paradas_extra`, `monto_paradas_extra`,
`subtotal_sin_iva`, `factura_a`, `iva`, `peajes`, `fuente_peajes`, `peajes_detalle`,
`ajuste_redondeo`, `total`, `bajo`, `alto`, `parametros`, `entradas`. Cambia el sentido de:

- `regimen`: `"MINIMO"` (se cobró el mínimo) o `"TARIFA"` (bandera + km + minutos). En la v2 era
  `"TIEMPO"` / `"DISTANCIA"`.
- `tiempo` = bandera + minutos; `horas_facturables` = `minutos_cobrables / 60`.

Se suman: `minutos`, `minutos_cobrables`, `bandera`, `monto_minutos`, `km_recorridos`,
`km_regreso`, `km_cobrables`, `minimo`, `minimo_aplicado`, `horas_ayudante`, `pisos_escalera`.
No existe `tiempo_base` (es de la v2). `parametros`: `bandera`, `km`, `minuto`, `minimo`,
`regreso_porcentaje`, `fraccion_minutos`, `hora_ayudante`, `ayudante_minimo_horas`,
`recargo_provincia_porcentaje`, `escalera_por_piso`, `parada_extra`, `iva_porcentaje`,
`redondeo`, `rango_bajo_porcentaje`, `rango_alto_porcentaje`.

Columnas de compatibilidad del viaje v3: `tarifa_hora` = minuto × 60 del servicio, `tarifa_km` = km
del servicio. El dataset admin (`GET /api/admin/precios/dataset`) trae viajes v2 y v3 con la columna
`version_precio`.

## Precio v2 de los viajes de PyME

El precio de los viajes **internos** (de PyME) pasa a la **v2**, calibrada con 52 presupuestos
reales de fleteros. El marketplace (`POST /api/viajes`, `POST /api/viajes/estimar-costo`, el cierre
legacy) **no cambia**: sigue con las tarifas por zona y hora pico.

### Versión de cada viaje

- `version_precio`: `2` en todo viaje creado o editado desde este cambio; `null` en los viajes
  anteriores (v1). Un viaje se **cierra, se muestra en vivo y se calcula siempre con la versión
  con la que se estimó**: un `null` sigue con la fórmula vieja hasta el final.
- `precio_parametros`: el **snapshot** de todos los parámetros y entradas con los que se estimó.
  El precio medido y el vivo usan ese snapshot: cambiar la configuración no altera viajes ya
  creados.
- Editar un viaje v1 lo pasa a v2 (se recalcula aunque solo cambie el motivo).

### La fórmula

```
h         = max(horas mínimas del servicio, horas subidas a la fracción de 30 min)
tiempo    = mínimo del servicio + (h - horas mínimas) × precio hora del servicio
            (+ h × ayudantes × hora de ayudante, salvo EQUIPO)
distancia = km de ida × precio por km
precio    = max(tiempo, distancia)           régimen TIEMPO si distancia <= tiempo
+ 10 % del tiempo si hay parada fuera de CABA, régimen TIEMPO y no es CAMION
+ 25 % del tiempo si alguna parada tiene acceso por ESCALERA
+ 25.000 por cada parada después de la segunda
IVA 21 % sobre ese subtotal si el viaje lleva factura A (los peajes NO llevan IVA)
total = subtotal + IVA + peajes, redondeado a $1.000 (mitades hacia arriba)
rango = total −20 % / +30 %, redondeados igual
```

Los valores son configurables (variables `PRECIO_*`, ver `.env.example`). Todo en **pesos
enteros**.

- **Estimado** (crear, editar, serie, estimar-precio): km de ida = suma de los tramos de Google
  (sin vuelta); horas = manejo con tránsito + 15 min por parada.
- **Medido** (al cerrar): horas = reloj real desde la llegada a la parada 1 hasta el instante de
  corte (`fecha_corte_precio`); km = distancia GPS hasta el corte. Si el GPS no es confiable (menos
  de 10 pings, o menos del 50 % de la distancia de referencia) se usa la estimada y el desglose lo
  dice en `entradas.fuente_km`: `GPS`, `ESTIMADA`, o `ESTIMADA_PARCIAL` en un cierre incompleto
  (no llegó a la última, o se canceló en curso), que usa solo los km estimados de los tramos hasta
  la última parada a la que llegó. El precio nunca sale 0 por falta de GPS.
- **En vivo** (`costo-acumulado` y `costo:actualizar`): la misma fórmula con lo medido hasta ahora
  (fallback a la distancia estimada completa).

**En v2, `precio_estimado` y `precio_real` incluyen el IVA (si hay factura A) y los peajes.** El
subtotal sin IVA, el IVA y los peajes van separados en el desglose (`subtotal_sin_iva`, `iva`,
`peajes`, `fuente_peajes`).

### El desglose v2

`desglose_estimado` (respuesta de crear), `precio_estimado_desglose` y `precio_medido_desglose`
(columnas del viaje), `desglose` de `costo-acumulado`, `costo:actualizar` y `viaje:finalizado`:

```json
{
  "version": 2,
  "servicio": "LIVIANO",
  "horas": 0.70, "horas_facturables": 2,
  "tiempo_base": 84000, "ayudantes": 1, "costo_ayudantes": 24000, "tiempo": 108000,
  "km_ida": 4.32, "distancia": 19440, "regimen": "TIEMPO", "precio_base": 108000,
  "recargo_provincia": 0, "recargo_escalera": 27000,
  "paradas_extra": 0, "monto_paradas_extra": 0,
  "subtotal_sin_iva": 135000, "factura_a": false, "iva": 0,
  "peajes": 0, "fuente_peajes": "NINGUNA",
  "peajes_detalle": { "google_ida": null, "factor_vuelta": 2, "multiplicador": 1, "google_total": null, "pyme": null, "usados": 0, "fuente": "NINGUNA", "incompleto": null, "error": false },
  "ajuste_redondeo": 0, "total": 135000, "bajo": 108000, "alto": 176000,
  "parametros": { "minimo": 84000, "minimo_horas": 2, "hora": 37500, "hora_ayudante": 12000, "km_ida": 4500, "...": "..." },
  "entradas": { "km_ida": 4.32, "horas": 0.70, "servicio": "LIVIANO", "ayudantes": 1, "provincia": false, "escalera": true, "fuente_km": "GPS", "...": "..." }
}
```

En el medido, `entradas` suma `fuente_km`, `km_gps`, `pings`, `referencia_km`, `km_estimados` y
`horas_estimadas`.

**Compatibilidad**: en v2 `zona` se sigue calculando; `tarifa_hora` = precio hora del servicio y
`tarifa_km` = precio por km del snapshot; `tiempo_capital` y `distancia_provincia` quedan `null`
(también al cerrar). No hay hora pico en v2.

### Peajes: Google y lo que declara la PyME

Los peajes se calculan **automáticamente con Google** (Routes API, `extraComputations: TOLLS`,
pase `AR_TELEPASE`). Es **una sola llamada por cálculo**, aparte de las llamadas por tramo, con
origen = primera parada, destino = última y el resto como intermedias. Sale a la hora de salida
estimada del origen: **la tarifa depende de la franja horaria** (Belgrano → La Plata: ARS 6.483,84
de ida a las 08:00 y 5.187,06 a las 14:00).

- **Monto de Google** = peaje de **ida** × `PRECIO_PEAJES_FACTOR_VUELTA` (2) ×
  `PRECIO_PEAJES_MULTIPLICADOR_<SERVICIO>` (LIVIANO 1, EQUIPO 1, CAMION 2), redondeado a pesos.
  Google cotiza un auto; el multiplicador lleva a la categoría del vehículo.
- **Prioridad**: lo declarado por la PyME (`peajes_estimados`, total del viaje) **gana siempre**,
  después Google, si no 0. `fuente_peajes`: `PYME` | `GOOGLE` | `NINGUNA`. Google se pide igual
  aunque la PyME declare (queda el dato para comparar).
  - Google respondió que la ruta no tiene peajes → 0 con fuente `GOOGLE`.
  - Un peaje con tarifa desconocida (u otra moneda que ARS) → se usa lo conocido e `incompleto: true`.
  - Si la llamada de peajes **falla** (timeout, error, cuota) **no bloquea** (no hay 503): el viaje
    se crea o estima sin peajes de Google, `fuente` `NINGUNA` (o `PYME`) y `error: true`.
  - Con `PEAJES_GOOGLE_HABILITADO=false` o `MAPS_PROVIDER=legacy` no se llama: `NINGUNA`, `error: false`.
- **Cuándo se calculan**: crear, crear serie (**una** llamada por serie, con la primera ocurrencia;
  el resultado se copia a todos sus viajes) y estimar-precio. Editar llama a Google solo si cambian
  las paradas o la fecha; si cambia el tipo de servicio se recalcula el monto con el multiplicador
  nuevo **sin llamar**. Cierre, medido y vivo usan los peajes del snapshot (no se recalculan con la
  ruta real).
- **Cache**: el resultado crudo de Google se guarda en Redis por `PRECIO_PEAJES_CACHE_SEGUNDOS`
  (900), por paradas (5 decimales) + franja de 1 hora (hora argentina) de la salida. Así
  `estimar-precio` y crear el mismo viaje con la misma fecha hacen **una** sola llamada.

Campos nuevos (la PyME y el admin; **el chofer nunca los recibe**):
- Viaje: `peajes_google_ida` (entero, pesos: el crudo de **ida** de Google, sin factores; `null` si
  no se calculó) y `peajes_google_incompleto` (boolean o `null`).
- Parada: `peajes_google_tramo` (peaje de ida del tramo que **llega** a esa parada; `null` en la
  primera, si no se calculó o si la tarifa del tramo es desconocida).
- Desglose (estimado, medido, `desglose_estimado` de crear, `costo-acumulado`, `viaje:finalizado` a
  la PyME): `peajes` sigue siendo el **entero** usado y se suma `peajes_detalle`:

```json
{ "google_ida": 5187, "factor_vuelta": 2, "multiplicador": 1, "google_total": 10374, "pyme": null, "usados": 10374, "fuente": "GOOGLE", "incompleto": false, "error": false }
```

Ejemplo (Belgrano → La Plata, LIVIANO, mañana 14:00, sin factura A): 68,2 km de ida → régimen
DISTANCIA 307.080; peajes 5.187 × 2 × 1 = 10.374; total **$317.000**.

### Datos que declara la PyME (crear y editar viaje, crear serie, estimar-precio)

Todo **opcional** (el front actual no lo manda). Si no viene, se guarda `null` ("no declarado"),
el cálculo usa el default y el snapshot registra el valor usado. En **editar**, `null` borra lo
declarado.

| Campo | Tipo | Default de cálculo | Reglas |
|---|---|---|---|
| `tipo_servicio` | `LIVIANO` \| `EQUIPO` \| `CAMION` | `LIVIANO` | |
| `ayudantes` | entero | 0 (EQUIPO: 2) | LIVIANO y CAMION: 0 a 1. EQUIPO: siempre 2 (otro valor → 400) |
| `factura_a` | boolean | el de la PyME (`factura_a_por_defecto`), si no `false` | |
| `peajes_estimados` | entero ≥ 0, pesos | 0 | **Total de peajes del viaje (ida y vuelta)** en pesos; se suma tal cual (no se multiplica) |
| `tipo_carga` | `GENERAL` \| `REFRIGERADA` \| `PELIGROSA` \| `FRAGIL` | — | no entra en la fórmula |
| `bultos` | entero 1 a 10.000 | — | no entra en la fórmula |
| `peso_kg` | número > 0 hasta 45.000 | — | no entra en la fórmula |
| `volumen_m3` | número > 0 hasta 120 | — | no entra en la fórmula |
| `pallets` | entero 0 a 60 | — | no entra en la fórmula |
| `valor_declarado` | entero 0 a 2.000.000.000 | — | no entra en la fórmula |

Por **parada** (en `paradas[]`, con coordenadas o con `id_lugar`):

| Campo | Tipo | Reglas |
|---|---|---|
| `acceso` | `PLANTA_BAJA` \| `ESCALERA` \| `ASCENSOR` | default de cálculo `PLANTA_BAJA`. Con `id_lugar` y sin `acceso`, se copian `acceso` y `pisos` del lugar (snapshot) |
| `pisos` | entero 0 a 60 | obligatorio si `acceso` es `ESCALERA` o `ASCENSOR` |
| `operacion` | `CARGA` \| `DESCARGA` \| `CARGA_Y_DESCARGA` | opcional |

Errores nuevos (400):
- `Con el servicio EQUIPO los ayudantes son siempre 2`
- `Con el servicio LIVIANO los ayudantes pueden ser como máximo 1` (o `CAMION`)
- `Si alguna parada tiene acceso por escalera, el viaje necesita al menos 1 ayudante o el servicio EQUIPO`
- `pisos es obligatorio si el acceso es ESCALERA o ASCENSOR`

Editar valida el **estado resultante** (lo guardado + lo que llega) y recalcula el precio si
cambian paradas, fecha o cualquiera de estos datos. Si solo cambian estos datos no se llama a
Google (se usan los estimados y los peajes de Google guardados). La regla de reconfirmación no cambia (CONFIRMADO →
ASIGNADO).

Otros campos nuevos:
- `PUT /api/organizaciones/:id` (solo el dueño): `factura_a_por_defecto` (boolean o `null`). Se
  devuelve en `GET` / `PUT` de la PyME.
- Lugares: `acceso_por_defecto` y `pisos_por_defecto` al crear / editar / listar (mismas reglas).
- Series: los mismos datos en la serie y en la plantilla de paradas; se copian a cada viaje.

### POST /api/organizaciones/:id/viajes/estimar-precio

`GESTIONAR_VIAJES` (o el dueño); rate limit MAPS (el mismo de crear). PyME SUSPENDIDA → 403. **No crea nada.**

Body: el de crear (`paradas` con coordenadas o `id_lugar`, y los datos de arriba);
`fecha_programada` opcional (sin fecha se estima saliendo ahora); `id_conductor`, `motivo` y
`descripcion` no hacen falta.

Respuesta 200:

```json
{
  "version_precio": 2,
  "zona": "CABA",
  "total": 136000, "bajo": 109000, "alto": 177000,
  "desglose": { "version": 2, "...": "..." },
  "peajes": { "pyme": 1200, "google": 10374, "google_ida": 5187, "factor_vuelta": 2, "multiplicador": 1, "google_total": 10374, "google_incompleto": false, "incompleto": false, "error": false, "usados": 1200, "fuente": "PYME" },
  "estimado": { "manejo_horas": 0.2, "peon_horas": 1, "total_horas": 1.2, "distancia_km": 4.3, "horas_precio": 0.7, "inicio_estimado": "...", "fin_estimado": "..." },
  "tramos": [{ "orden": 2, "manejo_estimado_min": 12, "manejo_sin_transito_min": 11, "distancia_estimada_km": 4.3, "...": "..." }]
}
```

`peajes.google` es el monto de Google **ya con vuelta y multiplicador** (comparable con `pyme`);
`google_ida` es el crudo de ida. `google_incompleto` queda como alias de `incompleto`. Ver
[Peajes](#peajes-google-y-lo-que-declara-la-pyme).

### Columnas nuevas del viaje y de la parada

En la fila del viaje (listas y detalle de la PyME, admin): `version_precio`, `precio_parametros`,
`precio_estimado_desglose`, `precio_estimado_min`, `precio_estimado_max`, `precio_medido`,
`precio_medido_desglose`, lo declarado (`tipo_servicio`, `ayudantes`, `factura_a`,
`peajes_estimados`, `tipo_carga`, `bultos`, `peso_kg`, `volumen_m3`, `pallets`,
`valor_declarado`), `fuente_peajes`, `gps_puntos` y `gps_mayor_hueco_segundos` (calidad del GPS al
cerrar o cancelar en curso) y `vehiculo_snapshot` (copia del vehículo al confirmar).

En cada parada: `acceso`, `pisos`, `operacion`, `distancia_real_km` (GPS del tramo que termina en
esa parada), `manejo_sin_transito_horas` y su `manejo_sin_transito_min` (tramo sin tránsito, de
Google).

Cancelado en curso: el precio medido parcial se registra solo en el historial de precios
(`precio_real` sigue `null`).

### Feedback del precio pagado

Para recalibrar: la PyME carga cuánto le pagó al chofer. Cargar (`PUT`) pide `GESTIONAR_VIAJES`;
leer y los pendientes, `VER_VIAJES`; el chofer no tiene acceso (403).

**PUT /api/organizaciones/:id/viajes/:idViaje/precio-pagado** — crea (201) o actualiza (200).

```json
{ "monto": 250000, "incluye_iva": true, "monto_peajes": 3000, "metodo_pago": "TRANSFERENCIA", "ayudantes_reales": 1, "comentario": "Pagado al chofer" }
```

| Campo | Reglas |
|---|---|
| `monto` | obligatorio, entero > 0, hasta `FEEDBACK_PRECIO_MONTO_MAX` (100.000.000) |
| `incluye_iva` | obligatorio, boolean |
| `monto_peajes` | opcional, entero ≥ 0 |
| `metodo_pago` | opcional, `EFECTIVO` \| `TRANSFERENCIA` \| `OTRO` |
| `ayudantes_reales` | opcional, entero 0 a 10 |
| `comentario` | opcional, 1 a 500 caracteres |

PUT reemplaza: lo opcional que no llega queda `null`. Solo viajes `FINALIZADO` (también el
finalizado incompleto) → si no, 400 `Solo se puede cargar el precio pagado de un viaje
finalizado`. Editable hasta `FEEDBACK_PRECIO_EDICION_DIAS` (30) días desde el fin del viaje
(`fecha_corte_precio`) → después, 409 `El plazo para cargar el precio pagado vencio: se puede
cargar hasta 30 dias despues del fin del viaje`. Dos PUT simultáneos nunca crean dos filas: uno
crea (201) y el otro actualiza (200).

Respuesta (PUT y GET):

```json
{
  "id_viaje": 3434,
  "precio_pagado": { "monto": 250000, "incluye_iva": true, "monto_peajes": 3000, "metodo_pago": "TRANSFERENCIA", "ayudantes_reales": 1, "comentario": "Pagado al chofer", "id_usuario": 1810, "creado_en": "...", "actualizado_en": "...", "ediciones": 0 },
  "precio_pagado_pendiente": false,
  "editable": true,
  "editable_hasta": "2026-12-13T00:13:13.743Z",
  "creado": true
}
```

**GET /api/organizaciones/:id/viajes/:idViaje/precio-pagado** — lo mismo (sin `creado`);
`precio_pagado: null` si todavía no se cargó.

**GET /api/organizaciones/:id/viajes/precio-pagado/pendientes?page=&limit=** — finalizados dentro
de la ventana y sin feedback, del más reciente al más viejo (`limit` hasta 200):

```json
{ "total": 3, "page": 1, "limit": 50, "viajes": [
  { "id_viaje": 3441, "fecha_programada": "...", "fecha_fin": "...", "editable_hasta": "...", "motivo": "...",
    "origen": "Plaza de Mayo, CABA", "destino": "Recoleta, CABA", "cantidad_paradas": 2,
    "version_precio": 2, "precio_estimado": 84000, "rango": { "bajo": 67000, "alto": 109000 }, "precio_real": 84000 } ] }
```

En la lista y el detalle de viajes de la PyME: `precio_pagado` (el objeto, o `null`) y
`precio_pagado_pendiente` (true si está FINALIZADO, dentro de la ventana y sin feedback).
`viaje:finalizado` a la PyME suma `precio_pagado_pendiente: true`.

### GET /api/admin/precios/dataset (ADMIN)

El dataset para recalibrar: una fila por viaje **v2 FINALIZADO**, con lo declarado, lo usado, lo
medido, los peajes (Google, PyME y pagados), el estimado con su rango, el medido, lo pagado y los
parámetros. Query: `page`, `limit` (hasta 1000, default 200), `desde` / `hasta` (sobre el fin del
viaje) y `formato=csv` (descarga `text/csv`, una página por pedido; `X-Total-Count` con el total).
JSON: `{ total, page, limit, viajes: [fila] }`. Columnas: las de `COLUMNAS_DATASET` en
`src/controllers/admin-precios.controller.js` (`id_viaje`, `servicio`, `km_estimado`, `km_medido`,
`fuente_km`, `peajes_google` (con vuelta y multiplicador), `peajes_google_ida`,
`peajes_google_incompleto`, `peajes_google_error`, `peajes_pyme`, `fuente_peajes`, `peajes_pagados`,
`estimado_total`, `medido_total`, `pagado_monto`, `parametros`, ...).

### El chofer no ve precios (ni datos personales de la PyME)

En los viajes de PyME el chofer deja de recibir todo precio, peaje y tarifa, y todo dato personal
de otros usuarios. La PyME y el admin siguen recibiendo todo.

- `GET /api/choferes/viajes` y `/:id`: **lista blanca** de campos. Ya no trae `precio_estimado`,
  `precio_real`, `tarifa_hora`, `tarifa_km`, `tiempo_capital`, `distancia_provincia`,
  `id_creador`, `id_cliente`, `cancelado_por_admin_id`, `creador` ni `historial_estados[].id_usuario`;
  nunca trae las columnas nuevas de precio (`version_precio`, `precio_*`, `peajes_estimados`,
  `fuente_peajes`, `peajes_google_ida`, `peajes_google_incompleto`) ni el feedback. Las paradas
  también van por **lista blanca**: nunca traen `id_lugar` ni `peajes_google_tramo`. Sí trae lo operativo nuevo: `tipo_servicio`, `ayudantes`,
  `factura_a`, la carga, `vehiculo_snapshot` y `acceso` / `pisos` / `operacion` por parada.
- `GET /api/viajes/:id` de un viaje interno: **la misma forma** que `GET /api/choferes/viajes/:id`.
  Ya no trae `cliente` (la fila completa del usuario que creó el viaje), `empresa`, `calificacion`
  ni el `conductor.usuario` completo (queda `{ id_conductor, id_usuario, nombre, apellido, telefono }`).
- `GET /api/viajes/:id/costo-acumulado` de un viaje interno: **403** `El precio de un viaje de PyME
  no esta disponible para el chofer` (la PyME usa su ruta).
- `POST /api/choferes/viajes/:id/salir` (la última): sin `precio_real` (sigue `remito_url`).
- `viaje:asignado`, `viaje:editado`, `serie:asignada`: al chofer sin `precio_estimado` (ni
  `precio_estimado_min` / `max`); a la PyME, con los tres.
- `viaje:finalizado`: al chofer sin `precio_real` ni `desglose`.
- `costo:actualizar` y el `viaje:finalizado` con precio de un viaje interno van **solo** a la sala
  de viajes de la PyME (`organizacion:{id}:viajes`); a `viaje:{id}` no se manda nada con precio.

### Remito

El remito PDF de **todo viaje de PyME que se cierre desde este cambio (v1 o v2) no lleva bloque de
costo** (ni desglose ni TOTAL): es un comprobante de entrega. Un solo PDF, que el chofer sigue
recibiendo por los mismos canales. La PyME ve el precio y el desglose en la app. Los remitos ya
generados no se regeneran. El remito del marketplace no cambia.

### Cambio de contrato

| Quién | Qué cambia | ¿Rompe? |
|---|---|---|
| Web | `desglose_estimado` (crear), `desglose` de `costo-acumulado` / `costo:actualizar` / `viaje:finalizado`: forma v2 en viajes v2 (sin `precio_por_tiempo`, `tarifa_hora`, `es_hora_pico`, `fraccion_caba`) | **Sí**, si se leen esos campos |
| Web | `precio_estimado` / `precio_real` en v2: pesos enteros, con IVA (si factura A) y peajes | No (mismo nombre) |
| Web | `tiempo_capital` / `distancia_provincia` en v2: `null` | Leve |
| Web | Remito sin bloque de costo | Sí (visual) |
| Web | Campos y endpoints nuevos (Parte B, estimar-precio, precio pagado, `factura_a_por_defecto`, lugares) | No (aditivos) |
| Web | Peajes de Google: `peajes.google` de estimar-precio con valor, `peajes_detalle` en el desglose, `peajes_google_ida` / `_incompleto` en el viaje y `peajes_google_tramo` en la parada; `fuente_peajes` puede ser `GOOGLE` | No (aditivos; `precio_estimado` ahora incluye los peajes de Google) |
| Mobile | Detalle / lista del chofer, `GET /api/viajes/:id`, `salir` de la última, `viaje:asignado` / `editado` / `serie:asignada` / `finalizado`: sin precios ni datos del creador | **Sí**, si la app muestra precio o el creador |
| Mobile | `GET /api/viajes/:id/costo-acumulado` de un viaje interno → 403 | **Sí** |
| Mobile | Campos operativos nuevos (servicio, ayudantes, carga, acceso por parada) | No (aditivos) |

---

## Finanzas, importar y exportar Excel (desde el 19-12-2026)

Tres cosas nuevas para la PyME. Todo bajo `/api/organizaciones/:id`, con el token
de un usuario CLIENTE miembro de la PyME. `/health` suma la capacidad
`finanzas-importacion`.

### Permiso nuevo: FINANZAS

`FINANZAS` se suma a `VER_VIAJES`, `GESTIONAR_VIAJES`, `ANALYTICS` y `CHOFERES`
(PUT `/:id/miembros/:idUsuario/permisos` lo acepta). El dueño lo tiene siempre;
los miembros que ya existen NO lo tienen (denegado por defecto): el dueño se lo da
a quien corresponda. Sin él:

- las rutas de finanzas y productos dan 403 `{ "error": "No tenés permiso para ver las finanzas de esta PyME" }`;
- el Excel exportado sale sin columnas de mercadería ni hoja Productos;
- al importar, las columnas de mercadería se descartan (`montos_omitidos: true`);
- la lista de importados sale sin `mercaderia_venta` / `mercaderia_costo`.

`mis_permisos` (GET `/:id`, `/me`) lo incluye cuando corresponde. El chofer nunca ve nada de esto.

### Finanzas de un viaje

La PyME carga cuánta plata mueve el viaje, de una de dos formas:

- `TOTAL`: dos montos para toda la carga, `mercaderia_venta` (lo que vale a precio
  de venta, obligatorio) y `mercaderia_costo` (lo que le costó, opcional).
- `PRODUCTOS`: renglones con producto, cantidad, costo unitario (opcional) y
  precio de venta unitario. Los montos del viaje son la suma.

El flete con el que se calculan los porcentajes es SOLO el **precio pagado** que
carga la PyME (`PUT .../precio-pagado`, cuando el viaje terminó). Sin precio
pagado: `flete_pendiente: true` y los porcentajes en `null`.

| Método | Ruta | Permiso |
|---|---|---|
| GET | `/:id/viajes/:idViaje/finanzas` | FINANZAS |
| PUT | `/:id/viajes/:idViaje/finanzas` | FINANZAS |
| DELETE | `/:id/viajes/:idViaje/finanzas` | FINANZAS |

Se puede cargar en cualquier estado del viaje (antes de salir o después), también
con la PyME suspendida. PUT **reemplaza** todo (modo, montos y renglones): 201 la
primera vez, 200 después.

```json
PUT /api/organizaciones/12/viajes/345/finanzas
{ "modo": "TOTAL", "mercaderia_venta": 1200000, "mercaderia_costo": 500000 }
```

```json
PUT /api/organizaciones/12/viajes/345/finanzas
{
  "modo": "PRODUCTOS",
  "productos": [
    { "id_producto": 7, "cantidad": 100 },
    { "nombre": "Rollo de tela", "unidad": "rollo", "cantidad": 10, "costo_unitario": 20000, "precio_venta_unitario": 40000 }
  ]
}
```

- Cada renglón lleva `id_producto` (del catálogo) o `nombre`. Con `id_producto`,
  nombre, unidad y precios salen del catálogo; lo que mande el renglón gana. Se
  guarda una COPIA: editar el producto después no cambia viajes ya cargados.
- `cantidad` > 0 (acepta decimales: kg, metros). Montos >= 0 con hasta 2 decimales.
  Máximo 200 renglones.
- 400: `modo debe ser TOTAL o PRODUCTOS`, `mercaderia_venta no puede ser negativo`,
  `El renglon 2 (Remera) no tiene precio de venta`, `El producto 9 no existe o no esta activo`
  (también si es de otra PyME). Viaje de otra PyME: 404 `Viaje no encontrado`.

Respuesta (GET y PUT):

```json
{
  "id_viaje": 345,
  "estado": "FINALIZADO",
  "flete": 60000,
  "flete_incluye_iva": false,
  "flete_pendiente": false,
  "finanzas": {
    "modo": "PRODUCTOS",
    "mercaderia_venta": 1200000,
    "mercaderia_costo": 500000,
    "ganancia": 700000,
    "porcentaje_flete_sobre_venta": 5,
    "porcentaje_flete_sobre_ganancia": 8.57,
    "ganancia_despues_del_flete": 640000,
    "productos": [
      {
        "id_producto": 7, "nombre": "Remera", "unidad": "unidad", "cantidad": 100,
        "costo_unitario": 3000, "precio_venta_unitario": 8000,
        "subtotal_venta": 800000, "subtotal_costo": 300000,
        "flete_asignado": 40000, "flete_por_unidad": 400,
        "ganancia": 500000, "porcentaje_flete_sobre_venta": 5,
        "porcentaje_flete_sobre_ganancia": 8, "ganancia_despues_del_flete": 460000
      }
    ],
    "actualizado_en": "2026-12-19T19:10:00.000Z",
    "ediciones": 1
  }
}
```

- `finanzas: null` si el viaje no tiene nada cargado.
- El flete se REPARTE entre productos según su valor de venta (`flete_asignado`) y
  se informa por unidad (`flete_por_unidad`: "cuánto flete lleva cada remera").
- `porcentaje_flete_sobre_ganancia` es `null` si no hay costo o si la ganancia es <= 0.
- `ganancia` y `mercaderia_costo` son `null` si algún renglón no tiene costo.

### Catálogo de productos (opcional)

| Método | Ruta | Permiso |
|---|---|---|
| GET | `/:id/productos` | FINANZAS |
| POST | `/:id/productos` | FINANZAS |
| PUT | `/:id/productos/:idProducto` | FINANZAS |
| DELETE | `/:id/productos/:idProducto` | FINANZAS |

Body: `{ "nombre", "unidad"?, "costo_unitario"?, "precio_venta_unitario"? }` (PUT
parcial). Nombre único entre los activos de la PyME, sin distinguir mayúsculas ni
tildes (400 `Ya existe un producto con ese nombre`). DELETE es baja lógica (el
nombre se puede volver a usar). Suspendida: 403 al crear y editar; borrar se puede.

### Resumen: qué parte del producto es flete

`GET /:id/finanzas?desde=YYYY-MM-DD&hasta=YYYY-MM-DD&agrupar=dia|semana|mes` (FINANZAS).
Mismas reglas de fechas que analytics (locales, inclusivas; sin nada = el mes
actual). Entran los viajes FINALIZADOS con finanzas (por fecha programada) y los
registros importados con valor de mercadería (por su fecha).

```json
{
  "rango": { "desde": "2026-12-01", "hasta": "2026-12-31", "agrupar": "semana", "todo": false },
  "cantidades": { "con_mercaderia": 14, "con_flete": 12, "sin_flete": 2, "importados": 5 },
  "totales": {
    "flete": 720000, "mercaderia_venta": 15400000, "porcentaje_flete_sobre_venta": 4.68,
    "viajes_con_costo": 9, "flete_con_costo": 540000, "mercaderia_venta_con_costo": 11000000,
    "mercaderia_costo": 6200000, "ganancia": 4800000,
    "porcentaje_flete_sobre_ganancia": 11.25, "ganancia_despues_del_flete": 4260000
  },
  "por_producto": [
    { "id_producto": 7, "nombre": "Remera", "unidad": "unidad", "viajes": 6, "cantidad": 900,
      "mercaderia_venta": 7200000, "mercaderia_costo": 2700000, "flete_asignado": 310000,
      "flete_por_unidad": 344.44, "ganancia": 4500000,
      "porcentaje_flete_sobre_venta": 4.31, "porcentaje_flete_sobre_ganancia": 6.89,
      "ganancia_despues_del_flete": 4190000 }
  ],
  "por_periodo": [
    { "etiqueta": "01/12–07/12", "desde": "2026-12-01", "hasta": "2026-12-07",
      "viajes": 4, "flete": 200000, "mercaderia_venta": 4000000, "porcentaje_flete_sobre_venta": 5 }
  ],
  "viajes": [
    { "tipo": "VIAJE", "id": 345, "fecha": "...", "origen": "...", "destino": "...",
      "flete": 60000, "flete_pendiente": false, "mercaderia_venta": 1200000, "mercaderia_costo": 500000,
      "ganancia": 700000, "porcentaje_flete_sobre_venta": 5, "porcentaje_flete_sobre_ganancia": 8.57,
      "ganancia_despues_del_flete": 640000 }
  ],
  "viajes_truncado": false
}
```

- El % sobre la venta usa todos los viajes con flete; la ganancia y su % solo
  los que tienen costo (por eso van `viajes_con_costo` y `flete_con_costo`).
- `viajes`: hasta 500, del más nuevo al más viejo (`tipo` VIAJE o IMPORTADO; los
  `sin_flete` salen con `flete_pendiente: true`).

### Exportar a Excel

`GET /:id/exportar?desde=YYYY-MM-DD&hasta=YYYY-MM-DD&importados=true|false` (VER_VIAJES).
Devuelve el `.xlsx` (no JSON): `Content-Type` de Excel y
`Content-Disposition: attachment; filename="viajes-fleter-2026-12-19.xlsx"`, más
`X-Viajes` y `X-Importados` con las cantidades (los tres headers están expuestos
por CORS). Sin fechas = todos los viajes. Fechas y horas en hora de Buenos Aires.

Hojas: **Viajes** (una fila por viaje: estado, motivo, chofer, patente, origen,
destino, km y duración estimados y reales, inicio, fin, precio estimado y real,
flete pagado; con FINANZAS además mercadería, ganancia y porcentajes),
**Paradas**, **Productos** (solo con FINANZAS) e **Importados** (si hay y no se
pasa `importados=false`). Más de 5000 viajes en el rango: 400 `Acotá las fechas`.
Límite: 30 exportaciones por hora por usuario (429).

En web: `fetch` con el token, `res.blob()` y descargar con el nombre del header.
En mobile: bajar el archivo (expo-file-system con el header Authorization) y
compartirlo (expo-sharing).

### Importar desde Excel

Para PyMEs que ya tienen su logística en un Excel. Lo importado queda como
**registros históricos**: se ven en su lista, en el Excel exportado, en el
resumen de finanzas y en analytics (`importados`), pero son de solo lectura y NO
son viajes de la app (sin chofer que confirme, sin GPS, sin estado).

Flujo en dos pasos: subir → revisar (y corregir el mapeo) → confirmar.

| Método | Ruta | Permiso |
|---|---|---|
| GET | `/:id/importaciones/plantilla` | GESTIONAR_VIAJES (descarga un .xlsx de ejemplo) |
| POST | `/:id/importaciones` | GESTIONAR_VIAJES (sube el archivo) |
| GET | `/:id/importaciones` | GESTIONAR_VIAJES (historial, las últimas 50) |
| GET | `/:id/importaciones/:idImp` | GESTIONAR_VIAJES (vuelve a la revisión) |
| PUT | `/:id/importaciones/:idImp/mapeo` | GESTIONAR_VIAJES (corrige columnas) |
| POST | `/:id/importaciones/:idImp/confirmar` | GESTIONAR_VIAJES |
| DELETE | `/:id/importaciones/:idImp` | GESTIONAR_VIAJES (descarta o deshace) |
| GET | `/:id/viajes-importados` | VER_VIAJES |

**1. Subir.** `multipart/form-data` con el archivo en el campo `archivo` (y opcional
`hoja` con el nombre de la hoja). Acepta `.xlsx` y `.csv` (con `;` o `,`, UTF-8 o
el formato de Excel en español). Hasta 5 MB, 5000 filas y 60 columnas. `.xls`
viejo: 400 "guardalo como .xlsx". La primera fila con títulos es la de títulos
(puede haber filas de encabezado arriba). Si el Excel tiene varias hojas, se usa la
primera con datos y la respuesta trae `hojas` para elegir otra (volver a subir con `hoja`).
Límite: 20 archivos por hora por usuario. Suspendida: 403.

Las columnas las reconoce una IA (solo ve los títulos y 5 filas de ejemplo; el
archivo completo no sale del servidor). Si la IA no está disponible, se reconocen
por los títulos más comunes (`fuente_mapeo: "REGLAS"`). Siempre se pueden corregir.

Respuesta 201 (la revisión):

```json
{
  "id_importacion": 3, "estado": "PREVIA", "nombre_archivo": "fletes 2026.xlsx",
  "hoja": "Fletes", "hojas": ["Resumen", "Fletes"],
  "fuente_mapeo": "IA", "formato_fecha": "DMY",
  "filas_total": 120, "filas_validas": 117, "filas_importadas": null, "incluye_montos": true,
  "mapeo": { "fecha": 0, "hora": null, "origen": 1, "destino": 2, "paradas_intermedias": null,
             "empresa_logistica": 3, "chofer": 4, "patente": 5, "motivo": null, "descripcion": 8,
             "distancia_km": null, "flete": 6, "mercaderia_venta": 7, "mercaderia_costo": null,
             "estado": null, "notas": null },
  "columnas": [ { "indice": 0, "encabezado": "Fecha", "campos": ["fecha"], "ejemplo": "03/11/2026" } ],
  "campos": [ { "campo": "fecha", "tipo": "fecha", "descripcion": "...", "requiere_finanzas": false } ],
  "filas_vacias": 2, "filas_sin_datos": 1, "montos_omitidos": false, "choferes_asociados": 80,
  "errores_total": 4,
  "errores": [ { "fila": 15, "campo": "flete", "error": "Pago: \"a convenir\" no es un monto" },
               { "fila": 40, "campo": null, "error": "La fila no tiene fecha, origen ni destino: no se importa" } ],
  "muestra": [ { "fila": 2, "fecha": "2026-11-03T03:00:00.000Z", "origen": "...", "destino": "...",
                 "empresa_logistica": "Expreso Sur", "chofer": "Juan Perez", "id_conductor": 41,
                 "patente": "AB123CD", "id_vehiculo": 55, "flete": 45000, "mercaderia_venta": 900000,
                 "extras": { "Remito": "R-0001" } } ]
}
```

- `mapeo` = `{ campo: índice de columna | null }`. `columnas` lista TODAS las
  columnas del archivo con el campo asignado y un ejemplo; `campos`, los campos de
  Fleter (para armar los selectores). Todo campo es opcional (null si no viene).
- Campos: `fecha`, `hora`, `origen`, `destino`, `paradas_intermedias`,
  `empresa_logistica`, `chofer`, `patente`, `motivo`, `descripcion`, `distancia_km`,
  `flete` (lo que se pagó), `mercaderia_venta` y `mercaderia_costo`
  (`requiere_finanzas: true`), `estado` (el del sistema anterior), `notas`.
- Fechas `dd/mm/aaaa` (o `formato_fecha` MDY / YMD), con hora opcional; sin hora
  = 00:00 de Buenos Aires. Montos `1.234,50`, `$ 45.000`, `1234.5`.
- Un valor que no se entiende queda en null y suma un error con su fila; la fila
  se importa igual. Una fila sin fecha, origen ni destino no se importa.
- Las columnas que no corresponden a ningún campo se guardan en `extras` (nada se pierde).
- Chofer y patente se buscan entre los choferes vinculados: si coinciden van
  `id_conductor` / `id_vehiculo` (el texto queda igual).
- `muestra`: las primeras 20 filas como van a quedar.

**2. Corregir** (opcional): `PUT /:id/importaciones/:idImp/mapeo` con
`{ "mapeo": { "origen": 1, "destino": 2, ... }, "formato_fecha": "DMY" }` → la
misma revisión recalculada (`fuente_mapeo: "MANUAL"`). Una columna no puede ir a
dos campos (salvo `fecha` y `hora`): 400.

**3. Confirmar:** `POST /:id/importaciones/:idImp/confirmar` →
`{ "id_importacion": 3, "estado": "CONFIRMADA", "filas_importadas": 117, "filas_no_importadas": 1, "errores_total": 4, "montos_omitidos": false }`.
409 si ya se confirmó o descartó; 400 si no hay columna de fecha, origen ni destino.

**Descartar / deshacer:** `DELETE /:id/importaciones/:idImp` → una PREVIA queda
DESCARTADA; una CONFIRMADA queda DESHECHA y se borran sus registros
(`registros_borrados`). Las revisiones sin confirmar se descartan solas a las 24 h.

**Registros importados:** `GET /:id/viajes-importados?desde=&hasta=&id_importacion=&page=&limit=`
(limit hasta 200) → `{ total, page, limit, registros: [...] }`. Cada registro:
los campos de arriba + `id_viaje_importado`, `id_importacion`, `importado: true`,
`estado_original`, `conductor { id_conductor, nombre, apellido }`,
`vehiculo { id_vehiculo, patente }` y `extras`. `mercaderia_*` solo con FINANZAS.

**Analytics:** `GET /:id/analytics` suma `importados: { total, flete_total, distancia_km_total }`
del rango (aparte: no se mezclan con los viajes de la app).

## Convenciones generales

- Todos los errores devuelven `{ "error": "mensaje legible" }`
- Fechas en formato ISO 8601 UTC
- El campo `contrasena` nunca se almacena en la DB — solo va a Firebase
- En el viaje: `id_conductor`/`id_vehiculo` son `null` hasta que se asigna (por aceptación o por el gerente). `id_empresa` y `fecha_reserva` se setean cuando un gerente **reserva** el viaje (`RESERVADO_POR_EMPRESA`), antes de que haya conductor. `iniciado_por` (`"CONDUCTOR"`/`"GERENTE"`) se setea al iniciar.
- El campo `vehiculo` en `viaje:conductor_asignado` siempre es un objeto no nulo — si el conductor no tiene vehículo elegible el servidor emite `error` antes de asignar el viaje (detalle en [el evento](#evento-viajeconductor_asignado)). En cambio el `vehiculo` de `GET /api/viajes/:id` **sí** puede ser `null`: ahí el viaje puede todavía no tener conductor.
- **Unidades de tiempo:** todo campo `duracion_*` sin sufijo va en **minutos enteros** (`duracion_real`, `duracion_estimada`); todo campo `tiempo_*` y todo `*_horas` van en **horas float** (`tiempo_horas`, `tiempo_capital`, `duracion_estimada_horas`). Ver [Unidades de duración](#unidades-de-duracion).
- **`vencido`**: booleano calculado **en el read** (nunca se persiste) que marca los viajes que pasaron su `fecha_programada` sin avanzar. Lo devuelven todos los endpoints que serializan un viaje. El evento `viaje:vencido` es el aviso en vivo y es best-effort; **el flag es la fuente de verdad**. Ver [Viajes vencidos](#viajes-vencidos).
- Estados del viaje: `BUSCANDO_CONDUCTOR`, `RESERVADO_POR_EMPRESA`, `CONDUCTOR_ASIGNADO`, `EN_CAMINO_A_ORIGEN`, `CARGANDO`, `EN_RUTA`, `DESCARGANDO`, `FINALIZADO`, `CANCELADO` (ver [Máquina de estados](#maquina-de-estados))
- **`qr_token` en las paradas: campo muerto, ignorarlo.** Las respuestas que serializan la fila
  cruda de la parada todavía lo incluyen, pero desde que la confirmación pasó a ser por
  proximidad no lo usa nadie (no se firma, no se valida, no se muestra). Sigue en la tabla
  porque la base de Neon está compartida con producción y dropear una columna ahí es
  destructivo; se elimina cuando se separen las bases por environment. Ver
  [POST /api/viajes/:id/confirmar-parada](#post-apiviajesidconfirmar-parada).

<a id="formato-de-ruta"></a>
### Formato de ruta

La ruta de un viaje (la polilínea que el front dibuja en el mapa) es siempre un **array de
puntos `[lng, lat]`** — primero longitud, después latitud — trazado por Google Maps Directions
desde la primera parada hasta la última, con las paradas intermedias como waypoints en orden:

```json
[[-58.38162, -34.60361], [-58.38201, -34.60280], "..."]
```

Este mismo formato se usa en los cuatro lugares donde la ruta viaja al front:
- `ruta_planeada` en la respuesta de `POST /api/viajes`
- `ruta_planeada` en la respuesta de `GET /api/viajes/:id`
- `ruta_planeada` en el payload del evento `viaje:conductor_asignado`
- `nueva_ruta` en el payload del evento `ruta:recalculada`

La ruta se calcula y cachea al **crear** el viaje. `ruta_planeada` puede ser `null` si Google
Maps falló en la creación (se reintenta en el primer ping GPS, ya con el viaje iniciado) o si el
viaje ya terminó y se limpió el cache. El evento `ruta:recalculada` reemplaza esta ruta cuando el conductor se desvía.