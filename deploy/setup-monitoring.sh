#!/usr/bin/env bash
# BE-144: guarda os logs por 14 dias e liga o aviso de disco e certificado. Recebe a Ping URL do
# Healthchecks pela entrada padrão. Roda com sudo e pode rodar de novo.
set -euo pipefail

COMPOSE_DIR=/srv/gastos/compose

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

[[ $EUID -eq 0 ]] || die 'rode com sudo'
[[ -x $COMPOSE_DIR/check-server.sh ]] || die "falta $COMPOSE_DIR/check-server.sh: publique antes a versão com o monitoramento"
IFS= read -r url || true
[[ $url =~ ^https?://[A-Za-z0-9:/._-]+$ ]] || die 'informe a Ping URL do Healthchecks'

# O log da API vai para o journal, que continua depois de um deploy. Um arquivo por dia, porque o
# prazo só apaga arquivos inteiros. O teto evita que o log encha o disco.
mkdir -p /etc/systemd/journald.conf.d
cat >/etc/systemd/journald.conf.d/00-gastos.conf <<'CONF'
[Journal]
Storage=persistent
MaxRetentionSec=14day
MaxFileSec=1day
SystemMaxUse=2G
CONF
systemctl restart systemd-journald

sudo -u deploy bash -c 'umask 077; rm -f "$1"; cat >"$1"' _ "$COMPOSE_DIR/monitor.env" <<<"HEALTHCHECK_URL='$url'"

# Pelo bash, e não direto: com SELinux, o systemd não executa arquivos de /srv.
cat >/etc/systemd/system/gastos-monitor.service <<UNIT
[Unit]
Description=Disco e certificados do Tudo Acertado
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
User=deploy
ExecStart=/usr/bin/bash $COMPOSE_DIR/check-server.sh
TimeoutStartSec=5min
UNIT
cat >/etc/systemd/system/gastos-monitor.timer <<UNIT
[Unit]
Description=Confere disco e certificados do Tudo Acertado

[Timer]
OnCalendar=hourly
Persistent=true

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now --quiet gastos-monitor.timer

echo '== Primeira conferência'
systemctl start gastos-monitor.service || {
  journalctl -u gastos-monitor.service -n 20 --no-pager -o cat
  die 'a primeira conferência falhou'
}
journalctl -u gastos-monitor.service -n 3 --no-pager -o cat
echo 'Monitoramento ligado.'
