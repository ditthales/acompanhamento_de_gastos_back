# Produção

Back e front ficam numa VPS da Hostinger: 1 vCPU, 4 GB de memória, 50 GB de disco, AlmaLinux 9 sem
painel. Nada de segredo entra neste repositório.

## 1. Preparar o servidor (BE-140)

Nos comandos, `IP` é o endereço da VPS e `~/.ssh/tudoacertado` é a chave privada, que nunca sai do seu
computador. Rode todos **no seu computador**, na pasta onde está o `setup-server.sh`.

1. **Contratar a VPS** com AlmaLinux 9 "SO simples" e cadastrar a chave pública no painel.
2. **DNS** (Registro.br, modo avançado): registros `A` de `app` e `api` apontando para o `IP`.
3. **Configurar**, ainda como root:

   ```sh
   ssh -i ~/.ssh/tudoacertado root@IP 'bash -s' < setup-server.sh
   ```

4. **Reiniciar**. A imagem da Hostinger vem com o SELinux desligado, e religar pede etiquetar o disco
   neste reinício, que demora alguns minutos e pode reiniciar a máquina duas vezes:

   ```sh
   ssh -i ~/.ssh/tudoacertado root@IP reboot
   ```

5. **Testar o `admin`** sem fechar o acesso do root:

   ```sh
   ssh -i ~/.ssh/tudoacertado admin@IP 'sudo whoami'
   ```

   Precisa responder `root`. Se não responder, pare aqui: o root ainda entra.

6. **Fechar o SSH** para root e senha, e ligar o SELinux:

   ```sh
   ssh -i ~/.ssh/tudoacertado admin@IP 'sudo bash -s -- --lock-ssh' < setup-server.sh
   ```

   O script só aceita esta opção vinda do `admin`, para ninguém se trancar para fora.

O script pode rodar de novo: termina com `nada mudou` quando está tudo certo.

### O que fica no servidor

| Item         | Como fica                                                                             |
| ------------ | ------------------------------------------------------------------------------------- |
| `admin`      | Administra o servidor: só por chave, `sudo` sem senha                                 |
| `deploy`     | Dono de `/srv/gastos`, no grupo `docker`, sem `sudo` nem senha. Ganha chave na BE-142 |
| SSH          | Só chave; root recusado de fora; `fail2ban` bloqueia por 1 h depois de 5 falhas       |
| Firewall     | Abertas: 80, 443 e a porta do SSH (TCP)                                               |
| Atualizações | `dnf-automatic` instala as correções de segurança do AlmaLinux                        |
| Docker       | Repositório oficial, logs de até 5 arquivos de 10 MB por contêiner                    |
| Swap, fuso   | 2 GB; `America/Sao_Paulo`                                                             |

### Cuidados

- O Docker publica portas por fora do `firewalld`: só o proxy pode ter `ports:` no Compose.
- Com o SELinux ligado, pasta do servidor montada em contêiner precisa de `:z` ou `:Z`.
- O grupo `docker` equivale a root. Por isso a chave de deploy só vai aceitar um comando fixo (BE-142).
- O `dnf-automatic` não reinicia o servidor nem atualiza o Docker, cujo repositório não marca quais
  versões são de segurança. De vez em quando: `sudo dnf upgrade` e `sudo reboot`.

### Perdi o acesso

Abra o console da VPS no painel da Hostinger. Ele entra como root por um endereço local da máquina
(`169.254.0.1`), que o script mantém liberado. Para voltar a aceitar root de fora, apague
`/etc/ssh/sshd_config.d/00-gastos.conf` e rode `systemctl reload sshd`.

## 2. Subir a API, o banco e o HTTPS (BE-141)

| Serviço   | O que faz                                                         | Exposto  |
| --------- | ----------------------------------------------------------------- | -------- |
| `proxy`   | Caddy: HTTPS automático, arquivos do front e repasse para a API   | 80 e 443 |
| `api`     | A API, com o papel `app_user`                                     | não      |
| `db`      | PostgreSQL 16, numa rede sem saída para a internet                | não      |
| `migrate` | Roda as migrações com o papel `app_owner` e termina, antes da API | não      |

