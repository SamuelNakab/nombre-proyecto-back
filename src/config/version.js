// Commit del deploy, para /health y el release de Sentry.
// Railway inyecta RAILWAY_GIT_COMMIT_SHA solo cuando despliega desde GitHub; el
// CI despliega con `railway up` (sube la carpeta, sin git) y esa variable no
// existe. Por eso el CI escribe el commit en el archivo .version antes de subir
// (no se commitea) y aca se lee una vez al arrancar. Local: null.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ARCHIVO = fileURLToPath(new URL('../../.version', import.meta.url));

export function leerVersion(env = process.env, leer = () => readFileSync(ARCHIVO, 'utf8')) {
  const desdeEnv = env.RAILWAY_GIT_COMMIT_SHA?.trim();
  if (desdeEnv) return desdeEnv;
  try {
    const desdeArchivo = leer().trim();
    return /^[0-9a-f]{7,40}$/i.test(desdeArchivo) ? desdeArchivo : null;
  } catch {
    return null;
  }
}

export const VERSION = leerVersion();
export const VERSION_CORTA = VERSION ? VERSION.slice(0, 7) : null;
