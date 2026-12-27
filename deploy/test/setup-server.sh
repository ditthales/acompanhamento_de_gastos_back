#!/usr/bin/env bash
# Testa deploy/setup-server.sh num AlmaLinux 9 com systemd: roda duas vezes, fecha o SSH e confere.
# Swap, relógio e SELinux dependem do servidor de verdade e ficam fora daqui.
set -euo pipefail
cd "$(dirname "$0")/.."

name=gastos-setup-test
tmp=$(mktemp -d)
# Cópia da saída de erros: a mensagem de tempo esgotado aparece mesmo onde o teste descarta a saída.
exec 3>&2
trap 'timeout 60 docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT

fail() {
  echo "FALHOU: $*" >&2
  exit 1
}
# limited <nome> <comando...>: reprova o teste, com o nome no log, se passar de LIMIT segundos (BE-176).
# O `exit` vale também para as conferências que esperam uma falha: tempo esgotado não conta como ela.
limited() {
  local label=$1 limit=${LIMIT:-60} status=0
  shift
  timeout -k 5 "$limit" "$@" || status=$?
  if ((status == 124 || status == 137)); then
    echo "FALHOU: passou de $limit s: $label" >&3
    exit 1
  fi
  return "$status"
}
in_server() { limited "$*" docker exec -i "$name" "$@"; }
# Só o download se repete. O limite de cada tentativa é de dentro do servidor: um dnf que sobrasse lá
# seguraria a trava dele e a tentativa seguinte.
download_packages() {
  local try
  for try in 1 2 3; do
    LIMIT=100 in_server sh -c 'timeout -k 5 90 dnf -y -q install --downloadonly "$@" >/dev/null || exit 1' sh "$@" &&
      return
    echo "  tentativa $try de 3 falhou ou passou de 90 s: baixar $*" >&2
    sleep 5
  done
  return 1
}
ssh_as() {
  local user=$1
  shift
  limited "ssh $user: $*" ssh -i "${KEY:-$tmp/key}" -o IdentitiesOnly=yes -p 2222 -o BatchMode=yes \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR "$user@127.0.0.1" "$@"
}

LIMIT=300 limited 'montar a imagem do teste' docker build -q -t "$name" test >/dev/null
limited 'subir o servidor do teste' docker run -d --name "$name" --privileged --cgroupns=private \
  --tmpfs /run --tmpfs /tmp -v /var/lib/docker -p 127.0.0.1:2222:22 "$name" >/dev/null
for _ in $(seq 30); do
  in_server systemctl is-active --quiet sshd && break
  sleep 1
done

ssh-keygen -q -t ed25519 -N '' -f "$tmp/key"
in_server sh -c 'install -d -m 700 /root/.ssh && cat > /root/.ssh/authorized_keys' <"$tmp/key.pub"

echo '== primeira vez, como root'
LIMIT=300 ssh_as root 'bash -s' <setup-server.sh

echo '== segunda vez: nada pode mudar'
second=$(ssh_as root 'bash -s' <setup-server.sh)
echo "$second"
grep -q 'nada mudou' <<<"$second" || fail 'a segunda execução mudou alguma coisa'

echo '== --lock-ssh como root é recusado'
if ssh_as root 'bash -s -- --lock-ssh' <setup-server.sh; then fail 'aceitou --lock-ssh como root'; fi
ssh_as root true || fail 'o root perdeu o acesso antes da hora'

echo '== --lock-ssh como admin, duas vezes'
ssh_as admin 'sudo bash -s -- --lock-ssh' <setup-server.sh
# O reload fecha a porta por um instante, e uma conexão nessa hora cai.
for _ in $(seq 10); do
  ssh_as admin true 2>/dev/null && break
  sleep 1
done
second=$(ssh_as admin 'sudo bash -s -- --lock-ssh' <setup-server.sh)
grep -q 'nada mudou' <<<"$second" || fail 'o segundo --lock-ssh mudou alguma coisa'

echo '== acesso'
if ssh_as root true 2>/dev/null; then fail 'root ainda entra'; fi
methods=$(limited 'ssh sem chave' ssh -p 2222 -o PreferredAuthentications=none -o StrictHostKeyChecking=no \
  -o UserKnownHostsFile=/dev/null admin@127.0.0.1 2>&1 || true)
grep -q 'Permission denied (publickey' <<<"$methods" || fail "resposta inesperada: $methods"
if grep -qE 'password|keyboard-interactive' <<<"$methods"; then fail "aceita senha: $methods"; fi