A primeira subida é manual e monta a imagem no servidor. Antes, `app` e `api` precisam apontar para o
`IP` no DNS, senão o certificado não sai. No seu computador, na raiz do repositório, com o commit a
publicar:

```sh
SHA=$(git rev-parse HEAD)
git archive --format=tar.gz -o ~/gastos.tar.gz "$SHA"
ssh -i ~/.ssh/tudoacertado admin@IP 'rm -rf ~/gastos && mkdir ~/gastos && tar xz -C ~/gastos' < ~/gastos.tar.gz
ssh -i ~/.ssh/tudoacertado admin@IP "sudo bash ~/gastos/deploy/install.sh $SHA"
```

Pode rodar de novo com outro commit: os segredos e os dados ficam.

### Segredos

Ficam só em `/srv/gastos/compose/.env`, modo `600`, criados no servidor pelo `init-secrets.sh`. Nunca
vão para conversa, issue ou repositório. As variáveis estão em [`.env.example`](.env.example).

As senhas do banco só valem na criação dele: trocar no `.env` depois não muda o banco. Para trocar,
rode `ALTER ROLE ... PASSWORD` no banco e depois edite o `.env`.

### No dia a dia

Como `admin`:

```sh
sudo -u deploy docker compose --project-directory /srv/gastos/compose ps
sudo -u deploy docker compose --project-directory /srv/gastos/compose logs --tail 100 api
```

**Nunca** use `docker compose down -v`: o `-v` apaga o banco.

## 3. Deploy automático (BE-142)

Cada merge na `main` publica a API sozinho, depois que o CI passa
([`deploy.yml`](../.github/workflows/deploy.yml)):

1. O GitHub gera a imagem, com o commit como nome, e envia para o GHCR (público, como o repositório).
2. Chama o `deploy.sh` no servidor por SSH, só com o commit e um token que vale durante o job.
3. O `deploy.sh` baixa a imagem, copia dela a configuração da versão, faz o backup (BE-143), roda as
   migrações, troca a API e confere o `/health`.

| O que falha                    | O que acontece                                         |
| ------------------------------ | ------------------------------------------------------ |
| Backup ou migração             | A API que estava no ar nem reinicia                    |
| A versão nova não sobe em 60 s | Volta sozinha para a anterior, com a configuração dela |
| Qualquer um dos dois           | O job do GitHub fica vermelho                          |

**Migração precisa funcionar com a API anterior**: acrescentar primeiro, remover num deploy depois. A
volta não desfaz migração.

**Publicar uma versão antiga:** GitHub → Actions → Deploy → Run workflow, com os 40 caracteres do
commit. Só aceita commit que já esteve na `main`. O servidor guarda as 5 últimas imagens.

**Ver a versão no ar:** `https://api.tudoacertado.com.br/health`.

### Configurar a chave (uma vez)

No seu computador:

```sh
ssh-keygen -t ed25519 -N '' -C github-actions -f ~/.ssh/tudoacertado_deploy
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo bash ~/gastos/deploy/set-deploy-key.sh' < ~/.ssh/tudoacertado_deploy.pub
```

Essa chave não tem senha porque quem usa é o GitHub. Ela só consegue chamar o `deploy.sh`: não abre
terminal nem túnel. Para trocar, repita os dois comandos e atualize o segredo.

Em Settings → Secrets and variables → Actions, no repositório do back:

| Segredo              | Valor                                         |
| -------------------- | --------------------------------------------- |
| `DEPLOY_SSH_KEY`     | O conteúdo de `~/.ssh/tudoacertado_deploy`    |
| `DEPLOY_HOST`        | O `IP`                                        |
| `DEPLOY_PORT`        | `22`                                          |
| `DEPLOY_KNOWN_HOSTS` | A saída de `ssh-keygen -F IP \| grep -v '^#'` |

### Publicar o app (BE-154)

O repositório do front tem o próprio workflow e a própria chave, que só chama o `publish-front.sh`. Ele
recebe o build, guarda em `/srv/gastos/app/releases/<commit>`, troca o link `current` de uma vez e
confere o `version.json` pelo proxy. Se não aparecer a versão nova, o link volta.

