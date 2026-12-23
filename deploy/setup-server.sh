#!/usr/bin/env bash
# BE-140: prepara a VPS de produção (AlmaLinux 9). Passo a passo em deploy/README.md.
#
#   setup-server.sh             configura tudo, sem mexer em como se entra por SSH
#   setup-server.sh --lock-ssh  desliga root e senha no SSH e liga o SELinux; só roda como `admin`
#
# Pode rodar de novo: o que já está certo não muda. Funciona pela entrada padrão (ssh ... bash -s),
# por isso tudo fica em funções e a última linha chama main.
set -euo pipefail

ADMIN_USER='admin'
DEPLOY_USER='deploy'
SRV_DIR=/srv/gastos
TIMEZONE=America/Sao_Paulo
SWAP_FILE=/swapfile
SWAP_MB=2048
# Lido antes do 50-cloud-init.conf: no sshd vale o primeiro valor encontrado.
SSHD_CONF=/etc/ssh/sshd_config.d/00-gastos.conf
# De onde o console do painel da Hostinger entra, com uma chave temporária dela. É um endereço local
# da máquina: não chega da internet.
PANEL_ADDRESS=169.254.0.1
ROOT_KEYS=/root/.ssh/authorized_keys

CHANGES=0
RESTART_DOCKER=0

log() { printf '%s\n' "$*"; }
changed() {
  CHANGES=$((CHANGES + 1))
  log "  mudou: $*"
}
die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

in_container() { systemd-detect-virt --container --quiet; }

# write_file <destino> <modo>: grava a entrada padrão só se o conteúdo for outro. Devolve 0 se mudou.
write_file() {
  local dest=$1 mode=$2 tmp
  tmp=$(mktemp)
  cat >"$tmp"
  if cmp -s "$tmp" "$dest"; then
    rm -f "$tmp"
    return 1
  fi
  install -D -m "$mode" "$tmp" "$dest"
  rm -f "$tmp"
  if command -v restorecon >/dev/null; then restorecon "$dest" 2>/dev/null || true; fi
  changed "$dest"
}

install_packages() {
  local pkg missing=()
  for pkg in "$@"; do
    rpm -q "$pkg" >/dev/null 2>&1 || missing+=("$pkg")
  done
  if ((${#missing[@]})); then
    dnf -y -q install "${missing[@]}"
    changed "pacotes instalados: ${missing[*]}"
  fi
}

enable_now() {
  if ! systemctl is-enabled --quiet "$1" || ! systemctl is-active --quiet "$1"; then
    systemctl enable --now --quiet "$1"
    changed "serviço $1 ligado"
  fi
}

# Configuração do SSH que vale para o root vindo da internet.
ssh_config() { sshd -T -C user=root,host=example.com,addr=203.0.113.1 2>/dev/null; }
ssh_port() { awk '$1 == "port" && !port { port = $2 } END { print port }' < <(ssh_config); }

check_system() {
  [[ $EUID -eq 0 ]] || die 'rode como root (ou com sudo)'
  # shellcheck source=/dev/null
  . /etc/os-release
  [[ $ID == almalinux && $VERSION_ID == 9* ]] || die "feito para AlmaLinux 9, e este é $PRETTY_NAME"
}

update_system() {
  log 'Atualizações do sistema'
  local status=0
  dnf -q check-update >/dev/null || status=$?
  case $status in
    0) ;;
    100)
      dnf -y -q upgrade
      changed 'pacotes atualizados'
      ;;
    *) die 'o dnf não conseguiu consultar os repositórios' ;;
  esac

  install_packages dnf-automatic
  write_file /etc/dnf/automatic.conf 644 < <(
    sed -E 's/^upgrade_type *=.*/upgrade_type = security/; s/^apply_updates *=.*/apply_updates = yes/' \
      /etc/dnf/automatic.conf
  ) || true
  grep -q '^upgrade_type = security$' /etc/dnf/automatic.conf || die 'upgrade_type não encontrado em automatic.conf'
  grep -q '^apply_updates = yes$' /etc/dnf/automatic.conf || die 'apply_updates não encontrado em automatic.conf'
  enable_now dnf-automatic.timer
}

setup_clock() {
  log 'Fuso e relógio'
  if [[ $(readlink -f /etc/localtime) != "/usr/share/zoneinfo/$TIMEZONE" ]]; then
    timedatectl set-timezone "$TIMEZONE"
    changed "fuso $TIMEZONE"
  fi
  install_packages chrony
  # Dentro de um contêiner (CI) o chronyd não roda: o relógio é o do host.
  in_container || enable_now chronyd.service
}

