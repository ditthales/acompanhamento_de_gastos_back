#!/usr/bin/env bash
# BE-146: guarda no servidor a chave de envio do Resend. Pede a chave sem mostrar. Roda com sudo, antes
# de publicar a primeira versão que envia e-mail, e de novo para trocar a chave.
set -euo pipefail

ENV_FILE=/srv/gastos/compose/.env

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

[[ $EUID -eq 0 ]] || die 'rode com sudo'
[[ -f $ENV_FILE ]] || die "falta $ENV_FILE: rode antes o install.sh"

IFS= read -rsp 'Chave do Resend (não aparece enquanto você cola): ' key || true
echo
[[ $key =~ ^re_[A-Za-z0-9_]+$ ]] || die 'a chave do Resend começa com re_'

# O dono e o modo do .env (600, deploy) ficam como estão.
sed -i '/^SMTP_URL=/d' "$ENV_FILE"
echo "SMTP_URL=smtp://resend:$key@smtp.resend.com:587" >>"$ENV_FILE"
chown deploy:deploy "$ENV_FILE"
echo 'Chave guardada. Vale a partir da próxima publicação.'
