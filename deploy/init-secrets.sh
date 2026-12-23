#!/usr/bin/env bash
# BE-141: cria o .env de produção na pasta atual, com segredos aleatórios. Roda como `deploy`, dentro
# de /srv/gastos/compose. Não mostra nenhum valor e nunca troca um que já existe: as senhas do banco
# só são lidas na criação dele, então trocar aqui derrubaria a API.
set -euo pipefail
umask 077

touch .env
chmod 600 .env

add() {
  if grep -q "^$1=" .env; then return; fi
  printf '%s=%s\n' "$1" "$2" >>.env
  echo "criado: $1"
}

# Hexadecimal, porque as senhas entram em URLs de conexão.
for name in POSTGRES_PASSWORD APP_OWNER_PASSWORD APP_USER_PASSWORD JWT_SECRET; do
  value=$(openssl rand -hex 32)
  add "$name" "$value"
done
add PROXY_UID "$(id -u)"
add PROXY_GID "$(id -g)"
