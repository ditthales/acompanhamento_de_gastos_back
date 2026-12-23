#!/usr/bin/env bash
# BE-143: liga o backup diário no servidor. Recebe a configuração pela entrada padrão, enviada pelo
# backup-setup.mjs, e já faz a primeira cópia. Roda com sudo e pode rodar de novo.
set -euo pipefail

COMPOSE_DIR=/srv/gastos/compose
VARIABLES=(BACKUP_ENDPOINT BACKUP_REGION BACKUP_BUCKET BACKUP_KEY_ID BACKUP_KEY BACKUP_RECIPIENTS HEALTHCHECK_URL)

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

[[ $EUID -eq 0 ]] || die 'rode com sudo'
[[ -x $COMPOSE_DIR/backup.sh ]] || die "falta $COMPOSE_DIR/backup.sh: publique antes a versão com o backup"

config=
while IFS='=' read -r name value; do
  [[ -n $name ]] || continue
  [[ " ${VARIABLES[*]} " == *" $name "* ]] || die "variável inesperada: $name"
  # O arquivo é lido como script: só passa o que não precisa de aspas especiais.
  [[ $value =~ ^[A-Za-z0-9:/._+\ -]+$ ]] || die "valor inválido em $name"
  config+="$name='$value'"$'\n'
done
for name in "${VARIABLES[@]}"; do
  [[ $config == *"$name='"* ]] || die "falta $name"
done

if command -v dnf >/dev/null; then rpm -q age rclone >/dev/null || dnf -y -q install age rclone; fi
command -v age >/dev/null || die 'falta o age'
command -v rclone >/dev/null || die 'falta o rclone'

install -m 600 -o deploy -g deploy /dev/stdin "$COMPOSE_DIR/backup.env" <<<"$config"

# Pelo bash, e não direto: com SELinux, o systemd não executa arquivos de /srv.
cat >/etc/systemd/system/gastos-backup.service <<UNIT
[Unit]
Description=Backup do banco do Tudo Acertado
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
User=deploy
ExecStart=/usr/bin/bash $COMPOSE_DIR/backup.sh remote
TimeoutStartSec=30min
UNIT
cat >/etc/systemd/system/gastos-backup.timer <<UNIT
[Unit]
Description=Backup diário do banco do Tudo Acertado

[Timer]
OnCalendar=*-*-* 03:30:00 America/Sao_Paulo
Persistent=true

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now --quiet gastos-backup.timer

echo '== Primeira cópia'
systemctl start gastos-backup.service || {
  journalctl -u gastos-backup.service -n 20 --no-pager -o cat
  die 'a primeira cópia falhou'
}
journalctl -u gastos-backup.service -n 5 --no-pager -o cat
systemctl list-timers gastos-backup.timer --no-pager
echo 'Backup ligado.'
