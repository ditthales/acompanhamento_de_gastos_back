#!/usr/bin/env bash
# Backup e restauração de ponta a ponta (BE-143), na pilha que o stack.sh deixou no ar. O destino é o
# s3-mock.mjs, que recusa o que as credenciais de verdade recusam.
set -euo pipefail
cd "$(dirname "$0")/../.."

COMPOSE_DIR=/srv/gastos/compose
PORT=9099
tmp=$(mktemp -d)
node deploy/test/s3-mock.mjs "$PORT" "$tmp/s3" >"$tmp/requests" &
mock=$!
trap 'kill "$mock"; rm -rf "$tmp"' EXIT
# Sem esperar, a primeira conferência pode rodar antes de o simulador abrir a porta.
timeout 30 bash -c "until (: </dev/tcp/127.0.0.1/$PORT) 2>/dev/null; do sleep 0.1; done" ||
  { echo 'FALHOU: o s3-mock.mjs não subiu' >&2; exit 1; }

fail() {
  echo "FALHOU: $*" >&2
  # `-n`, e não `-20`: o tail do Ubuntu 26.04 não aceita a forma curta com dois arquivos.
  tail -n 20 "$tmp/requests" "$tmp/out" >&2 || true
  exit 1
}
dc() { sudo docker compose --project-directory "$COMPOSE_DIR" "$@"; }
sql() { dc exec -T db psql -U postgres -d "${2:-gastos}" -Atqc "$1" </dev/null; }
as_deploy() { sudo -u deploy "$@"; }
backup() { as_deploy "$COMPOSE_DIR/backup.sh" remote; }
newest() { find "$tmp/s3" -path '*/daily/*' | sort | tail -1; }
# Em arquivo, e não num pipe, para o erro do restore.sh não se misturar com o do age.
restore() { as_deploy "$COMPOSE_DIR/restore.sh" <"$1" >"$tmp/out" 2>&1; }

echo '== configuração (backup-setup.mjs)'
printf '#!/bin/sh\ncat >"%s/config"\n' "$tmp" >"$tmp/ssh"
chmod +x "$tmp/ssh"
setup() {
  printf 'mestre\n%s\nhttps://hc-ping.com/abc\n' "$1" |
    B2_AUTH_URL=http://127.0.0.1:$PORT BACKUP_SETUP_DIR=$tmp/keys BACKUP_SETUP_SSH=$tmp/ssh \
      node deploy/backup-setup.mjs admin@x /x >"$tmp/out" 2>&1
}
if setup errada; then fail 'aceitou a chave errada do Backblaze'; fi
grep -q 'Backblaze recusou: chave errada' "$tmp/out" || fail 'a chave errada não chegou a ser recusada'
[[ ! -e $tmp/keys ]] || fail 'criou arquivos com a chave errada'
setup segredo || fail 'configuração'
if grep -qE 'segredo$|AGE-SECRET|BACKUP_KEY=' "$tmp/out"; then fail 'mostrou um segredo'; fi
if grep -q 'AGE-SECRET' "$tmp/config"; then fail 'enviou a chave privada ao servidor'; fi
grep -q '"fileNamePrefix":"daily/","daysFromUploadingToHiding":7' "$tmp/requests" || fail 'retenção'
if grep -q 'b2_create_key.*deleteFiles' "$tmp/requests"; then fail 'credencial que apaga'; fi
[[ $(stat -c %a "$tmp/keys" "$tmp/keys/chave-principal.txt" | xargs) == '700 600' ]] || fail 'permissões'
sed -i "s|^HEALTHCHECK_URL=.*|HEALTHCHECK_URL=http://127.0.0.1:$PORT/ping|" "$tmp/config"

echo '== primeira cópia'
if [[ -d /run/systemd/system ]]; then
  # shellcheck disable=SC2024 # quem lê o arquivo é este usuário mesmo
  sudo bash deploy/setup-backup.sh <"$tmp/config" || fail 'setup-backup.sh'
  systemctl is-enabled --quiet gastos-backup.timer || fail 'timer desligado'
  if sudo bash deploy/setup-backup.sh <<<"BACKUP_KEY=\$(id)" 2>/dev/null; then fail 'aceitou valor perigoso'; fi
