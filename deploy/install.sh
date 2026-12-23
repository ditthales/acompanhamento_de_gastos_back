#!/usr/bin/env bash
# BE-141: sobe a produção a partir de uma cópia do repositório, montando a imagem no próprio servidor.
# É a primeira subida; os deploys seguintes são automáticos (BE-142). Pode rodar de novo.
#
#   sudo bash deploy/install.sh <sha do commit>
set -euo pipefail

SHA=${1:-}
SRC=$(cd "$(dirname "$0")/.." && pwd)
DEPLOY_USER=deploy
SRV_DIR=/srv/gastos
COMPOSE_DIR=$SRV_DIR/compose
IMAGE=ghcr.io/ditthales/acompanhamento_de_gastos_back

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}
as_deploy() { (cd "$COMPOSE_DIR" && sudo -u "$DEPLOY_USER" "$@"); }
put() { install -m "$1" -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$SRC/$2" "$COMPOSE_DIR/$3"; }

[[ $EUID -eq 0 ]] || die 'rode com sudo'
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || die 'informe o SHA completo do commit'
[[ -d $COMPOSE_DIR ]] || die "falta $COMPOSE_DIR: rode antes o setup-server.sh"

echo '== Imagem da API'
if ! docker image inspect "$IMAGE:$SHA" >/dev/null 2>&1; then
  docker build -q -t "$IMAGE:$SHA" "$SRC"
fi

echo '== Arquivos e segredos'
for dir in caddy caddy-data caddy-config; do
  install -d -m 750 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$COMPOSE_DIR/$dir"
done
put 644 deploy/compose.yml compose.yml
put 644 deploy/caddy/Caddyfile caddy/Caddyfile
put 644 docker/init.sql init.sql
put 755 deploy/init-secrets.sh init-secrets.sh
as_deploy ./init-secrets.sh
as_deploy sed -i '/^API_TAG=/d' .env
as_deploy sh -c "echo API_TAG=$SHA >>.env"

# Página provisória, até o front publicar a primeira versão (FE-110).
if [[ ! -e $SRV_DIR/app/current ]]; then
  sudo -u "$DEPLOY_USER" mkdir -p "$SRV_DIR/app/inicial"
  sudo -u "$DEPLOY_USER" tee "$SRV_DIR/app/inicial/index.html" >/dev/null <<'HTML'
<!doctype html>
<html lang="pt-BR">
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width" />
  <title>Tudo Acertado</title>
  <p>Tudo Acertado: em breve.</p>
</html>
HTML
  # Relativo, para valer também dentro do contêiner do proxy.
  sudo -u "$DEPLOY_USER" ln -s inicial "$SRV_DIR/app/current"
fi

echo '== Subindo'
if ! as_deploy docker compose up -d --wait --wait-timeout 180 --quiet-pull; then
  as_deploy docker compose ps -a
  as_deploy docker compose logs --tail 30
  die 'a pilha não subiu'
fi
# O arquivo do proxy pode ter mudado sem o contêiner ser recriado.
as_deploy docker compose exec -T proxy caddy reload --config /etc/caddy/Caddyfile 2>/dev/null

as_deploy docker compose ps
echo 'Pronto.'
