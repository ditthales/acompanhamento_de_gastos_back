#!/usr/bin/env bash
# BE-146: manda um e-mail de teste, pelo mesmo caminho dos outros. Fica em /srv/gastos/compose.
#
#   sudo -u deploy /srv/gastos/compose/send-test-email.sh voce@exemplo.com
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
exec docker compose exec -T api node dist/modules/email/test-cli.js "${1:-}" </dev/null
