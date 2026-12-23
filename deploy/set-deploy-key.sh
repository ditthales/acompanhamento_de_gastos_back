#!/usr/bin/env bash
# BE-142: autoriza a chave pública do GitHub Actions, que chega pela entrada padrão, a chamar um único
# comando. Troca a chave anterior do mesmo comando e mantém a do outro. Roda com sudo.
#
#   set-deploy-key.sh      chave do repositório do back: deploy.sh
#   set-deploy-key.sh app  chave do repositório do front: publish-front.sh (BE-154)
set -euo pipefail

COMPOSE_DIR=/srv/gastos/compose

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

[[ $EUID -eq 0 ]] || die 'rode com sudo'
case ${1:-api} in
  api) script=deploy.sh ;;
  app) script=publish-front.sh ;;
  *) die 'uso: set-deploy-key.sh [api|app]' ;;
esac
IFS= read -r key || true
[[ $key =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+(\ [A-Za-z0-9@._-]+)?$ ]] ||
  die 'esperava uma chave pública ssh-ed25519'

home=$(getent passwd deploy | cut -d: -f6)
keys=$home/.ssh/authorized_keys
command="command=\"$COMPOSE_DIR/$script\""
others=$(grep -vF "$command" "$keys" 2>/dev/null || true)
# O SSH usa a primeira linha da chave: a mesma nas duas chamaria sempre o mesmo comando.
if grep -qF "$(cut -d' ' -f2 <<<"$key")" <<<"$others"; then die 'esta chave já é do outro comando: crie outra'; fi

# O deploy da API leva o publish-front.sh, mas a chave pode ser cadastrada antes dele.
source_dir=$(dirname "$(readlink -f "$0")")
if [[ $script == publish-front.sh && -f $source_dir/$script && $source_dir != "$COMPOSE_DIR" ]]; then
  install -m 755 -o deploy -g deploy "$source_dir/$script" "$COMPOSE_DIR/$script"
fi

install -d -m 700 -o deploy -g deploy "$home/.ssh"
# `restrict` tira terminal, túneis e encaminhamento de agente. O comando pedido pelo cliente só chega
# ao script como texto, e ele recusa o que não for o esperado.
{
  if [[ -n $others ]]; then printf '%s\n' "$others"; fi
  printf 'restrict,%s %s\n' "$command" "$key"
} >"$keys.new"
chown deploy:deploy "$keys.new"
chmod 600 "$keys.new"
mv "$keys.new" "$keys"
if command -v restorecon >/dev/null; then restorecon -R "$home/.ssh" || true; fi
echo 'Chave de deploy autorizada.'
