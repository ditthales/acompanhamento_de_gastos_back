#!/usr/bin/env bash
# BE-200: cria no servidor o par de chaves que assina as notificações (VAPID). Roda com sudo, uma vez. Não
# mostra a chave privada e nunca troca um par que já existe: trocar desligaria todos os aparelhos.
#
# Com --print, só mostra um par novo, para o .env de desenvolvimento.
set -euo pipefail

ENV_FILE=/srv/gastos/compose/.env

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

# A chave P-256 em DER (SEC1): os 32 bytes da privada começam no 8º, e os 65 da pública são os últimos.
keys() {
  local der
  der=$(openssl ecparam -name prime256v1 -genkey -noout -outform DER | base64 -w0)
  base64url() { base64 -w0 | tr '+/' '-_' | tr -d '='; }
  echo "VAPID_PUBLIC_KEY=$(base64 -d <<<"$der" | tail -c 65 | base64url)"
  echo "VAPID_PRIVATE_KEY=$(base64 -d <<<"$der" | tail -c +8 | head -c 32 | base64url)"
  echo 'VAPID_SUBJECT=https://app.tudoacertado.com.br'
}

if [[ ${1:-} == --print ]]; then
  keys
  exit
fi

[[ $EUID -eq 0 ]] || die 'rode com sudo'
[[ -f $ENV_FILE ]] || die "falta $ENV_FILE: rode antes o install.sh"
if grep -q '^VAPID_PRIVATE_KEY=.' "$ENV_FILE"; then
  echo 'As chaves já existem: nada mudou.'
  exit
fi

new=$(keys)
[[ $(grep -cE '^VAPID_PUBLIC_KEY=[A-Za-z0-9_-]{87}$|^VAPID_PRIVATE_KEY=[A-Za-z0-9_-]{43}$' <<<"$new") == 2 ]] ||
  die 'o openssl não gerou as chaves no formato esperado'
# O dono e o modo do .env (600, deploy) ficam como estão.
sed -i '/^VAPID_/d' "$ENV_FILE"
echo "$new" >>"$ENV_FILE"
chown deploy:deploy "$ENV_FILE"
echo 'Chaves guardadas. Valem a partir da próxima publicação, ou recriando a API.'