else
  sed "s/=\(.*\)/='\1'/" "$tmp/config" | as_deploy tee "$COMPOSE_DIR/backup.env" >/dev/null
  backup || fail 'backup'
fi
[[ -s $(newest) ]] || fail 'nenhuma cópia em daily/'
grep -q '^/ping gastos-' "$tmp/requests" || fail 'não avisou o Healthchecks'
if grep -qE '^grava (GET|HEAD|POST|DELETE)' "$tmp/requests"; then fail 'usou mais do que gravar'; fi
[[ $(head -c 21 "$(newest)") == age-encryption.org/v1 ]] || fail 'a cópia não está criptografada'

echo '== só a chave certa abre'
age-keygen -o "$tmp/other" 2>/dev/null
if age -d -i "$tmp/other" "$(newest)" >/dev/null 2>&1; then fail 'outra chave abriu a cópia'; fi
age -d -i "$tmp/keys/chave-principal.txt" "$(newest)" >"$tmp/dump" || fail 'a chave principal não abre'

echo '== teste mensal'
BACKUP_TEST_CONFIG=$(<"$tmp/keys/segredo-do-github.txt") deploy/test-restore.sh >"$tmp/out" 2>&1 || fail 'teste mensal'
cat "$tmp/out"

echo '== limpeza diária, só depois do backup do dia (BE-151)'
sql "INSERT INTO signup_invites (code_hash, expires_at) VALUES ('\\x01', now() - interval '91 days')"
old_invites() { sql "SELECT count(*) FROM signup_invites WHERE code_hash = '\\x01'"; }
cleanup() { as_deploy "$COMPOSE_DIR/cleanup.sh" "$@" >"$tmp/out" 2>&1; }
cleanup --dry-run || fail 'cleanup.sh --dry-run'
grep -q '^Apagaria: .*signup_invites: 1' "$tmp/out" || fail 'contagem da limpeza'
as_deploy touch -d '1 day ago' /srv/gastos/backup/last-ok
cleanup || fail 'cleanup.sh sem o backup do dia'
[[ $(old_invites) == 1 ]] || fail 'apagou sem o backup do dia'
as_deploy touch /srv/gastos/backup/last-ok
if [[ -d /run/systemd/system ]]; then
  # shellcheck disable=SC2024 # quem grava a saída é este usuário mesmo
  sudo bash deploy/setup-cleanup.sh >"$tmp/out" 2>&1 || fail 'setup-cleanup.sh'
  systemctl is-enabled --quiet gastos-cleanup.timer || fail 'timer da limpeza desligado'
  sudo systemctl start gastos-cleanup.service || fail 'limpeza pelo systemd'
else
  cleanup || fail 'cleanup.sh'
fi
[[ $(old_invites) == 0 ]] || fail 'não apagou o convite vencido'

echo '== conta de demonstração (BE-192)'
demo() { as_deploy "$COMPOSE_DIR/demo.sh" "$@" >"$tmp/out" 2>&1; }
demo_cycles() { sql "SELECT string_agg(c.id::text, ',' ORDER BY c.start_date) FROM cycles c JOIN workspaces w ON w.id = c.workspace_id JOIN users u ON u.id = w.created_by WHERE u.is_demo"; }
others() { sql 'SELECT md5(string_agg(u::text, $$,$$ ORDER BY id)) FROM users u WHERE NOT is_demo'; }
before=$(others)
if demo reset; then fail 'refez sem haver conta'; fi
grep -q '^ERRO: não há conta de demonstração' "$tmp/out" || fail 'mensagem sem conta de demonstração'
if demo apagar; then fail 'aceitou um comando que não existe'; fi
demo create || fail 'demo.sh create'
password=$(sed -n 's/^Senha: *//p' "$tmp/out")
[[ -n $password ]] || fail 'não mostrou a senha'
cycles=$(demo_cycles)
if [[ -d /run/systemd/system ]]; then
  # shellcheck disable=SC2024 # quem grava a saída é este usuário mesmo
  sudo bash deploy/setup-demo.sh >"$tmp/out" 2>&1 || fail 'setup-demo.sh'
  systemctl is-enabled --quiet gastos-demo.timer || fail 'timer da demonstração desligado'
  sudo systemctl start gastos-demo.service || fail 'demonstração pelo systemd'
  if sudo journalctl --no-pager -o cat | grep -F "$password" >/dev/null; then fail 'a senha apareceu no log'; fi
