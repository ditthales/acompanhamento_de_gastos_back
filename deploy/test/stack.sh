#!/usr/bin/env bash
# Sobe a produção inteira (BE-141) numa máquina descartável, como o CI, com certificado interno do
# Caddy. Precisa de sudo e cria /srv/gastos: não rode no seu computador nem no servidor.
set -euo pipefail
cd "$(dirname "$0")/../.."

SHA=$(git rev-parse HEAD)
COMPOSE_DIR=/srv/gastos/compose
[[ ! -e /srv/gastos ]] || { echo '/srv/gastos já existe: nada foi feito' >&2; exit 1; }
tmp=$(mktemp -d)

fail() {
  echo "FALHOU: $*" >&2
  dc logs --tail 40 >&2 || true
  exit 1
}
dc() { sudo docker compose --project-directory "$COMPOSE_DIR" "$@"; }
secret() { sudo grep "^$1=" "$COMPOSE_DIR/.env" | cut -d= -f2-; }
web() {
  curl -s --cacert "$tmp/ca.crt" --resolve '*:443:127.0.0.1' --resolve '*:80:127.0.0.1' "$@"
}

echo '== arquivos'
docker compose -f deploy/compose.yml --env-file deploy/.env.example config -q
for file in deploy/compose.yml deploy/caddy/Caddyfile; do
  if grep -qE ':latest' "$file"; then fail "$file usa latest"; fi
done