- Ficam guardadas a versão no ar e as 3 anteriores. Os arquivos de `assets/` de todas elas continuam
  disponíveis, para quem está com o app aberto durante a publicação.
- Mudou o contrato da API? Publique o back antes.
- Voltar uma versão: no repositório do front, Actions → Deploy → Run workflow, com o commit.

Para configurar a chave (uma vez), no seu computador:

```sh
ssh-keygen -t ed25519 -N '' -C github-actions-front -f ~/.ssh/tudoacertado_front
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo bash ~/gastos/deploy/set-deploy-key.sh app' < ~/.ssh/tudoacertado_front.pub
```

Os segredos são os mesmos quatro da tabela acima, cadastrados no repositório do front, com
`DEPLOY_SSH_KEY` sendo o conteúdo de `~/.ssh/tudoacertado_front`.

## 4. Backup (BE-143)

Todo dia às 3h30 o servidor gera uma cópia do banco, criptografa com o `age` e envia ao Backblaze B2.
Ficam 7 diárias, 4 semanais (domingo) e 12 mensais (dia 1º). Depois do prazo, cada uma ainda fica 30
dias escondida antes de ser apagada.

- O servidor só tem a chave pública e uma credencial que só grava. Quem o invadir não lê nem apaga as
  cópias.
- Se o backup falhar, não rodar ou sair com menos da metade do tamanho anterior, o Healthchecks manda
  e-mail.
- Todo dia 2, o GitHub restaura a cópia mais recente num banco temporário
  ([`restore-test.yml`](../.github/workflows/restore-test.yml)). Se falhar, o GitHub manda e-mail.
- Antes de cada deploy, o servidor guarda uma cópia local em `/srv/gastos/backup/local` (as 3
  últimas), para o caso de uma migração estragar dados.

### Ligar (uma vez)

1. Criar conta no Backblaze B2 e no Healthchecks.io.
2. No Healthchecks, criar um _check_ com período de 1 dia e tolerância de 2 horas, e copiar a Ping URL.
3. No Backblaze, em Application Keys, gerar a Master Application Key.
4. No seu computador, com a versão nova já publicada no servidor (`install.sh` ou deploy):

   ```sh
   brew install age
   node deploy/backup-setup.mjs admin@IP ~/.ssh/tudoacertado
   ```

   O script cria o bucket, as credenciais e as chaves, configura o servidor e faz a primeira cópia.

5. Guardar `~/tudoacertado-backup/chave-principal.txt` em **dois lugares fora do servidor**. Sem ela,
   nenhuma cópia abre.
6. Criar no GitHub o segredo `BACKUP_TEST_CONFIG`, com o conteúdo de `segredo-do-github.txt`, e apagar
   os outros arquivos da pasta.

### Restaurar numa VPS nova

1. Siga as seções 1 e 2, com o mesmo commit que estava no ar, se souber.
2. No Backblaze, em Browse Files, baixe a cópia mais recente de `daily/`.
3. No seu computador:

   ```sh
   age -d -i chave-principal.txt gastos-DATA.dump.age |
     ssh -i ~/.ssh/tudoacertado admin@IP 'sudo -u deploy /srv/gastos/compose/restore.sh'
   ```

4. Refaça as seções 3 e 4 para a VPS nova.

Medido em 23/12/2026, no servidor de produção: a restauração levou 7 s, com o banco quase vazio (cópia
de cerca de 150 KB).

O `restore.sh` recusa um banco que já tem usuários e só troca o banco se a cópia entrar inteira. Para
voltar uma cópia por cima de dados, primeiro guarde o que existe e depois apague o banco à mão.

## 5. Monitoramento e logs (BE-144)

| O que pode acontecer                        | Quem avisa, por e-mail                               |
| ------------------------------------------- | ---------------------------------------------------- |
| API ou app fora do ar                       | UptimeRobot, que confere de fora a cada 5 minutos    |
| Disco acima de 80%                          | Healthchecks: o servidor confere de hora em hora     |
| Certificado com menos de 14 dias ou ausente | Healthchecks, na mesma conferência                   |
| O servidor parou de conferir                | Healthchecks, quando a conferência não chega na hora |
| Limpeza diária falhou                       | Healthchecks, na conferência de hora em hora         |
| Backup falhou ou não rodou                  | Healthchecks (seção 4)                               |