else
  demo reset || fail 'demo.sh reset'
fi
[[ -n $(demo_cycles) && $(demo_cycles) != "$cycles" ]] || fail 'não refez os dados'
demo password || fail 'demo.sh password'
grep -q '^Senha: ' "$tmp/out" || fail 'não mostrou a senha nova'
demo remove || fail 'demo.sh remove'
[[ -z $(demo_cycles) && $(others) == "$before" ]] || fail 'remover a demonstração'

echo '== restauração recusada'
users=$(sql 'SELECT count(*) FROM users')
hash=$(sql 'SELECT md5(string_agg(u::text, $$,$$ ORDER BY id)) FROM users u')
if restore "$tmp/dump"; then fail 'restaurou por cima de dados'; fi
grep -q 'o banco já tem' "$tmp/out" || fail 'mensagem de banco com dados'
sql 'DROP DATABASE gastos WITH (FORCE)' postgres
sql 'CREATE DATABASE gastos OWNER app_owner' postgres
size=$(stat -c %s "$tmp/dump")
: >"$tmp/empty"
echo 'isto não é uma cópia' >"$tmp/garbage"
head -c $((size * 9 / 10)) "$tmp/dump" >"$tmp/truncated"
for file in empty garbage truncated; do
  if restore "$tmp/$file"; then fail "aceitou $file"; fi
  grep -q '^ERRO: ' "$tmp/out" || fail "sem mensagem clara para $file"
  [[ $(sql "SELECT count(*) FROM pg_database WHERE datname = 'gastos_restauracao'" postgres) == 0 ]] ||
    fail "sobrou o banco de restauração de $file"
done

echo '== restauração num banco vazio'
restore "$tmp/dump" || fail 'restauração'
tail -1 "$tmp/out"
[[ $(sql 'SELECT count(*) FROM users') == "$users" ]] || fail 'usuários diferentes'
[[ $(sql 'SELECT md5(string_agg(u::text, $$,$$ ORDER BY id)) FROM users u') == "$hash" ]] || fail 'dados diferentes'
# Os papéis e o RLS voltaram: a API, que usa app_user, consegue cadastrar.
invite=$(as_deploy "$COMPOSE_DIR/invite.sh" | sed -n 's/.*#convite=//p')
status=$(curl -sk -o /dev/null -w '%{http_code}' --resolve api.tudoacertado.com.br:443:127.0.0.1 \
  -H 'Content-Type: application/json' https://api.tudoacertado.com.br/v1/auth/register \
  -d "{\"display_name\":\"Depois\",\"email\":\"depois@example.com\",\"password\":\"$(openssl rand -hex 12)\",\"invite_code\":\"$invite\"}")
[[ $status == 201 ]] || fail "cadastro depois de restaurar: $status"

echo '== avisos'
echo 999999999 | as_deploy tee /srv/gastos/backup/last-size >/dev/null
backup >/dev/null || fail 'backup menor'
grep -q '^/ping/fail .*Bem menor' "$tmp/requests" || fail 'não avisou que a cópia encolheu'
if sudo test -e /srv/gastos/backup/last-ok; then fail 'a limpeza rodaria depois de um backup suspeito'; fi
dc stop db 2>/dev/null
if backup >/dev/null 2>&1; then fail 'backup sem banco terminou bem'; fi
grep -q '^/ping/fail o backup falhou' "$tmp/requests" || fail 'não avisou a falha'
dc start db 2>/dev/null

echo '== cópias locais do deploy'
for _ in 1 2 3 4; do
  dc up -d --wait --no-deps db 2>/dev/null
  as_deploy "$COMPOSE_DIR/backup.sh" local >/dev/null || fail 'cópia local'
  sleep 1
done
[[ $(sudo find /srv/gastos/backup/local -name '*.dump' | wc -l) == 3 ]] || fail 'deviam ficar 3 cópias locais'
[[ -z $(sudo find /srv/gastos/backup -name '.tmp*') ]] || fail 'sobraram arquivos temporários'

echo 'Tudo certo.'
