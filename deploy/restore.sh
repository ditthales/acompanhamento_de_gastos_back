#!/usr/bin/env bash
# BE-143: restaura uma cópia, que chega já aberta pela entrada padrão. Assim a chave privada nunca
# passa pelo servidor. Do seu computador:
#
#   age -d -i chave.txt gastos-....dump.age |
#     ssh admin@IP 'sudo -u deploy /srv/gastos/compose/restore.sh'
#
# Só aceita um banco sem usuários. A cópia entra num banco à parte, que só toma o lugar do atual se a
# restauração terminar inteira.
set -euo pipefail
umask 077

NEW_DB=gastos_restauracao
TMP=

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}
# sql <banco> <comando>
sql() { docker compose exec -T db psql -v ON_ERROR_STOP=1 -U postgres -d "$1" -Atqc "$2" </dev/null; }

# shellcheck disable=SC2317,SC2329 # chamada pelo trap
cleanup() {
  [[ -z $TMP ]] || rm -rf "$TMP"
  sql postgres "DROP DATABASE IF EXISTS $NEW_DB" >/dev/null 2>&1 || true
}

main() {
  local users started=$SECONDS
  cd "$(dirname "$(readlink -f "$0")")"
  exec 9>.deploy.lock
  flock -n 9 || die 'há um deploy em andamento'

  docker compose up -d --wait --no-deps db </dev/null
  if [[ $(sql gastos "SELECT to_regclass('public.users') IS NOT NULL") == t ]]; then
    users=$(sql gastos 'SELECT count(*) FROM users')
    [[ $users == 0 ]] || die "o banco já tem $users usuário(s); nada mudou"
  fi

  TMP=$(mktemp -d ../backup/.tmp.XXXXXX)
  trap cleanup EXIT
  cat >"$TMP/dump"
  [[ -s $TMP/dump ]] || die 'nada chegou pela entrada padrão: a chave abriu o arquivo?'
  docker compose exec -T db pg_restore --list <"$TMP/dump" >/dev/null 2>&1 ||
    die 'o arquivo não é uma cópia do banco ou está corrompido; nada mudou'

  echo '== Restaurando'
  sql postgres "DROP DATABASE IF EXISTS $NEW_DB"
  sql postgres "CREATE DATABASE $NEW_DB OWNER app_owner"
  docker compose exec -T db pg_restore -U postgres -d "$NEW_DB" --exit-on-error <"$TMP/dump" ||
    die 'a cópia está corrompida ou incompleta; nada mudou'
  users=$(sql "$NEW_DB" 'SELECT count(*) FROM users')

  echo '== Trocando o banco'
  docker compose stop api </dev/null
  sql postgres 'DROP DATABASE gastos WITH (FORCE)'
  sql postgres "ALTER DATABASE $NEW_DB RENAME TO gastos"
  # A cópia pode ser de uma versão anterior à API instalada.
  docker compose run --rm -T migrate </dev/null
  docker compose up -d --wait --no-deps api </dev/null

  echo "Restaurado em $((SECONDS - started)) s: $users usuário(s), $(sql gastos 'SELECT count(*) FROM transactions') lançamento(s)."
}

main "$@"
exit
