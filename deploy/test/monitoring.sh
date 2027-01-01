#!/usr/bin/env bash
# Logs e avisos (BE-144), na pilha que o stack.sh deixou no ar. A parte do journal precisa de systemd,
# então só roda no CI.
# shellcheck disable=SC2024 # quem grava a saída é este usuário mesmo
set -euo pipefail
cd "$(dirname "$0")/../.."

COMPOSE_DIR=/srv/gastos/compose
PORT=9098
tmp=$(mktemp -d)
node deploy/test/s3-mock.mjs "$PORT" "$tmp/s3" >"$tmp/requests" &
mock=$!
trap 'kill "$mock"; rm -rf "$tmp"' EXIT
# Sem esperar, a primeira conferência pode rodar antes de o simulador abrir a porta.
timeout 30 bash -c "until (: </dev/tcp/127.0.0.1/$PORT) 2>/dev/null; do sleep 0.1; done" ||
  { echo 'FALHOU: o s3-mock.mjs não subiu' >&2; exit 1; }

fail() {
  echo "FALHOU: $*" >&2
  cat "$tmp/requests" "$tmp/out" >&2 || true
  exit 1
}
dc() { sudo docker compose --project-directory "$COMPOSE_DIR" "$@"; }
api() {
  curl -sk --resolve api.tudoacertado.com.br:443:127.0.0.1 -H 'Content-Type: application/json' \
    "https://api.tudoacertado.com.br$1" "${@:2}"
}
login() {
  api /v1/auth/login -o /dev/null -w '%{http_code}' -H "X-Request-Id: $1" \
    -d '{"email":"ninguem@example.com","password":"senha-que-nao-pode-aparecer"}'
}
# check <linhas do monitor.env>: roda a conferência e deixa a saída em $tmp/out
check() {
  printf "HEALTHCHECK_URL='http://127.0.0.1:%s/ping/monitor'\n%s\n" "$PORT" "$1" |
    sudo -u deploy tee "$COMPOSE_DIR/monitor.env" >/dev/null
  : >"$tmp/requests"
  sudo -u deploy "$COMPOSE_DIR/check-server.sh" >"$tmp/out" 2>&1 || fail 'check-server.sh'
}
for _ in $(seq 30); do
  if api /health -f >"$tmp/out"; then break; fi
  sleep 1
done

echo '== disco e certificado'
# O certificado interno do teste vale por 12 horas.
check $'DISK_MAX=100\nCERT_MIN_DAYS=0'
grep -q '^/ping/monitor disco em .*em dia$' "$tmp/requests" || fail 'não avisou que está tudo bem'
check $'DISK_MAX=0\nCERT_MIN_DAYS=0'
grep -qE '^/ping/monitor/fail disco em [0-9]+%; $' "$tmp/requests" || fail 'não avisou do disco'
check 'DISK_MAX=100'
grep -q '^/ping/monitor/fail certificado de app.*menos de 14 dias; certificado de api' "$tmp/requests" ||
  fail 'não avisou do certificado'
dc stop proxy 2>/dev/null
check 'DISK_MAX=100'
grep -q '^/ping/monitor/fail app.* sem certificado' "$tmp/requests" || fail 'não avisou do proxy parado'
dc up -d --wait --no-deps proxy 2>/dev/null

echo '== o log do banco não mostra os dados'
if dc exec -T db psql -U postgres -d gastos -c \
  "DO \$\$ DECLARE e text := 'segredo' || '@example.com'; BEGIN
     CREATE TEMP TABLE t (email text UNIQUE); INSERT INTO t VALUES (e); INSERT INTO t VALUES (e);
   END \$\$" >/dev/null 2>&1; then
  fail 'o banco aceitou o repetido'
fi
dc logs db >"$tmp/out" 2>&1
grep -q 'duplicate key' "$tmp/out" || fail 'o erro não chegou ao log do banco'
if grep -q 'segredo@example.com' "$tmp/out"; then fail 'o log do banco mostra o valor'; fi

if [[ ! -d /run/systemd/system ]]; then
  echo 'Sem systemd: o resto só roda no CI.'
  exit
fi

echo '== ligar (setup-monitoring.sh)'
# shellcheck disable=SC2016 # é o valor perigoso mesmo
if sudo bash deploy/setup-monitoring.sh <<<'https://x/$(id)' >"$tmp/out" 2>&1; then fail 'aceitou valor perigoso'; fi
sudo bash deploy/setup-monitoring.sh <<<"http://127.0.0.1:$PORT/ping/monitor" >"$tmp/out" 2>&1 || fail 'setup-monitoring.sh'
systemctl is-enabled --quiet gastos-monitor.timer || fail 'timer desligado'
grep -q 'MaxRetentionSec=14day' < <(systemd-analyze cat-config systemd/journald.conf) || fail 'prazo dos logs'

echo '== achar uma requisição com erro'
logs() { sudo "$COMPOSE_DIR/logs.sh" "$1" >"$tmp/out" 2>&1; }
dc stop db 2>/dev/null
[[ $(login teste-erro-1) == 500 ]] || fail 'sem o banco, o login devia dar 500'
dc up -d --wait --no-deps db 2>/dev/null
sleep 2
logs teste-erro-1 || fail 'logs.sh'
grep -q 'erro não tratado' "$tmp/out" || fail 'sem o erro'
grep -qE '^    \| +at ' "$tmp/out" || fail 'sem a pilha'
if grep -qE 'senha-que|ninguem@' "$tmp/out"; then fail 'o log mostra dados da requisição'; fi

echo '== erro do app'
[[ $(api /v1/client-errors -o /dev/null -w '%{http_code}' \
  -d '{"message":"falhou\n{\"msg\":\"falsa\"}","request_id":"teste-app-1"}') == 204 ]] || fail 'client-errors'
sleep 1
logs teste-app-1 || fail 'logs.sh com o request_id do app'
grep -q 'erro no app' "$tmp/out" || fail 'sem o erro do app'
if grep -q '^{\\*"msg' "$tmp/out"; then fail 'quebra de linha virou uma entrada falsa'; fi
if logs nao-existe-1; then fail 'achou o que não existe'; fi
if logs 'a b'; then fail 'aceitou um id inválido'; fi

echo '== o log continua depois de trocar o contêiner'
dc up -d --wait --no-deps --force-recreate api 2>/dev/null
logs teste-erro-1 || fail 'o log se perdeu na troca'

echo 'Tudo certo.'
