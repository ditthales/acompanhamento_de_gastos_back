#!/usr/bin/env bash
# BE-154: publica uma versão do app. É o único comando que a chave do GitHub do front pode chamar
# (set-deploy-key.sh app). Fica em /srv/gastos/compose e roda como `deploy`.
#
#   tar cz -C dist . | ssh deploy@servidor "publish <sha>"
#
# Em /srv/gastos/app:
#   releases/<sha>  cada versão, inteira
#   assets          os arquivos com hash de todas as versões guardadas, servidos pelo proxy
#   current         link para a versão no ar
set -euo pipefail
umask 022

APP_DIR=${APP_DIR:-/srv/gastos/app}
APP_HOST=app.tudoacertado.com.br
# A que está no ar e as 3 anteriores.
KEEP_RELEASES=4
MAX_BYTES=$((50 * 1024 * 1024))

TMP=
trap '[[ -z $TMP ]] || rm -rf "$TMP"' EXIT

log() { printf '== %s\n' "$*"; }
die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

# receive <sha>: guarda em releases/<sha> o pacote que chega pela entrada padrão.
receive() {
  local size
  head -c "$((MAX_BYTES + 1))" >"$TMP/dist.tar.gz"
  size=$(stat -c %s "$TMP/dist.tar.gz")
  ((size > 0)) || die 'nenhum pacote chegou pela entrada padrão'
  ((size <= MAX_BYTES)) || die 'pacote grande demais'
  # Um link apontando para fora da pasta deixaria a chave do front mexer no resto do servidor.
  tar tvzf "$TMP/dist.tar.gz" >"$TMP/list" || die 'pacote inválido'
  if grep -qv '^[-d]' "$TMP/list"; then die 'o pacote só pode ter arquivos e pastas'; fi

  mkdir "$TMP/dist"
  tar xzf "$TMP/dist.tar.gz" -C "$TMP/dist"
  chmod -R u=rwX,go=rX "$TMP/dist"
  [[ -f $TMP/dist/index.html && -d $TMP/dist/assets ]] || die 'o pacote não é o build do app'
  grep -qF "\"$1\"" "$TMP/dist/version.json" 2>/dev/null || die "o version.json não é da versão $1"
  mv "$TMP/dist" "releases/$1"
}

# O `mv` troca o link de uma vez: nenhum pedido encontra a pasta pela metade.
point_to() {
  ln -sfn "$1" .current.new
  mv -T .current.new current
}

# Pelo proxy desta máquina, sem depender do DNS. O certificado quem confere é o GitHub, de fora.
serving() {
  local try
  for try in 1 2 3; do
    if curl -sk --fail --max-time 5 --resolve "$APP_HOST:443:127.0.0.1" "https://$APP_HOST/version.json" |
      grep -F "\"$1\""; then
      return
    fi
    sleep "$try"
  done
  return 1
}

prune() {
  local release file kept=0
  while read -r release; do
    if [[ releases/$release == "$(readlink current)" ]]; then continue; fi
    kept=$((kept + 1))
    if ((kept >= KEEP_RELEASES)); then rm -rf "releases/$release"; fi
  done < <(ls -1t releases)
  while IFS= read -r -d '' file; do
    if ! compgen -G "releases/*/assets/$file" >/dev/null; then rm -f "assets/$file"; fi
  done < <(find assets -type f -printf '%P\0')
}

main() {
  local request=${SSH_ORIGINAL_COMMAND:-"publish ${1:-}"} sha previous is_new=
  [[ $request =~ ^publish\ ([0-9a-f]{40})$ ]] || die 'uso: publish <sha de 40 caracteres>'
  sha=${BASH_REMATCH[1]}
  cd "$APP_DIR"

  exec 9>.publish.lock
  flock -n 9 || die 'já há uma publicação em andamento'
  mkdir -p releases assets
  # Dentro da pasta do app: com SELinux, o arquivo nasce com a etiqueta que o proxy lê.
  TMP=$(mktemp -d "$APP_DIR/.tmp.XXXXXX")

  log "Versão $sha"
  if [[ ! -d releases/$sha ]]; then
    receive "$sha"
    is_new=1
  fi
  touch "releases/$sha"
  # Os arquivos com hash entram antes do index.html que os usa.
  cp -R "releases/$sha/assets/." assets/

  previous=$(readlink current || true)
  point_to "releases/$sha"
  if ! serving "$sha"; then
    if [[ -n $previous ]]; then point_to "$previous"; else rm -f current; fi
    if [[ -n $is_new ]]; then rm -rf "releases/$sha"; fi
    die "o proxy não mostrou a versão $sha; voltou para ${previous:-nenhuma}"
  fi
  prune
  log "No ar: $sha"
}

main "$@"
exit
