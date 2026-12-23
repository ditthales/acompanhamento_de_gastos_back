#!/usr/bin/env bash
# BE-142: autoriza a chave pública do GitHub Actions, que chega pela entrada padrão, a chamar só o
# deploy.sh. Troca a chave anterior. Roda com sudo.
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo 'ERRO: rode com sudo' >&2; exit 1; }
IFS= read -r key || true
[[ $key =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+(\ [A-Za-z0-9@._-]+)?$ ]] ||
  { echo 'ERRO: esperava uma chave pública ssh-ed25519' >&2; exit 1; }

home=$(getent passwd deploy | cut -d: -f6)
install -d -m 700 -o deploy -g deploy "$home/.ssh"
# `restrict` tira terminal, túneis e encaminhamento de agente. O comando pedido pelo cliente só chega
# ao deploy.sh como texto, e ele recusa o que não for "deploy <sha>".
printf 'restrict,command="/srv/gastos/compose/deploy.sh" %s\n' "$key" >"$home/.ssh/authorized_keys"
chown deploy:deploy "$home/.ssh/authorized_keys"
chmod 600 "$home/.ssh/authorized_keys"
if command -v restorecon >/dev/null; then restorecon -R "$home/.ssh" || true; fi
echo 'Chave de deploy autorizada.'
