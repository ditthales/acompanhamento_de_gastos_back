#!/usr/bin/env bash
# BE-143: cópia do banco. Fica em /srv/gastos/compose e roda como `deploy`.
#
#   backup.sh remote  criptografa e envia para fora do servidor; todo dia às 3h30 (setup-backup.sh)
#   backup.sh local   cópia rápida no próprio servidor, feita pelo deploy.sh antes das migrações
#
# O servidor só tem a chave pública e uma credencial que só grava: quem o invadir não lê nem apaga as
# cópias antigas. Quem apaga é o próprio destino, por idade (backup-setup.mjs).
set -euo pipefail
umask 077
# Nome, domingo e dia 1º seguem o horário daqui, qualquer que seja o do servidor.
export TZ=America/Sao_Paulo

KEEP_LOCAL=3
TMP=

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

dump() { docker compose exec -T db pg_dump -U postgres -Fc gastos </dev/null; }

ping() {
  [[ -n ${HEALTHCHECK_URL:-} ]] || return 0
  curl -fsS -m 10 --retry 5 -o /dev/null --data-raw "$2" "$HEALTHCHECK_URL$1" ||
    echo 'AVISO: o Healthchecks não respondeu' >&2
}

# shellcheck disable=SC2317,SC2329 # chamada pelo trap
finish() {
  local status=$?
  [[ -z $TMP ]] || rm -rf "$TMP"
  if ((status)) && [[ ${1:-} == remote ]]; then ping /fail "o backup falhou (código $status)"; fi
}

backup_local() {
  local dir=../backup/local file old
  mkdir -p "$dir"
  file=$dir/$(date +%Y%m%dT%H%M%S).dump
  dump >"$file.tmp" || { rm -f "$file.tmp"; die 'o pg_dump falhou'; }
  mv "$file.tmp" "$file"
  while read -r old; do rm -f "$old"; done < <(find "$dir" -name '*.dump' | sort -r | tail -n +$((KEEP_LOCAL + 1)))
  echo "cópia local: $(basename "$file")"
}

upload() {
  RCLONE_CONFIG=/dev/null \
    RCLONE_S3_PROVIDER=Other \
    RCLONE_S3_ENDPOINT=$BACKUP_ENDPOINT \
    RCLONE_S3_REGION=$BACKUP_REGION \
    RCLONE_S3_ACCESS_KEY_ID=$BACKUP_KEY_ID \
    RCLONE_S3_SECRET_ACCESS_KEY=$BACKUP_KEY \
    rclone copyto "$1" ":s3:$BACKUP_BUCKET/$2" \
    --no-check-dest --s3-no-check-bucket --s3-no-head --s3-no-head-object --retries 5 --retries-sleep 20s
}

backup_remote() {
  [[ -s backup.env ]] || die 'falta o backup.env: rode o setup-backup.sh'
  # shellcheck source=/dev/null
  . ./backup.env

  local name recipient args=() size previous=0 folder folders=(daily) message
  for recipient in $BACKUP_RECIPIENTS; do args+=(-r "$recipient"); done
  # A limpeza do dia (cleanup.sh) só roda depois de um backup que terminou bem.
  rm -f ../backup/last-ok
  TMP=$(mktemp -d ../backup/.tmp.XXXXXX)
  name=gastos-$(date +%Y-%m-%dT%H%M%S).dump.age

  # Só vai para fora depois de pronto: o destino nunca vê um arquivo pela metade.
  dump | age "${args[@]}" -o "$TMP/$name"
  size=$(stat -c %s "$TMP/$name")

  [[ $(date +%u) != 7 ]] || folders+=(weekly)
  [[ $(date +%d) != 01 ]] || folders+=(monthly)
  for folder in "${folders[@]}"; do upload "$TMP/$name" "$folder/$name"; done

  message="$name: $size bytes em ${folders[*]}"
  if [[ -s ../backup/last-size ]]; then previous=$(<../backup/last-size); fi
  echo "$size" >../backup/last-size
  if ((size * 2 < previous)); then
    # Foi enviado, mas alguém precisa olhar.
    ping /fail "$message. Bem menor que o anterior ($previous bytes): confira se faltam dados"
    echo "AVISO: bem menor que o anterior ($previous bytes)"
  else
    touch ../backup/last-ok
    ping '' "$message"
  fi
  echo "$message"
}

main() {
  cd "$(dirname "$(readlink -f "$0")")"
  # shellcheck disable=SC2064 # o modo é fixado agora
  trap "finish ${1:-}" EXIT
  case ${1:-} in
    local) backup_local ;;
    remote) backup_remote ;;
    *) die 'uso: backup.sh remote|local' ;;
  esac
}

main "$@"
exit
