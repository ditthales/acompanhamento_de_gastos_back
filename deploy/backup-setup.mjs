#!/usr/bin/env node
// BE-143: configura o backup de uma vez, no computador do Thales. Só usa o Node e o `age`.
//
//   node deploy/backup-setup.mjs admin@IP ~/.ssh/tudoacertado
//
// 1. Cria no Backblaze B2 o bucket privado, com a retenção, e duas credenciais: uma que só grava
//    (servidor) e uma que só lê (teste mensal no GitHub).
// 2. Cria duas chaves do age: a principal, que fica só com o Thales, e a do teste mensal.
// 3. Envia a configuração ao servidor e faz a primeira cópia.
//
// Nenhum segredo aparece na tela: ficam em ~/tudoacertado-backup, com acesso só do dono.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

const B2_AUTH = process.env.B2_AUTH_URL ?? 'https://api.backblazeb2.com';
const DIR = process.env.BACKUP_SETUP_DIR ?? path.join(homedir(), 'tudoacertado-backup');
const REMOTE_SCRIPT = '~/gastos/deploy/setup-backup.sh';

/**
 * Guarda 7 diários, 4 semanais e 12 mensais. Depois de escondido, o arquivo ainda fica 30 dias: a
 * credencial do servidor consegue esconder, e este é o prazo para desfazer.
 */
const LIFECYCLE = Object.entries({ 'daily/': 7, 'weekly/': 28, 'monthly/': 365 }).map(
  ([fileNamePrefix, days]) => ({
    fileNamePrefix,
    daysFromUploadingToHiding: days,
    daysFromHidingToDeleting: 30,
  }),
);

function die(message) {
  console.error(`ERRO: ${message}`);
  process.exit(1);
}

let muted = false;
const rl = createInterface({
  input: process.stdin,
  terminal: Boolean(process.stdin.isTTY),
  output: new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  }),
});
const lines = rl[Symbol.asyncIterator]();
async function ask(question, { hidden = false } = {}) {
  process.stdout.write(question);
  muted = hidden;
  const { value = '' } = await lines.next();
  muted = false;
  if (hidden) process.stdout.write('\n');
  return value.trim();
}

async function b2(url, headers, body) {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    die(`o Backblaze recusou: ${data.message ?? res.status} (${data.code ?? 'sem código'})`);
  return data;
}

function newAgeKey(file) {
  execFileSync('age-keygen', ['-o', file], { stdio: 'ignore' });
  const text = readFileSync(file, 'utf8');
  return {
    recipient: /^# public key: (age1\S+)$/m.exec(text)[1],
    identity: /^AGE-SECRET-KEY-\S+$/m.exec(text)[0],
  };
}

const [server, sshKey] = process.argv.slice(2);
if (!server || !sshKey) die('uso: node deploy/backup-setup.mjs admin@IP ~/.ssh/tudoacertado');
if (spawnSync('age-keygen', ['--version']).error) die('falta o age: brew install age');
if (existsSync(DIR)) {
  die(`${DIR} já existe. Para configurar de novo, guarde as chaves de lá e renomeie a pasta.`);
}

const keyId = await ask('keyID da Master Application Key do Backblaze: ');
const key = await ask('applicationKey (não aparece enquanto você cola): ', { hidden: true });
const healthcheck = await ask('Ping URL do Healthchecks: ');
if (!/^https:\/\/hc-ping\.com\/[\w/-]+$/.test(healthcheck))
  die('a Ping URL começa com https://hc-ping.com/');

const auth = await b2(`${B2_AUTH}/b2api/v3/b2_authorize_account`, {
  Authorization: `Basic ${Buffer.from(`${keyId}:${key}`).toString('base64')}`,
});
const { accountId } = auth;
const { apiUrl, s3ApiUrl } = auth.apiInfo.storageApi;
const call = (name, body) =>
  b2(
    `${apiUrl}/b2api/v3/${name}`,
    { Authorization: auth.authorizationToken },
    { accountId, ...body },
  );

mkdirSync(DIR, { mode: 0o700 });
process.umask(0o077);
const main = newAgeKey(path.join(DIR, 'chave-principal.txt'));
const test = newAgeKey(path.join(DIR, 'chave-teste.txt'));

const bucket = await call('b2_create_bucket', {
  bucketName: `tudoacertado-backup-${randomBytes(4).toString('hex')}`,
  bucketType: 'allPrivate',
  lifecycleRules: LIFECYCLE,
});
console.log(`Bucket criado: ${bucket.bucketName}`);
// `listAllBucketNames` é exigido pela API compatível com S3 nas chaves presas a um bucket.
const createKey = (keyName, capabilities) =>
  call('b2_create_key', {
    keyName,
    capabilities: ['listAllBucketNames', ...capabilities],
    bucketId: bucket.bucketId,
  });
const writer = await createKey('servidor-so-grava', ['writeFiles']);
const reader = await createKey('teste-so-le', ['listFiles', 'readFiles']);
console.log('Credenciais criadas: uma só grava, a outra só lê.');

const destination = {
  BACKUP_ENDPOINT: s3ApiUrl,
  BACKUP_REGION: new URL(s3ApiUrl).hostname.split('.')[1],
  BACKUP_BUCKET: bucket.bucketName,
};
const toEnv = (values) =>
  Object.entries(values)
    .map(([name, value]) => `${name}=${value}\n`)
    .join('');
const serverConfig = path.join(DIR, 'servidor.env');
writeFileSync(
  serverConfig,
  toEnv({
    ...destination,
    BACKUP_KEY_ID: writer.applicationKeyId,
    BACKUP_KEY: writer.applicationKey,
    BACKUP_RECIPIENTS: `${main.recipient} ${test.recipient}`,
    HEALTHCHECK_URL: healthcheck,
  }),
);
const testConfig = path.join(DIR, 'segredo-do-github.txt');
writeFileSync(
  testConfig,
  toEnv({
    ...destination,
    BACKUP_READ_KEY_ID: reader.applicationKeyId,
    BACKUP_READ_KEY: reader.applicationKey,
    BACKUP_TEST_IDENTITY: test.identity,
  }),
);
rl.close();

console.log(`Enviando a configuração para ${server}...`);
const sent = spawnSync(
  process.env.BACKUP_SETUP_SSH ?? 'ssh',
  ['-i', sshKey, server, `sudo bash ${REMOTE_SCRIPT}`],
  {
    input: readFileSync(serverConfig),
    stdio: ['pipe', 'inherit', 'inherit'],
  },
);
const retry = `ssh -i ${sshKey} ${server} 'sudo bash ${REMOTE_SCRIPT}' < ${serverConfig}`;
if (sent.status !== 0) die(`o servidor não aceitou. Depois de corrigir, rode só isto:\n  ${retry}`);

console.log(`
Falta você:
1. Guardar ${DIR}/chave-principal.txt em dois lugares fora do servidor, por exemplo
   no gerenciador de senhas e num pen drive. Sem ela, nenhuma cópia abre.
2. Criar no GitHub o segredo BACKUP_TEST_CONFIG. Para copiar o valor:
   pbcopy < ${testConfig}
3. Depois disso, apagar os outros arquivos da pasta, que só servem para a configuração.`);
