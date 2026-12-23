#!/usr/bin/env bash
# BE-145: cria um convite de cadastro e mostra o link, uma única vez. Fica em /srv/gastos/compose.
#
#   sudo -u deploy /srv/gastos/compose/invite.sh pessoa@exemplo.com
#
# Sem e-mail, o convite serve para qualquer pessoa que tiver o link.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

args=()
[[ -z ${1:-} ]] || args=("--email=$1")
exec docker compose exec -T api node dist/modules/auth/invite-cli.js "${args[@]}" </dev/null
