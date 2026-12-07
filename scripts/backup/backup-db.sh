#!/usr/bin/env bash
# Copia de seguridad de una base de Fleter (la usa .github/workflows/backup-prod.yml).
#
# 1. pg_dump en formato custom (-Fc) de DB_URL.
# 2. VERIFICA la copia restaurandola en VERIFY_URL (una base VACIA y descartable:
#    en el CI, un Postgres efimero) y contando filas de las tablas principales.
#    Una copia que no se puede restaurar no sirve: si falla, el script falla.
# 3. Si hay BACKUP_PASSPHRASE, la cifra (AES-256, openssl, PBKDF2) y borra la
#    copia en claro. Sin la frase NO se puede restaurar: guardala aparte.
#
# Variables: DB_URL (origen, string DIRECTO sin -pooler), VERIFY_URL (destino de
# la prueba), BACKUP_PASSPHRASE (opcional), OUT_DIR (default .), PREFIJO
# (default fleter-prod), BACKUP_MOSTRAR_CONTEOS=1 (filas por tabla en el log;
# NO en el CI: el repo es publico). Nunca imprime los strings de conexion.
# Deja en stdout la ruta del archivo final; en GitHub Actions, tambien en
# $GITHUB_OUTPUT como `archivo`.
set -euo pipefail

: "${DB_URL:?Falta DB_URL}"
: "${VERIFY_URL:?Falta VERIFY_URL}"
OUT_DIR="${OUT_DIR:-.}"
PREFIJO="${PREFIJO:-fleter-prod}"
TABLAS_MINIMAS=(usuarios organizaciones viajes paradas)

log() { echo "[backup] $*" >&2; }

fecha="$(date -u +%Y-%m-%dT%H%MZ)"
archivo="$OUT_DIR/$PREFIJO-$fecha.dump"
mkdir -p "$OUT_DIR"

log "$(pg_dump --version | head -1)"
pg_dump "$DB_URL" --format=custom --no-owner --no-acl --file="$archivo"
log "copia: $(du -h "$archivo" | cut -f1)"

# La base de prueba tiene que estar vacia: si no, el restore mezcla datos.
ocupadas="$(psql "$VERIFY_URL" -tAc "select count(*) from pg_tables where schemaname = 'public'")"
if [ "$ocupadas" != "0" ]; then
  log "ERROR: la base de verificacion no esta vacia ($ocupadas tablas)"; exit 1
fi

log "verificando: restaurando en la base de prueba"
# Sin --exit-on-error: una copia de Neon puede traer "CREATE SCHEMA public" (si
# el esquema no es del rol por defecto) y en un Postgres nuevo eso choca con el
# public que ya existe. Ese es el UNICO error tolerado; cualquier otro falla.
errores="$(mktemp)"
pg_restore --dbname="$VERIFY_URL" --no-owner --no-acl "$archivo" 2> "$errores" || true
graves="$(grep -iE 'error' "$errores" | grep -vE 'schema "public" already exists|errors ignored on restore' || true)"
if [ -n "$graves" ]; then
  log "ERROR: el restore de prueba fallo:"; echo "$graves" | head -20 >&2; exit 1
fi
rm -f "$errores"

for t in "${TABLAS_MINIMAS[@]}"; do
  if [ "$(psql "$VERIFY_URL" -tAc "select to_regclass('public.$t') is not null")" != "t" ]; then
    log "ERROR: la copia restaurada no tiene la tabla $t"; exit 1
  fi
  # Los conteos solo con BACKUP_MOSTRAR_CONTEOS=1: el repo es publico y los logs
  # de Actions tambien (no se publican metricas del negocio).
  [ "${BACKUP_MOSTRAR_CONTEOS:-0}" = "1" ] && log "  $t: $(psql "$VERIFY_URL" -tAc "select count(*) from public.$t") filas"
done
if [ "$(psql "$VERIFY_URL" -tAc 'select count(*) from public.usuarios')" -lt 1 ]; then
  log "ERROR: la copia restaurada no tiene usuarios"; exit 1
fi
log "verificacion OK: $(psql "$VERIFY_URL" -tAc "select count(*) from pg_tables where schemaname = 'public'") tablas restauradas"

if [ -n "${BACKUP_PASSPHRASE:-}" ]; then
  openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -in "$archivo" -out "$archivo.enc" -pass env:BACKUP_PASSPHRASE
  rm -f "$archivo"
  archivo="$archivo.enc"
  log "cifrada: $(basename "$archivo")"
else
  log "AVISO: sin BACKUP_PASSPHRASE la copia queda sin cifrar"
fi

[ -n "${GITHUB_OUTPUT:-}" ] && echo "archivo=$archivo" >> "$GITHUB_OUTPUT"
echo "$archivo"