### Achar um erro

Toda resposta da API traz o cabeçalho `X-Request-Id`, e todo corpo de erro traz o mesmo valor em
`request_id`. No seu computador:

```sh
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo /srv/gastos/compose/logs.sh REQUEST_ID'
```

Mostra a requisição, o erro com a pilha e, se o app avisou, o erro que apareceu no navegador. Os logs
ficam 14 dias e não têm valores, descrições, e-mails nem senhas.

Para ver só os erros da última hora, do mais antigo para o mais novo:

```sh
ssh -i ~/.ssh/tudoacertado admin@IP "sudo journalctl -t gastos-api --since '1 hour ago' -o cat | grep -E '\"level\":(40|50|60)'"
```

### Ligar (uma vez)

1. No Healthchecks, criar um _check_ com período de 1 hora e tolerância de 1 hora, e copiar a Ping URL.
2. Com a versão nova já publicada no servidor:

   ```sh
   ssh -i ~/.ssh/tudoacertado admin@IP 'sudo bash ~/gastos/deploy/setup-monitoring.sh' <<< 'PING_URL'
   ```

3. Criar conta no UptimeRobot e um monitor HTTP(s), a cada 5 minutos, com aviso por e-mail, para
   `https://api.tudoacertado.com.br/health`. Quando o front estiver no ar, outro para
   `https://app.tudoacertado.com.br`.
4. Conferir: parar a API, esperar o e-mail e ligar de novo.

   ```sh
   ssh -i ~/.ssh/tudoacertado admin@IP 'sudo docker stop gastos-api-1'
   ssh -i ~/.ssh/tudoacertado admin@IP 'sudo docker start gastos-api-1'
   ```

## 6. Convidar alguém (BE-145)

Em produção, criar conta exige convite. Para criar um, no seu computador:

```sh
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo -u deploy /srv/gastos/compose/invite.sh pessoa@exemplo.com'
```

Mostra o link uma única vez. Ele vale 7 dias, serve para uma conta e só para aquele e-mail. Sem
e-mail no comando, serve para qualquer pessoa que tiver o link. Se perder, crie outro.

Para fechar o cadastro de vez, acrescente `REGISTRATION_MODE=closed` ao
`/srv/gastos/compose/.env` e recrie a API:

```sh
sudo -u deploy docker compose --project-directory /srv/gastos/compose up -d --no-deps api
```

## 7. E-mail (BE-146)

