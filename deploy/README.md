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
