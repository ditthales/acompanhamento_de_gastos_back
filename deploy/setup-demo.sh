#!/usr/bin/env bash
# BE-192: refaz a demonstração todo dia às 5h. Roda com sudo e pode rodar de novo.
set -euo pipefail

COMPOSE_DIR=/srv/gastos/compose

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

[[ $EUID -eq 0 ]] || die 'rode com sudo'
[[ -x $COMPOSE_DIR/demo.sh ]] || die "falta $COMPOSE_DIR/demo.sh: publique antes a versão com a demonstração"

sudo -u deploy "$COMPOSE_DIR/demo.sh" reset || die 'a demonstração não foi refeita; crie a conta antes com demo.sh create'

# Pelo bash, e não direto: com SELinux, o systemd não executa arquivos de /srv.
# `After`: se o backup ou a limpeza atrasarem, a demonstração espera.
cat >/etc/systemd/system/gastos-demo.service <<UNIT
[Unit]
Description=Refaz os dados da conta de demonstração do Tudo Acertado
After=docker.service gastos-backup.service gastos-cleanup.service

[Service]
Type=oneshot
User=deploy
ExecStart=/usr/bin/bash $COMPOSE_DIR/demo.sh reset
TimeoutStartSec=10min
UNIT
cat >/etc/systemd/system/gastos-demo.timer <<UNIT
[Unit]
Description=Refaz os dados da conta de demonstração do Tudo Acertado

[Timer]
OnCalendar=*-*-* 05:00:00 America/Sao_Paulo
Persistent=true

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now --quiet gastos-demo.timer
systemctl list-timers gastos-demo.timer --no-pager
echo 'Demonstração ligada.'
