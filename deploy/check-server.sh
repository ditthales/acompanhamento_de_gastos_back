#!/usr/bin/env bash
# BE-144: confere o disco e os certificados, e avisa pelo Healthchecks. Fica em /srv/gastos/compose e
# roda de hora em hora como `deploy` (setup-monitoring.sh). Se parar de rodar, o Healthchecks também
# avisa.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

HOSTS=(app.tudoacertado.com.br api.tudoacertado.com.br)
# shellcheck source=/dev/null
. ./monitor.env
disk_max=${DISK_MAX:-80} cert_min_days=${CERT_MIN_DAYS:-14}

problems=()
used=$(df --output=pcent / | tail -1 | tr -dc 0-9)
((used <= disk_max)) || problems+=("disco em $used%")

for host in "${HOSTS[@]}"; do
  cert=$(timeout 20 openssl s_client -connect 127.0.0.1:443 -servername "$host" </dev/null 2>/dev/null |
    openssl x509 2>/dev/null) || cert=
  if [[ -z $cert ]]; then
    problems+=("$host sem certificado")
  elif ! openssl x509 -noout -checkend $((cert_min_days * 86400)) <<<"$cert" >/dev/null; then
    problems+=("certificado de $host vence em menos de $cert_min_days dias")
  fi
done

# Continua assim até a próxima limpeza que terminar bem (BE-151).
if systemctl is-failed --quiet gastos-cleanup.service 2>/dev/null; then problems+=('a limpeza diária falhou'); fi

# Idem, até a próxima vez que a demonstração for refeita (BE-192).
if systemctl is-failed --quiet gastos-demo.service 2>/dev/null; then problems+=('refazer a demonstração falhou'); fi

path='' message="disco em $used%, certificados em dia"
if ((${#problems[@]})); then
  path=/fail
  message=$(printf '%s; ' "${problems[@]}")
fi
echo "$message"
curl -fsS -m 10 --retry 5 -o /dev/null --data-raw "$message" "$HEALTHCHECK_URL$path"
