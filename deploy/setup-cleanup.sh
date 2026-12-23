#!/usr/bin/env bash
# BE-151: liga a limpeza diária no servidor. Roda com sudo e pode rodar de novo.
set -euo pipefail

COMPOSE_DIR=/srv/gastos/compose

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

[[ $EUID -eq 0 ]] || die 'rode com sudo'
[[ -x $COMPOSE_DIR/cleanup.sh ]] || die "falta $COMPOSE_DIR/cleanup.sh: publique antes a versão com a limpeza"
systemctl is-enabled --quiet gastos-backup.timer || die 'ligue antes o backup (setup-backup.sh)'

echo '== O que seria apagado hoje'
sudo -u deploy "$COMPOSE_DIR/cleanup.sh" --dry-run || die 'a limpeza não rodou; nada foi ligado'

# Pelo bash, e não direto: com SELinux, o systemd não executa arquivos de /srv.
# `After` no backup: se ele atrasar, a limpeza espera.
cat >/etc/systemd/system/gastos-cleanup.service <<UNIT
[Unit]
Description=Limpeza diária do banco do Tudo Acertado
After=docker.service gastos-backup.service

[Service]
Type=oneshot
User=deploy
ExecStart=/usr/bin/bash $COMPOSE_DIR/cleanup.sh
TimeoutStartSec=30min
UNIT
cat >/etc/systemd/system/gastos-cleanup.timer <<UNIT
[Unit]
Description=Limpeza diária do banco do Tudo Acertado

[Timer]
OnCalendar=*-*-* 04:30:00 America/Sao_Paulo
Persistent=true

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now --quiet gastos-cleanup.timer
systemctl list-timers gastos-cleanup.timer --no-pager
echo 'Limpeza ligada.'
