#!/usr/bin/env bash
# BE-144: mostra tudo o que a API registrou sobre uma requisição, nos últimos 14 dias. Serve tanto o
# X-Request-Id de uma resposta como o que o app mandou junto com um erro dele.
#
#   sudo /srv/gastos/compose/logs.sh <request_id>
set -euo pipefail

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

[[ ${1:-} =~ ^[A-Za-z0-9_-]{1,64}$ ]] || die 'uso: logs.sh <request_id>'
[[ $EUID -eq 0 ]] || die 'rode com sudo'

lines=$(journalctl -t gastos-api --since '14 days ago' -o cat --no-pager | grep -F "\"$1\"") ||
  die "nada nos logs com $1"
# Abre a pilha em várias linhas. O recuo garante que nenhuma se passa por outra entrada do log.
printf '%s\n' "${lines//\\n/$'\n    | '}"
