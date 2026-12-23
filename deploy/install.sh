#!/usr/bin/env bash
# BE-141: primeira subida da produção, a partir de uma cópia do repositório e com a imagem montada no
# próprio servidor. Depois dela, os deploys são automáticos (BE-142). Pode rodar de novo.
#
#   sudo bash deploy/install.sh <sha do commit>
set -euo pipefail

SHA=${1:-}
SRC=$(cd "$(dirname "$0")/.." && pwd)
SRV_DIR=/srv/gastos
COMPOSE_DIR=$SRV_DIR/compose
IMAGE=ghcr.io/ditthales/acompanhamento_de_gastos_back

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}
as_deploy() { (cd "$SRV_DIR" && sudo -u deploy "$@"); }

[[ $EUID -eq 0 ]] || die 'rode com sudo'
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || die 'informe o SHA completo do commit'
[[ -d $COMPOSE_DIR ]] || die "falta $COMPOSE_DIR: rode antes o setup-server.sh"

echo '== Imagem da API'
if ! docker image inspect "$IMAGE:$SHA" >/dev/null 2>&1; then
  docker build -q --build-arg "GIT_SHA=$SHA" -t "$IMAGE:$SHA" "$SRC"
fi

for dir in caddy caddy-data caddy-config; do
  [[ -d $COMPOSE_DIR/$dir ]] || install -d -m 750 -o deploy -g deploy "$COMPOSE_DIR/$dir"
done
install -m 755 -o deploy -g deploy "$SRC/deploy/deploy.sh" "$COMPOSE_DIR/deploy.sh"

# Página provisória, até o front publicar a primeira versão (FE-110).
if [[ ! -e $SRV_DIR/app/current ]]; then
  as_deploy mkdir -p "$SRV_DIR/app/inicial"
  as_deploy tee "$SRV_DIR/app/inicial/index.html" >/dev/null <<'HTML'
<!doctype html>
<html lang="pt-BR">
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width" />
  <title>Tudo Acertado</title>
  <p>Tudo Acertado: em breve.</p>
</html>
HTML
  # Relativo, para valer também dentro do contêiner do proxy.
  as_deploy ln -s inicial "$SRV_DIR/app/current"
fi

as_deploy "$COMPOSE_DIR/deploy.sh" "$SHA" </dev/null
echo 'Pronto.'
