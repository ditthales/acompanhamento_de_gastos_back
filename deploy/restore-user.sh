#!/usr/bin/env bash
# BE-150: desfaz a exclusão de uma conta, até 30 dias depois. Fica em /srv/gastos/compose.
#
#   sudo -u deploy /srv/gastos/compose/restore-user.sh pessoa@exemplo.com
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
exec docker compose exec -T api node dist/modules/auth/restore-user-cli.js "--email=${1:-}" </dev/null