setup_swap() {
  log 'Swap'
  if in_container || [[ -n $(swapon --show --noheadings) ]]; then return; fi
  if [[ ! -f $SWAP_FILE ]]; then
    dd if=/dev/zero of="$SWAP_FILE" bs=1M count="$SWAP_MB" status=none
  fi
  chmod 600 "$SWAP_FILE"
  mkswap "$SWAP_FILE" >/dev/null
  swapon "$SWAP_FILE"
  grep -q "^$SWAP_FILE " /etc/fstab || echo "$SWAP_FILE none swap defaults 0 0" >>/etc/fstab
  changed "swap de $SWAP_MB MB"
}

# A imagem da Hostinger vem com o SELinux desligado. Religar pede etiquetar o disco num reinício, em
# modo permissivo; o `--lock-ssh` passa para enforcing depois.
setup_selinux() {
  log 'SELinux'
  install_packages policycoreutils selinux-policy-targeted
  if [[ $(getenforce) != Disabled ]]; then return; fi
  if grep -qE '^SELINUX=disabled' /etc/selinux/config; then
    sed -i -E 's/^SELINUX=.*/SELINUX=permissive/' /etc/selinux/config
    changed 'SELinux permissivo a partir do próximo reinício'
  fi
  if command -v grubby >/dev/null && grep -q 'selinux=0' < <(grubby --info=ALL 2>/dev/null); then
    grubby --update-kernel=ALL --remove-args='selinux'
    changed 'selinux=0 fora da linha do kernel'
  fi
  if ! in_container && [[ ! -e /.autorelabel ]]; then
    touch /.autorelabel
    changed 'disco será etiquetado no próximo reinício'
  fi
}

setup_firewall() {
  log 'Firewall'
  local port item
  port=$(ssh_port)
  [[ -n $port ]] || die 'não achei a porta do SSH'

  # Vem ligado na imagem, aberto na porta 111, e nada aqui usa NFS.
  for item in rpcbind.socket rpcbind.service; do
    if systemctl is-active --quiet "$item" || systemctl is-enabled --quiet "$item" 2>/dev/null; then
      systemctl disable --now --quiet "$item"
      changed "$item desligado"
    fi
  done

  install_packages firewalld
  # Com o firewalld parado, a porta do SSH entra na regra antes de ele subir.
  if ! systemctl is-active --quiet firewalld; then
    firewall-offline-cmd --quiet --zone=public --add-port="$port/tcp" || true
    enable_now firewalld.service
  fi

  local reload=0
  for item in "$port/tcp" 80/tcp 443/tcp; do
    if ! firewall-cmd --quiet --permanent --zone=public --query-port="$item"; then
      firewall-cmd --quiet --permanent --zone=public --add-port="$item"
      changed "porta $item aberta"
      reload=1
    fi
  done
  # O serviço `ssh` abre a 22 mesmo se o SSH estiver em outra porta. O dhcpv6-client fica: só aceita
  # a rede local e pode ser o que dá o endereço IPv6.
  for item in ssh cockpit; do
    if firewall-cmd --quiet --permanent --zone=public --query-service="$item"; then
      firewall-cmd --quiet --permanent --zone=public --remove-service="$item"
      changed "serviço $item fora do firewall"
      reload=1
    fi
  done
  if ((reload)); then firewall-cmd --quiet --reload; fi
}

setup_fail2ban() {
  log 'fail2ban'
  if ! rpm -q epel-release >/dev/null 2>&1; then
    install_packages epel-release
    # O EPEL traz uma versão mais nova dele mesmo, que senão só entraria na execução seguinte.
    dnf -y -q upgrade epel-release
  fi
  install_packages fail2ban-server fail2ban-firewalld
  if write_file /etc/fail2ban/jail.d/10-gastos.local 644 <<CONF; then
[sshd]
enabled = true
backend = systemd
port = $(ssh_port)
maxretry = 5
findtime = 10m
bantime = 1h
CONF
    systemctl try-restart fail2ban.service
  fi
  enable_now fail2ban.service
}

setup_docker() {
  log 'Docker'
  if [[ ! -f /etc/yum.repos.d/docker-ce.repo ]]; then
    local repo
    repo=$(curl -fsSL https://download.docker.com/linux/centos/docker-ce.repo)
    write_file /etc/yum.repos.d/docker-ce.repo 644 <<<"$repo"
  fi
  install_packages docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

  # selinux-enabled: sem isto os contêineres não são isolados pelo SELinux.
  if write_file /etc/docker/daemon.json 644 <<'JSON'; then
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "5" },
  "selinux-enabled": true
}
JSON
    RESTART_DOCKER=1
  fi
  if ((RESTART_DOCKER)); then systemctl try-restart docker.service; fi
  enable_now docker.service
}

