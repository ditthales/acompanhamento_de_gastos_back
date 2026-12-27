#!/usr/bin/env bash
# BE-142: publica uma versão da API. É o único comando que a chave do GitHub pode chamar
# (set-deploy-key.sh). Fica em /srv/gastos/compose e roda como `deploy`.
#
#   ssh deploy@servidor "deploy <sha>" <<<"$TOKEN_DO_GHCR"
#
# Se algo falhar depois de começar, volta sozinho para a versão anterior. A volta não desfaz
# migração: por isso toda migração precisa funcionar com a API anterior.
set -euo pipefail
umask 027

IMAGE=ghcr.io/ditthales/acompanhamento_de_gastos_back
REGISTRY_USER=ditthales
KEEP_IMAGES=5
WAIT_SECONDS=60
# Vêm de dentro da imagem (/app/deploy), então cada versão traz a própria configuração.
FILES=(compose.yml init.sql caddy/Caddyfile init-secrets.sh deploy.sh backup.sh restore.sh logs.sh check-server.sh
  invite.sh send-test-email.sh restore-user.sh cleanup.sh demo.sh setup-demo.sh setup-push.sh publish-front.sh)

TMP=
trap '[[ -z $TMP ]] || rm -rf "$TMP"' EXIT

log() { printf '== %s\n' "$*"; }
die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

current_tag() { sed -n 's/^API_TAG=//p' .env 2>/dev/null; }
set_tag() {
  sed -i '/^API_TAG=/d' .env
  echo "API_TAG=$1" >>.env
}

# copy_files <origem> <destino>
copy_files() {
  local file mode
  for file in "${FILES[@]}"; do
    [[ -f $1/$file ]] || continue
    mode=644
    [[ $file != *.sh ]] || mode=755
    install -D -m "$mode" "$1/$file" "$2/$file" || return 1
  done
  if [[ $2 == . ]]; then relabel; fi
}

# Com SELinux, o `install` põe no arquivo a etiqueta padrão da pasta, e o proxy, que já está rodando,
# perde o acesso a ele. O `:z` do Compose só etiqueta quando o contêiner é criado.
relabel() {
  if ! command -v selinuxenabled >/dev/null || ! selinuxenabled; then return 0; fi
  chcon -R -t container_file_t -l s0 caddy caddy-data caddy-config
}

pull() {
  if docker image inspect "$IMAGE:$1" >/dev/null 2>&1; then return; fi
  local token
  IFS= read -r token || true
  [[ -n $token ]] || die 'a imagem não está no servidor e nenhum token chegou pela entrada padrão'
  # O token vale só durante o job do GitHub e não fica gravado.
  mkdir "$TMP/docker"
  docker --config "$TMP/docker" login ghcr.io -u "$REGISTRY_USER" --password-stdin <<<"$token" >/dev/null 2>&1 ||
    die 'o GHCR recusou o token'
  docker --config "$TMP/docker" pull -q "$IMAGE:$1"
}

extract_files() {
  local container
  container=$(docker create "$IMAGE:$1")
  docker cp -q "$container:/app/deploy/." "$TMP/new" || true
  docker rm "$container" >/dev/null
  [[ -f $TMP/new/compose.yml ]] || die 'a imagem não traz os arquivos de deploy'
  # A lista é a da versão nova: com a daqui, um arquivo recém-criado só chegaria no deploy seguinte.
  # shellcheck source=/dev/null
  source <(sed -n '/^FILES=(/,/)$/p' "$TMP/new/deploy.sh")
}

# `--no-deps`: as migrações já rodaram, e na volta não devem rodar de novo.
start() {
  docker compose up -d --quiet-pull --no-deps --wait --wait-timeout "$WAIT_SECONDS" db api proxy &&
    reload_proxy
}

# O Caddyfile pode mudar sem o contêiner ser recriado. Recém-criado, o Caddy leva um instante para
# aceitar comandos.
reload_proxy() {
  local try
  for try in 1 2 3 4 5; do
    if docker compose exec -T proxy caddy reload --config /etc/caddy/Caddyfile >"$TMP/caddy" 2>&1; then
      return
    fi
    sleep "$try"
  done
  cat "$TMP/caddy"
  return 1
}

healthy() {
  local body
  body=$(docker compose exec -T proxy wget -q -O - -T 5 http://api:3000/health) || return 1
  echo "$body"
  [[ $body == *'"status":"ok"'* && $body == *"+${1:0:12}\""* ]]
}

publish() {
  copy_files "$TMP/new" . && ./init-secrets.sh && set_tag "$1" || return 1
  log 'Migrações'
  docker compose up -d --quiet-pull --wait --wait-timeout "$WAIT_SECONDS" db || return 1
  docker compose run --rm -T migrate || return 1
  log 'Trocando a API'
  start && healthy "$1"
}

rollback() {
  log "Voltando para $1"
  copy_files "$TMP/old" . && set_tag "$1" && start
}

prune() {
  local tag kept=0
  while read -r tag; do
    kept=$((kept + 1))
    if ((kept <= KEEP_IMAGES)) || [[ $tag == "$1" ]]; then continue; fi
    docker image rm "$IMAGE:$tag" >/dev/null 2>&1 || true
  done < <(docker image ls "$IMAGE" --format '{{.Tag}}')
}

main() {
  local request=${SSH_ORIGINAL_COMMAND:-"deploy ${1:-}"} sha previous
  [[ $request =~ ^deploy\ ([0-9a-f]{40})$ ]] || die 'uso: deploy <sha de 40 caracteres>'
  sha=${BASH_REMATCH[1]}
  cd "$(dirname "$(readlink -f "$0")")"

  exec 9>.deploy.lock
  flock -n 9 || die 'já há um deploy em andamento'
  TMP=$(mktemp -d)

  log "Versão $sha"
  pull "$sha"
  exec </dev/null
  extract_files "$sha"
  previous=$(current_tag)
  mkdir "$TMP/old"
  copy_files . "$TMP/old"

  # O backup.sh só não existe na primeira versão que o traz (BE-143).
  if [[ -n $previous && -x ./backup.sh ]]; then
    log 'Backup'
    ./backup.sh local || die 'o backup falhou; nada mudou'
  fi

  if ! publish "$sha"; then
    docker compose ps -a || true
    docker compose logs --tail 30 api || true
    [[ -n $previous ]] || die 'a primeira versão não subiu'
    rollback "$previous" || die "a versão $sha falhou E a volta para $previous também: a API pode estar fora"
    die "a versão $sha falhou; $previous continua no ar"
  fi
  prune "$sha"
  log "No ar: $sha"
}

main "$@"
exit
