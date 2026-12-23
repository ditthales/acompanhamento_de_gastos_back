#!/usr/bin/env bash
# BE-151: apaga o que passou do prazo. Fica em /srv/gastos/compose e roda como `deploy`, todo dia às
# 4h30 (setup-cleanup.sh), e só se o backup do dia terminou bem.
#
#   sudo -u deploy /srv/gastos/compose/cleanup.sh --dry-run   mostra o que apagaria
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
export TZ=America/Sao_Paulo

if [[ ${1:-} != --dry-run && $(date -r ../backup/last-ok +%F 2>/dev/null) != $(date +%F) ]]; then
  echo 'AVISO: nada foi apagado, porque o backup de hoje não terminou bem'
  exit
fi
exec docker compose run --rm --no-deps -T cleanup node dist/jobs/cleanup-cli.js "$@" </dev/null