setup_users() {
  log 'Usuários e pastas'
  local home dir mode
  if ! id "$ADMIN_USER" >/dev/null 2>&1; then
    useradd --create-home "$ADMIN_USER"
    changed "usuário $ADMIN_USER"
  fi
  # Sem senha: quem entra é a chave, então não há senha para pedir no sudo.
  write_file "/etc/sudoers.d/10-$ADMIN_USER" 440 <<<"$ADMIN_USER ALL=(ALL) NOPASSWD: ALL" || true
  visudo -cq || die 'sudoers inválido'

  home=$(getent passwd "$ADMIN_USER" | cut -d: -f6)
  if [[ ! -s $home/.ssh/authorized_keys ]]; then
    [[ -s $ROOT_KEYS ]] || die "nenhuma chave em $ROOT_KEYS para copiar para $ADMIN_USER"
    install -d -m 700 -o "$ADMIN_USER" -g "$ADMIN_USER" "$home/.ssh"
    install -m 600 -o "$ADMIN_USER" -g "$ADMIN_USER" "$ROOT_KEYS" "$home/.ssh/authorized_keys"
    changed "chave do root copiada para $ADMIN_USER"
  fi

  if ! id "$DEPLOY_USER" >/dev/null 2>&1; then
    useradd --create-home "$DEPLOY_USER"
    changed "usuário $DEPLOY_USER"
  fi
  if ! grep -qw docker < <(id -nG "$DEPLOY_USER"); then
    usermod -aG docker "$DEPLOY_USER"
    changed "$DEPLOY_USER no grupo docker"
  fi

  # `app` guarda os arquivos públicos do front, lidos pelo proxy sem ser root.
  for dir in "$SRV_DIR:755" "$SRV_DIR/compose:750" "$SRV_DIR/app:755" "$SRV_DIR/backup:750"; do
    mode=${dir#*:}
    dir=${dir%:*}
    if [[ $(stat -c '%U:%G %a' "$dir" 2>/dev/null) != "$DEPLOY_USER:$DEPLOY_USER $mode" ]]; then
      install -d -m "$mode" -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$dir"
      changed "$dir"
    fi
  done
}

check_admin() {
  [[ ${SUDO_USER:-} == "$ADMIN_USER" ]] ||
    die "entre como $ADMIN_USER e use sudo: é a prova de que a chave dele funciona antes de fechar o root"
}

lock_ssh() {
  log 'SSH só com chave, sem root'
  if write_file "$SSHD_CONF" 600 <<CONF; then
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
X11Forwarding no
AllowUsers $ADMIN_USER $DEPLOY_USER root@$PANEL_ADDRESS
Match Address $PANEL_ADDRESS
  PermitRootLogin prohibit-password
CONF
    local effective setting
    effective=$(ssh_config) || { rm -f "$SSHD_CONF"; die 'configuração do SSH inválida, nada mudou'; }
    for setting in 'permitrootlogin no' 'passwordauthentication no' 'kbdinteractiveauthentication no'; do
      grep -qx "$setting" <<<"$effective" ||
        { rm -f "$SSHD_CONF"; die "outro arquivo de /etc/ssh anula \"$setting\", nada mudou"; }
    done
    systemctl reload sshd
  fi
}

enforce_selinux() {
  log 'SELinux'
  case $(getenforce) in
    Enforcing) ;;
    Permissive)
      if [[ -f $SWAP_FILE ]]; then
        install_packages policycoreutils-python-utils
        semanage fcontext -a -t swapfile_t "$SWAP_FILE" 2>/dev/null ||
          semanage fcontext -m -t swapfile_t "$SWAP_FILE"
        restorecon "$SWAP_FILE"
      fi
      sed -i -E 's/^SELINUX=.*/SELINUX=enforcing/' /etc/selinux/config
      setenforce 1
      changed 'SELinux em enforcing'
      ;;
    *)
      in_container || die 'SELinux ainda desligado: reinicie o servidor e rode --lock-ssh de novo'
      ;;
  esac
}

finish() {
  if ((CHANGES)); then log "Pronto: $CHANGES mudança(s)."; else log 'Pronto: nada mudou.'; fi
}

main() {
  check_system
  case ${1:-} in
    '')
      update_system
      setup_clock
      setup_swap
      setup_selinux
      setup_firewall
      setup_fail2ban
      setup_docker
      setup_users
      ;;
    --lock-ssh)
      check_admin
      enforce_selinux
      lock_ssh
      ;;
    *) die "opção desconhecida: $1" ;;
  esac
  finish
}

main "$@" </dev/null