echo '== chave de deploy: só o comando fixo (BE-142)'
ssh-keygen -q -t ed25519 -N '' -C github-actions -f "$tmp/deploy"
in_server sh -c 'cat > /root/set-deploy-key.sh' <set-deploy-key.sh
if in_server bash /root/set-deploy-key.sh <<<'command="x" ssh-ed25519 AAAA'; then fail 'aceitou opções na chave'; fi
in_server bash /root/set-deploy-key.sh <"$tmp/deploy.pub"
in_server sh -c 'cat > /srv/gastos/compose/deploy.sh && chmod 755 /srv/gastos/compose/deploy.sh' <<'SH'
#!/bin/sh
echo "pedido: $SSH_ORIGINAL_COMMAND"
SH
KEY=$tmp/deploy
[[ $(ssh_as deploy 'cat /etc/passwd') == 'pedido: cat /etc/passwd' ]] || fail 'a chave roda outro comando'
output=$(ssh_as deploy <<<'id' 2>&1 || true)
[[ $output == 'pedido: ' ]] || fail "sem comando, a chave abre um shell: $output"
output=$(ssh_as deploy -tt </dev/null 2>&1 || true)
grep -q 'PTY allocation request failed' <<<"$output" || fail "a chave abre um terminal: $output"
if ssh_as admin true 2>/dev/null; then fail 'a chave de deploy entra como admin'; fi

echo '== chave do front: outro comando fixo, sem tirar a do back (BE-154)'
ssh-keygen -q -t ed25519 -N '' -C github-actions-front -f "$tmp/front"
if in_server bash /root/set-deploy-key.sh app <"$tmp/deploy.pub"; then fail 'aceitou a mesma chave nos dois'; fi
in_server sh -c 'cat > /root/publish-front.sh' <<'SH'
#!/bin/sh
echo "app: $SSH_ORIGINAL_COMMAND"
SH
for _ in 1 2; do in_server bash /root/set-deploy-key.sh app <"$tmp/front.pub"; done
in_server bash /root/set-deploy-key.sh <"$tmp/deploy.pub"
[[ $(in_server grep -c . /home/deploy/.ssh/authorized_keys) == 2 ]] || fail 'era para ter duas chaves'
[[ $(ssh_as deploy 'deploy x') == 'pedido: deploy x' ]] || fail 'a chave do back parou de funcionar'
KEY=$tmp/front
[[ $(ssh_as deploy 'cat /etc/passwd') == 'app: cat /etc/passwd' ]] || fail 'a chave do front roda outro comando'
output=$(ssh_as deploy <<<'id' 2>&1 || true)
[[ $output == 'app: ' ]] || fail "sem comando, a chave do front abre um shell: $output"
output=$(ssh_as deploy -tt </dev/null 2>&1 || true)
grep -q 'PTY allocation request failed' <<<"$output" || fail "a chave do front abre um terminal: $output"
if ssh_as admin true 2>/dev/null; then fail 'a chave do front entra como admin'; fi
KEY=

echo '== serviços, firewall e usuários'
for unit in firewalld fail2ban docker dnf-automatic.timer; do
  echo "  serviço $unit"
  in_server systemctl is-active --quiet "$unit" || fail "$unit parado"
  in_server systemctl is-enabled --quiet "$unit" || fail "$unit não volta no reinício"
done
echo '  fail2ban com a regra do sshd'
in_server fail2ban-client status sshd >/dev/null || fail 'fail2ban sem a regra do sshd'
echo '  rpcbind desligado'
if in_server systemctl is-active --quiet rpcbind.socket; then fail 'rpcbind ligado'; fi
echo '  portas abertas no firewall'
ports=$(in_server firewall-cmd --zone=public --list-ports | tr ' ' '\n' | sort | xargs)
[[ $ports == '22/tcp 443/tcp 80/tcp' ]] || fail "portas abertas: $ports"
echo '  serviços abertos no firewall'
services=$(in_server firewall-cmd --zone=public --list-services)
[[ $services == dhcpv6-client || -z $services ]] || fail "serviços abertos: $services"
echo '  log do Docker'
[[ $(in_server docker info -f '{{.LoggingDriver}}') == json-file ]] || fail 'log do Docker'
# O setup-backup.sh instala os dois (BE-143).
echo '  baixar age e rclone'
download_packages age rclone || fail 'age e rclone não foram baixados do EPEL'
echo '  instalar age e rclone'
in_server dnf -y -q -C install age rclone >/dev/null || fail 'age e rclone não instalam'
echo '  Docker Compose'
in_server docker compose version >/dev/null || fail 'sem Docker Compose'
echo '  deploy usa o Docker'
in_server su - deploy -c 'docker ps' >/dev/null || fail 'deploy não usa o Docker'
echo '  deploy sem sudo'
if in_server su - deploy -c 'sudo -n true' 2>/dev/null; then fail 'deploy tem sudo'; fi
echo '  dono de /srv/gastos/compose'
[[ $(in_server stat -c %U /srv/gastos/compose) == deploy ]] || fail 'dono de /srv/gastos/compose'

echo 'Tudo certo.'
