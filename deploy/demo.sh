#!/usr/bin/env bash
# BE-192: conta de demonstração, com dados fictícios. Fica em /srv/gastos/compose e roda como `deploy`.
#
#   demo.sh create     cria a conta e mostra o e-mail e a senha, uma única vez
#   demo.sh reset      apaga e refaz os dados (sozinho, todo dia às 5h: setup-demo.sh)
#   demo.sh password   troca a senha, mostra uma vez e encerra as sessões
#   demo.sh remove     apaga a conta e os dados
#
# A senha sai só na tela: o contêiner é apagado no fim (`--rm`), com o log dele.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

exec docker compose run --rm --no-deps -T cleanup node dist/jobs/demo-cli.js "$@" </dev/null