A API envia pelo [Resend](https://resend.com), no plano gratuito: 3.000 e-mails por mês e 100 por dia.

### Ligar (uma vez, antes de publicar a versão com e-mail)

1. No Resend, em Domains, adicionar `tudoacertado.com.br`, sem rastreamento de cliques e aberturas.
2. No Registro.br, criar os registros que ele mostrar, com o tipo, o nome e o valor inteiro de lá
   (copiar clicando: a tela corta o meio), menos o `_dmarc`, que fica assim:

   | Tipo | Nome     | Valor                     |
   | ---- | -------- | ------------------------- |
   | TXT  | `_dmarc` | `v=DMARC1; p=quarantine;` |

3. Em API Keys, criar uma chave só de envio e guardá-la no servidor, que pede sem mostrar:

   ```sh
   ssh -t -i ~/.ssh/tudoacertado admin@IP 'sudo bash ~/gastos/deploy/setup-email.sh'
   ```

4. Publicar a versão e mandar um e-mail de teste:

   ```sh
   ssh -i ~/.ssh/tudoacertado admin@IP 'sudo -u deploy /srv/gastos/compose/send-test-email.sh voce@exemplo.com'
   ```

   No Gmail, "Mostrar original" precisa dizer `PASS` em SPF, DKIM e DMARC.

Para trocar a chave, repita o passo 3 e recrie a API, como na seção 6.

### Um e-mail não chegou

```sh
ssh -i ~/.ssh/tudoacertado admin@IP "sudo journalctl -t gastos-api --since today -o cat | grep e-mail"
```

`vai tentar de novo` e `desistindo` mostram o código de erro do provedor. Se diz `e-mail enviado`,
procure no painel do Resend, em Emails.

## 8. Desfazer a exclusão de uma conta (BE-150)

Quem exclui a própria conta tem 30 dias para desistir. Antes de restaurar, confirme que o pedido é
mesmo da pessoa.

```sh
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo -u deploy /srv/gastos/compose/restore-user.sh pessoa@exemplo.com'
```

A conta e os espaços voltam como estavam, e a pessoa entra com a senha de antes.

## 9. Limpeza diária (BE-151)

Todo dia às 4h30, se o backup do dia terminou bem, o servidor apaga de vez:

| O quê                                                     | Depois de |
| --------------------------------------------------------- | --------- |
| Sessões e links de e-mail vencidos                        | 30 dias   |
| Acessos de agentes vencidos ou revogados                  | 30 dias   |
| E-mails e notificações enviados ou que desistiram         | 30 dias   |
| Controle dos lembretes de vencimento já mandados          | 30 dias   |
| Contas excluídas, com os espaços que eram só delas        | 30 dias   |
| Convites vencidos ou usados                               | 90 dias   |
| Lançamentos excluídos, menos os gerados por um recorrente | 90 dias   |
| Parcelamentos excluídos, com as parcelas                  | 90 dias   |
| Histórico de alterações                                   | 24 meses  |

As cópias do backup ainda guardam esses dados até elas mesmas vencerem (seção 4).

### Ligar (uma vez)

Com a versão nova já publicada no servidor e o backup ligado:

```sh
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo bash ~/gastos/deploy/setup-cleanup.sh'
```

### Conferir

```sh
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo -u deploy /srv/gastos/compose/cleanup.sh --dry-run'
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo journalctl -u gastos-cleanup -n 20 --no-pager -o cat'
```

O primeiro mostra o que seria apagado agora; o segundo, o que as últimas limpezas apagaram.

## 10. Conta de demonstração (BE-192)

Uma conta com dados fictícios, para alguém de fora ver o app. Quem entra pode mexer em tudo nos dados, e
todo dia às 5h eles voltam ao original, com as datas contadas a partir de hoje.

**Não passe o acesso a ninguém antes de a BE-193 estar publicada:** sem ela, um visitante pode trocar a
senha ou excluir a conta.

### Ligar (uma vez)

Com a versão nova já publicada no servidor. O primeiro comando mostra o e-mail e a senha **uma única
vez**; o segundo liga a renovação diária.

```sh
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo -u deploy /srv/gastos/compose/demo.sh create'
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo bash /srv/gastos/compose/setup-demo.sh'
```

### No dia a dia

```sh
# Deixar tudo limpo antes de mandar o acesso a alguém
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo -u deploy /srv/gastos/compose/demo.sh reset'
# Trocar a senha e encerrar as sessões: é como se corta o acesso de quem já viu
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo -u deploy /srv/gastos/compose/demo.sh password'
# As últimas renovações
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo journalctl -u gastos-demo -n 20 --no-pager -o cat'
```

### Apagar

```sh
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo systemctl disable --now gastos-demo.timer'
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo -u deploy /srv/gastos/compose/demo.sh remove'
```

Se a renovação falhar, o aviso do servidor (seção do monitoramento) diz "refazer a demonstração falhou"
até uma dar certo.

## 11. Notificações no celular (BE-200)

A API avisa dos vencimentos por Web Push, direto pelos serviços da Apple, do Google, da Mozilla e da
Microsoft. Não há conta para criar nem custo. Sem as chaves, o app funciona e só não oferece notificações.

### Ligar (uma vez)

Com a versão nova já publicada no servidor. O primeiro comando cria as chaves; o segundo recria a API com
elas:

```sh
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo bash /srv/gastos/compose/setup-push.sh'
ssh -i ~/.ssh/tudoacertado admin@IP 'sudo -u deploy docker compose --project-directory /srv/gastos/compose up -d --no-deps api'
```

Pode rodar de novo: um par que já existe nunca é trocado. **Não apague as linhas `VAPID_` do `.env`**: com
chaves novas, todo aparelho ligado para de receber até a pessoa ligar de novo.
