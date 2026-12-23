#!/usr/bin/env bash
# BE-143: baixa a cópia mais recente, restaura num PostgreSQL temporário e mostra as contagens. Roda
# todo mês no GitHub (.github/workflows/restore-test.yml).
#
# BACKUP_TEST_CONFIG, do ambiente, é o segredo-do-github.txt criado pelo backup-setup.mjs: destino,
# credencial que só lê e a chave do age que só serve para este teste.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

MAX_AGE_HOURS=${MAX_AGE_HOURS:-48}
IMAGE=$(sed -n 's/^ *image: \(.*\/postgres:.*\)$/\1/p' deploy/compose.yml)
name=gastos-restore-test-$$
tmp=$(mktemp -d)
trap 'docker rm -fv "$name" >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT

while IFS='=' read -r variable value; do
  [[ $variable != BACKUP_* ]] || declare "$variable=$value"
done <<<"${BACKUP_TEST_CONFIG:?}"

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}
remote() {
  RCLONE_CONFIG=/dev/null RCLONE_S3_PROVIDER=Other \
    RCLONE_S3_ENDPOINT=$BACKUP_ENDPOINT RCLONE_S3_REGION=$BACKUP_REGION \
    RCLONE_S3_ACCESS_KEY_ID=$BACKUP_READ_KEY_ID RCLONE_S3_SECRET_ACCESS_KEY=$BACKUP_READ_KEY \
    rclone "$@"
}
sql() { docker exec "$name" psql -U postgres -d gastos -Atqc "$1"; }

latest=$(remote lsf --files-only ":s3:$BACKUP_BUCKET/daily/" | sort | tail -1)
[[ $latest =~ ^gastos-([0-9]{4}-[0-9]{2}-[0-9]{2})T([0-9]{2})([0-9]{2}) ]] || die 'nenhuma cópia em daily/'
age_hours=$((($(date +%s) - $(TZ=America/Sao_Paulo date -d "${BASH_REMATCH[1]} ${BASH_REMATCH[2]}:${BASH_REMATCH[3]}" +%s)) / 3600))
echo "Cópia mais recente: $latest (há $age_hours h)"
((age_hours <= MAX_AGE_HOURS)) || die 'a cópia mais recente está velha: o backup parou?'

remote copyto ":s3:$BACKUP_BUCKET/daily/$latest" "$tmp/backup.age"
age -d -i <(printf '%s\n' "$BACKUP_TEST_IDENTITY") -o "$tmp/backup.dump" "$tmp/backup.age" ||
  die 'a chave de teste não abre a cópia'

docker run -d --name "$name" -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" \
  -v "$PWD/docker/init.sql:/docker-entrypoint-initdb.d/init.sql:ro" "$IMAGE" >/dev/null
for _ in $(seq 60); do
  # Pela rede: durante a criação do banco, o servidor provisório só atende pelo socket.
  if docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres -d gastos; then break; fi
  sleep 1
done
docker exec -i "$name" pg_restore -U postgres -d gastos --clean --if-exists --exit-on-error <"$tmp/backup.dump" ||
  die 'a cópia não restaura'

for table in users workspaces cycles transactions pgmigrations; do
  count=$(sql "SELECT count(*) FROM $table")
  echo "$table: $count"
  [[ $table != users && $table != pgmigrations ]] || ((count > 0)) || die "$table voltou vazia"
done
echo 'A cópia restaura.'