echo '== instalar'
# O mesmo que o setup-server.sh deixa pronto.
id deploy >/dev/null 2>&1 || sudo useradd --create-home deploy
sudo usermod -aG docker deploy
sudo install -d -m 755 -o deploy -g deploy /srv/gastos /srv/gastos/app
sudo install -d -m 750 -o deploy -g deploy "$COMPOSE_DIR"
echo 'CADDY_GLOBAL_OPTIONS=local_certs' | sudo -u deploy tee "$COMPOSE_DIR/.env" >/dev/null
# Alguns runners do GitHub já usam a 443 em outro endereço local.
echo 'PROXY_BIND=127.0.0.1:' | sudo -u deploy tee -a "$COMPOSE_DIR/.env" >/dev/null
# O provedor de e-mail de mentira, no endereço por onde os contêineres veem esta máquina.
gateway=$(sudo docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
node deploy/test/smtp-mock.mjs 2525 >"$tmp/mail" &
trap 'kill %1' EXIT
echo "SMTP_URL=smtp://resend:teste@$gateway:2525?tls=off" | sudo -u deploy tee -a "$COMPOSE_DIR/.env" >/dev/null
# Sem systemd não há journal: só fora do CI.
if [[ ! -d /run/systemd/system ]]; then
  echo 'LOG_DRIVER=json-file' | sudo -u deploy tee -a "$COMPOSE_DIR/.env" >/dev/null
fi
sudo bash deploy/install.sh "$SHA" || {
  sudo ss -ltnp '( sport = :80 or sport = :443 )' >&2
  fail 'instalação'
}
[[ $(sudo stat -c '%a %U' "$COMPOSE_DIR/.env") == '600 deploy' ]] || fail 'modo do .env'
sudo cp "$COMPOSE_DIR/caddy-data/caddy/pki/authorities/local/root.crt" "$tmp/ca.crt"
sudo chmod 644 "$tmp/ca.crt"

echo '== HTTPS'
api=https://api.tudoacertado.com.br
app=https://app.tudoacertado.com.br
web -f "$api/health" || fail '/health'
echo
[[ $(web -o /dev/null -w '%{http_code} %{redirect_url}' http://api.tudoacertado.com.br/health) == "308 $api/health" ]] ||
  fail 'http não redireciona'
grep -q 'Tudo Acertado' < <(web "$app/") || fail 'página do app'
grep -q 'Tudo Acertado' < <(web "$app/uma/rota") || fail 'rota do app sem index.html'
[[ $(web -o /dev/null -w '%{http_code}' "$app/assets/nao-existe.js") == 404 ]] || fail 'asset inexistente'
[[ $(web -o /dev/null -w '%{http_code}' "$api/docs") == 404 ]] || fail 'documentação aberta em produção'

echo '== sessão pelo navegador'
json=(-H 'Content-Type: application/json' -H "Origin: $app")
email="teste-$RANDOM@example.com"
password=$(openssl rand -hex 12)
[[ $(web "$api/v1/auth/registration") == '{"mode":"invite"}' ]] || fail 'modo do cadastro'
register() {
  web "${json[@]}" -c "$tmp/jar" -o "$tmp/register" -w '%{http_code}' "$api/v1/auth/register" \
    -d "{\"display_name\":\"Teste\",\"email\":\"$email\",\"password\":\"$password\",\"invite_code\":\"$1\"}"
}
[[ $(register '') == 403 ]] || fail 'cadastro sem convite'
if sudo -u deploy "$COMPOSE_DIR/invite.sh" 'não é e-mail' >/dev/null 2>&1; then fail 'convite para e-mail inválido'; fi
invite=$(sudo -u deploy "$COMPOSE_DIR/invite.sh" "$email" | sed -n "s|^$app/cadastro#convite=||p")
[[ -n $invite ]] || fail 'invite.sh não mostrou o link'
[[ $(register "$invite") == 201 ]] || fail 'cadastro com convite'
[[ $(register "$invite") == 403 ]] || fail 'convite usado duas vezes'
web -f "${json[@]}" -c "$tmp/jar" -D "$tmp/headers" -o /dev/null "$api/v1/auth/login" \
  -d "{\"email\":\"$email\",\"password\":\"$password\"}" || fail 'login'
cookie=$(grep -i '^set-cookie: refresh_token' "$tmp/headers")
for part in 'Domain=tudoacertado.com.br' HttpOnly Secure 'SameSite=Strict'; do
  grep -qi "$part" <<<"$cookie" || fail "cookie sem $part"
done
grep -qi "^access-control-allow-origin: $app" "$tmp/headers" || fail 'CORS'
web -f "${json[@]}" -H 'X-Requested-With: fetch' -b "$tmp/jar" -X POST -o /dev/null \
  -d '{}' "$api/v1/auth/refresh" || fail 'renovação da sessão'

echo '== excluir a conta e desfazer'
login_as() {
  web "${json[@]}" -o "$tmp/login" -w '%{http_code}' "$api/v1/auth/login" \
    -d "{\"email\":\"$email\",\"password\":\"$password\"}"
}
[[ $(login_as) == 200 ]] || fail 'login antes de excluir'
token=$(sed 's/.*"access_token":"\([^"]*\)".*/\1/' "$tmp/login")
web -f "${json[@]}" -H "Authorization: Bearer $token" -X DELETE "$api/v1/me" \
  -d "{\"password\":\"$password\"}" || fail 'excluir a conta'
[[ $(login_as) == 401 ]] || fail 'conta excluída ainda entra'
sudo -u deploy "$COMPOSE_DIR/restore-user.sh" "$email" || fail 'restore-user.sh'
[[ $(login_as) == 200 ]] || fail 'conta restaurada não entra'
if sudo -u deploy "$COMPOSE_DIR/restore-user.sh" "$email" 2>/dev/null; then fail 'restaurou quem não foi excluído'; fi

echo '== envio de e-mail'
sudo -u deploy "$COMPOSE_DIR/send-test-email.sh" "$email" || fail 'send-test-email.sh'
for _ in $(seq 20); do
  if grep -q "para <$email>" "$tmp/mail"; then break; fi
  sleep 1
done
grep -q "^de resend:teste para <$email>" "$tmp/mail" || fail 'o e-mail não chegou ao provedor'
grep -q '^From: Tudo Acertado <nao-responda@tudoacertado.com.br>' "$tmp/mail" || fail 'remetente'
env_before=$(sudo cat "$COMPOSE_DIR/.env")
if sudo bash deploy/setup-email.sh <<<'senha errada' >/dev/null 2>&1; then fail 'aceitou uma chave inválida'; fi
[[ $(sudo cat "$COMPOSE_DIR/.env") == "$env_before" ]] || fail 'chave inválida mudou o .env'
# shellcheck disable=SC2024 # quem grava a saída é este usuário mesmo
sudo bash deploy/setup-email.sh <<<'re_teste_123' >"$tmp/out" 2>&1 || fail 'setup-email.sh'
if grep -q re_teste "$tmp/out"; then fail 'mostrou a chave'; fi
[[ $(secret SMTP_URL) == smtp://resend:re_teste_123@smtp.resend.com:587 ]] || fail 'SMTP_URL'
[[ $(sudo stat -c '%a %U' "$COMPOSE_DIR/.env") == '600 deploy' ]] || fail 'modo do .env depois da chave'

echo '== notificações (BE-200)'
push_status() { web -H "Authorization: Bearer $token" "$api/v1/me/push"; }
[[ $(push_status) == *'"enabled":false'* ]] || fail 'notificações ligadas sem chaves'
# shellcheck disable=SC2024 # quem grava a saída é este usuário mesmo
sudo bash "$COMPOSE_DIR/setup-push.sh" >"$tmp/out" 2>&1 || fail 'setup-push.sh'
if grep -qF "$(secret VAPID_PRIVATE_KEY)" "$tmp/out"; then fail 'mostrou a chave privada'; fi
[[ $(sudo stat -c '%a %U' "$COMPOSE_DIR/.env") == '600 deploy' ]] || fail 'modo do .env depois das chaves'
env_before=$(sudo cat "$COMPOSE_DIR/.env")
sudo bash "$COMPOSE_DIR/setup-push.sh" >/dev/null || fail 'setup-push.sh de novo'
[[ $(sudo cat "$COMPOSE_DIR/.env") == "$env_before" ]] || fail 'trocou as chaves'
sudo -u deploy docker compose --project-directory "$COMPOSE_DIR" up -d --no-deps --wait api >/dev/null 2>&1 ||
  fail 'a API não subiu com as chaves'
[[ $(push_status) == *"$(secret VAPID_PUBLIC_KEY)"* ]] || fail 'chave pública das notificações'

echo '== X-Forwarded-For forjado não escapa do limite por IP'
last=
for i in $(seq 12); do
  last=$(web "${json[@]}" -H "X-Forwarded-For: 198.51.100.$i" -o /dev/null -w '%{http_code}' \
    "$api/v1/auth/login" -d "{\"email\":\"x$i@example.com\",\"password\":\"senha-errada\"}")
done
[[ $last == 429 ]] || fail "o limite não valeu: $last"

echo '== isolamento'
published=$(sudo docker ps --filter label=com.docker.compose.project=gastos --format '{{.Names}} {{.Ports}}' |
  grep -e '->' | cut -d' ' -f1 | xargs)
[[ $published == gastos-proxy-1 ]] || fail "portas publicadas por: $published"
for service in proxy api db; do
  [[ $(dc exec -T "$service" id -u) != 0 ]] || fail "$service roda como root"
done
if dc exec -T api touch /app/x 2>/dev/null; then fail 'a API escreve no próprio disco'; fi
api_env=$(dc exec -T api env)
for name in APP_OWNER_PASSWORD POSTGRES_PASSWORD; do
  value=$(secret "$name")
  [[ -n $value ]] || fail "$name vazia"
  if grep -qF "$value" <<<"$api_env"; then fail "a API recebe $name"; fi
done
image=$(sudo docker image inspect "ghcr.io/ditthales/acompanhamento_de_gastos_back:$SHA")
for name in APP_USER_PASSWORD APP_OWNER_PASSWORD POSTGRES_PASSWORD JWT_SECRET SMTP_URL; do
  if grep -qF "$(secret "$name")" <<<"$image"; then fail "$name na imagem"; fi
done
for role in app_owner app_user; do
  if dc exec -T -e PGPASSWORD="${role}_dev" db psql -h db -U "$role" -d gastos -c 'SELECT 1' >/dev/null 2>&1; then
    fail "$role aceita a senha de desenvolvimento"
  fi
done

echo '== migração que falta a variável não roda'
if dc run --rm --no-deps -T -e MIGRATION_DATABASE_URL= migrate >/dev/null 2>&1; then
  fail 'o migrate rodou sem MIGRATION_DATABASE_URL'
fi

echo '== instalar de novo mantém segredos e dados'
before=$(sudo sort "$COMPOSE_DIR/.env")
sudo bash deploy/install.sh "$SHA" >/dev/null
[[ $(sudo sort "$COMPOSE_DIR/.env") == "$before" ]] || fail 'o .env mudou'
users=$(dc exec -T db psql -U postgres -d gastos -Atc 'SELECT count(*) FROM users')
[[ $users == 1 ]] || fail "usuários depois de reinstalar: $users"

echo '== deploys (BE-142)'
image=ghcr.io/ditthales/acompanhamento_de_gastos_back
# release <sha> <linhas do Dockerfile>: uma versão nova, a partir da que está no ar.
release() {
  printf 'FROM %s:%s\nENV GIT_SHA=%s\n%s\n' "$image" "$SHA" "$1" "$2" |
    sudo docker build -q -t "$image:$1" - >/dev/null
}
# Como o GitHub chama: o pedido do cliente chega em SSH_ORIGINAL_COMMAND.
remote() { sudo -u deploy env SSH_ORIGINAL_COMMAND="$1" "$COMPOSE_DIR/deploy.sh" </dev/null; }
version() { web "$api/health" | sed 's/.*+\([0-9a-f]*\)".*/\1/'; }
api_id() { sudo docker inspect -f '{{.Id}}' gastos-api-1; }
sha_of() { printf "$1%.0s" $(seq 40); }
# migration <sql> <nome>
# shellcheck disable=SC2016 # o $f é da imagem, não daqui
migration() {
  printf 'USER root\nRUN f=migrations/%s.sql && echo "-- Up Migration" >$f && echo "%s" >>$f && echo "-- Down Migration" >>$f\nUSER node\n' \
    "$2" "$1"
}
good=$(sha_of a) broken=$(sha_of b) bad_migration=$(sha_of c) unhealthy=$(sha_of d)
[[ $(version) == "${SHA:0:12}" ]] || fail 'a versão instalada não aparece no /health'

echo '-- pedidos que não são um deploy'
for request in '' 'bash -i' 'deploy abc' "deploy $SHA; id" "deploy $good
id"; do
  if [[ -n $request ]] && remote "$request" >/dev/null 2>&1; then fail "aceitou: $request"; fi
done
if remote "deploy $(sha_of e)" >/dev/null 2>&1; then fail 'publicou uma imagem que não existe'; fi

echo '-- versão nova, com migração'
release "$good" "$(migration 'CREATE TABLE teste_deploy (id int);' 900_teste)
USER root
RUN echo exit >deploy/novo.sh && sed -i 's/^FILES=(/&novo.sh /' deploy/deploy.sh
USER node"
remote "deploy $good" || fail 'versão boa'
[[ $(version) == "${good:0:12}" ]] || fail 'a versão nova não está no ar'
sudo test -x "$COMPOSE_DIR/novo.sh" || fail 'o arquivo novo da versão não chegou ao servidor (BE-153)'

echo '-- migração que falha: a API nem reinicia'
id_before=$(api_id)
release "$bad_migration" "$(migration 'SELECT 1/0;' 901_teste)"
if remote "deploy $bad_migration" >"$tmp/out" 2>&1; then fail 'aceitou migração que falha'; fi
[[ $(api_id) == "$id_before" && $(version) == "${good:0:12}" ]] || fail 'a migração derrubou a API'

echo '-- versão que não sobe: volta sozinha em menos de 2 minutos'
release "$broken" 'CMD ["false"]'
started=$SECONDS
if remote "deploy $broken" >"$tmp/out" 2>&1; then fail 'aceitou versão que não sobe'; fi
[[ $(version) == "${good:0:12}" ]] || { cat "$tmp/out"; fail 'não voltou para a anterior'; }
echo "voltou em $((SECONDS - started)) s"
((SECONDS - started < 120)) || fail 'demorou para voltar'
[[ $(secret API_TAG) == "$good" ]] || fail 'o .env ficou com a versão quebrada'

echo '-- configuração do proxy inválida: volta'
release "$unhealthy" "USER root
RUN echo 'isto não é um Caddyfile {' > deploy/caddy/Caddyfile
USER node"
if remote "deploy $unhealthy" >"$tmp/out" 2>&1; then fail 'aceitou Caddyfile inválido'; fi
[[ $(version) == "${good:0:12}" ]] || { cat "$tmp/out"; fail 'não voltou do Caddyfile inválido'; }

echo '-- republicar a anterior, com o banco já à frente'
remote "deploy $SHA" >"$tmp/out" 2>&1 || { cat "$tmp/out"; fail 'republicar'; }
[[ $(version) == "${SHA:0:12}" ]] || fail 'a versão anterior não voltou'

echo '== publicar o app (BE-154)'
# build <sha> [comando]: um build de mentira, com um arquivo comum a todas as versões e um só dela.
build() {
  rm -rf "$tmp/dist"
  mkdir -p "$tmp/dist/assets"
  echo "<title>Tudo Acertado</title>$1" >"$tmp/dist/index.html"
  echo "{\"version\":\"$1\"}" >"$tmp/dist/version.json"
  echo comum >"$tmp/dist/assets/comum.js"
  echo "$1" >"$tmp/dist/assets/index-${1:0:4}.js"
  if [[ -n ${2:-} ]]; then (cd "$tmp/dist" && eval "$2"); fi
}
app_remote() {
  tar cz -C "$tmp/dist" . | sudo -u deploy env SSH_ORIGINAL_COMMAND="$1" "$COMPOSE_DIR/publish-front.sh"
}
publish() { build "$1" "${2:-}" && app_remote "publish $1"; }
app_version() { web -f "$app/version.json" | grep -o '[0-9a-f]\{40\}'; }
asset_status() { web -o /dev/null -w '%{http_code}' "$app/assets/$1"; }

for n in 1 2 3 4 5; do
  publish "$(sha_of $n)" || fail "publicar a versão $n"
  [[ $(app_version) == "$(sha_of $n)" ]] || fail "a versão $n do app não está no ar"
done

echo '-- quem está com uma das 3 versões anteriores aberta ainda acha os arquivos dela'
for n in 2 3 4 5; do
  [[ $(asset_status "index-$n$n$n$n.js") == 200 ]] || fail "arquivos da versão $n"
done
[[ $(asset_status index-1111.js) == 404 ]] || fail 'a versão mais antiga não foi apagada'
[[ $(asset_status comum.js) == 200 ]] || fail 'apagou um arquivo ainda em uso'

echo '-- rotas, cache e cabeçalhos'
web -D "$tmp/headers" -o "$tmp/page" "$app/ciclos/x"
grep -q 5555 "$tmp/page" || fail 'rota do app sem index.html'
for header in 'cache-control: no-cache' "content-security-policy: default-src 'self'; .*frame-ancestors 'none'" \
  'x-content-type-options: nosniff' 'referrer-policy: no-referrer' 'x-robots-tag: noindex' 'strict-transport-security: '; do
  grep -qi "^$header" "$tmp/headers" || fail "sem o cabeçalho $header"
done
grep -qi 'immutable' < <(web -D - -o /dev/null "$app/assets/comum.js") || fail 'asset sem cache longo'

echo '-- voltar para uma versão anterior'
publish "$(sha_of 3)" || fail 'voltar'
[[ $(app_version) == "$(sha_of 3)" ]] || fail 'a versão anterior não voltou'

echo '-- pacotes recusados não mudam nada'
six=$(sha_of 6)
for change in 'rm version.json' 'rm index.html' 'echo "{}" >version.json' \
  'ln -s /srv/gastos/compose atalho' 'ln index.html copia.html && ln -sf /etc/passwd index.html'; do
  if publish "$six" "$change" >/dev/null 2>&1; then fail "aceitou um pacote com: $change"; fi
done
if echo lixo | sudo -u deploy env SSH_ORIGINAL_COMMAND="publish $six" "$COMPOSE_DIR/publish-front.sh" >/dev/null 2>&1; then
  fail 'aceitou um pacote que não é tar'
fi
build "$six"
for request in '' 'publish abc' "publish $six; id" "deploy $six" 'bash -i'; do
  if [[ -n $request ]] && app_remote "$request" >/dev/null 2>&1; then fail "aceitou: $request"; fi
done

echo '-- o proxy não mostra a versão nova: o link volta'
# Sem o Compose, que ao ligar confere também o `migrate`, já terminado.
sudo docker stop gastos-proxy-1 >/dev/null
if publish "$six" >"$tmp/out" 2>&1; then fail 'aceitou sem o proxy responder'; fi
sudo docker start gastos-proxy-1 >/dev/null
for _ in $(seq 20); do
  if app_version >/dev/null; then break; fi
  sleep 1
done
[[ $(app_version) == "$(sha_of 3)" ]] || { cat "$tmp/out"; fail 'o app não ficou na versão anterior'; }
sudo test ! -e "/srv/gastos/app/releases/$six" || fail 'a versão recusada ficou guardada'
[[ -z $(sudo find /srv/gastos/app -name '.tmp.*') ]] || fail 'sobrou pasta temporária'

rm -rf "$tmp"
echo 'Tudo certo.'
