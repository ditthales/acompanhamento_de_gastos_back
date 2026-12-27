/**
 * Avalia se um modelo escolhe a ferramenta certa e acerta a resposta (BE-164):
 *
 *   docker compose up -d && npm run mcp:eval
 *
 * Cria uma conta de teste na API **local**, com dados conhecidos, e faz cada pergunta de
 * `evals/perguntas.json` ao Claude Code (`claude`, que precisa estar instalado e com sessão aberta).
 * Fica fora do CI porque chama um modelo. Modelo: `MCP_EVAL_MODEL` (padrão `haiku`). Outra porta:
 * `MCP_EVAL_API`. Outro banco: `MCP_EVAL_DATABASE_URL`.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import pg from 'pg';

interface Question {
  pergunta: string;
  /** De quem é o agente: de quem criou o espaço (padrão) ou de outro membro (BE-207). */
  agente?: 'membro';
  /** Qualquer uma destas serve. */
  ferramentas: string[];
  /** Qualquer um destes textos na resposta serve. `{nome}` vem dos dados criados (`values`). */
  resposta: string[];
  /** Nenhum destes pode aparecer: o número errado a que o modelo já chegou (BE-187). */
  proibido?: string[];
}

const API = process.env.MCP_EVAL_API ?? 'http://localhost:3000';
const DATABASE_URL =
  process.env.MCP_EVAL_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/gastos';
const MODEL = process.env.MCP_EVAL_MODEL ?? 'haiku';
const PASS_RATE = 0.9;
const PARALLEL = 4;

for (const url of [API, DATABASE_URL]) {
  if (!['localhost', '127.0.0.1'].includes(new URL(url).hostname)) {
    throw new Error('Só roda contra a API e o banco locais: cria contas e dados de teste.');
  }
}

type Id = { id: string };

/**
 * Uma conta nova com seis ciclos (nov-26, dez-26 aberto e quatro planejados) e um pouco de tudo. O jan-27 e
 * o fev-27 fecham no vermelho, e o jan-27 tem um valor combinado; o que é deles não muda as respostas
 * dos outros dois.
 */
async function seed() {
  let auth = '';
  let ws = '';
  const send = async <T = Id>(method: string, path: string, body?: object): Promise<T> => {
    const res = await fetch(`${API}/v1/${path.replace('{ws}', `workspaces/${ws}`)}`, {
      method,
      headers: {
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  };
  const post = <T = Id>(path: string, body: object) => send<T>('POST', path, body);

  const register = (display_name: string) =>
    post<{ access_token: string; user: Id }>('auth/register', {
      email: `eval-${randomUUID()}@example.com`,
      password: randomUUID(),
      display_name,
    });
  auth = (await register('Helena')).access_token;
  ws = (await send<{ items: Id[] }>('GET', 'workspaces')).items[0]!.id;

  const category = async (name: string) => (await post('{ws}/categories', { name })).id;
  const home = await category('Moradia (casa)');
  const market = await category('Supermercado (compras)');
  const fun = await category('Lazer e passeios');
  const checking = (await post('{ws}/accounts', { name: 'Banco Azul', kind: 'checking' })).id;
  const card = (
    await post('{ws}/accounts', {
      name: 'Cartão Roxo',
      kind: 'credit_card',
      closing_day: 28,
      due_day: 5,
    })
  ).id;
  const bia = (await post('{ws}/people', { name: 'Bia' })).id;
  const caio = (await post('{ws}/people', { name: 'Caio' })).id;

  const cycle = async (label: string, start_date: string, end_date: string, status: string) =>
    await post<{ cycle?: Id; id?: string }>('{ws}/cycles', {
      label,
      reference_month: `${start_date.slice(0, 7)}-01`,
      start_date,
      end_date,
      status,
      close_current: true,
    });
  const idOf = (r: { cycle?: Id; id?: string }) => (r.cycle?.id ?? r.id)!;
  const nov = idOf(await cycle('nov-26', '2026-11-01', '2026-11-30', 'open'));
  const add = (
    cycle_id: string,
    description: string,
    amount_cents: number,
    occurred_on: string,
    more: object = {},
  ) =>
    post('{ws}/transactions', {
      type: 'expense',
      account_id: checking,
      settled: true,
      cycle_id,
      description,
      amount_cents,
      occurred_on,
      ...more,
    });
  await add(nov, 'Salário', 800_000, '2026-11-01', { type: 'income' });
  await add(nov, 'Aluguel', 180_000, '2026-11-10', { category_id: home });
  await add(nov, 'Mercado Central', 30_000, '2026-11-08', { category_id: market });
  await add(nov, 'Fone de ouvido', 25_000, '2026-11-12');

  const dec = idOf(await cycle('dez-26', '2026-12-01', '2026-12-31', 'open'));
  await add(dec, 'Salário', 800_000, '2026-12-01', { type: 'income', settled: false });
  await add(dec, 'Aluguel', 180_000, '2026-12-01', {
    category_id: home,
    due_date: '2026-12-10',
    settled: false,
  });
  await add(dec, 'Mercado Central', 45_000, '2026-12-05', { category_id: market });
  await add(dec, 'Jantar japonês', 20_000, '2026-12-06', {
    category_id: fun,
    shares: [{ person_id: bia, amount_cents: 10_000 }],
  });
  // Dividida e já paga pela Bia, em duas vezes: o que ela deve continua sendo só o jantar.
  await add(dec, 'Farmácia', 8_000, '2026-12-07', {
    shares: [{ person_id: bia, amount_cents: 4_000 }],
  });
  for (const [settled_on, amount_cents] of [
    ['2026-12-08', 1_500],
    ['2026-12-12', 2_500],
  ] as const) {
    await post('{ws}/settlements', { person_id: bia, cycle_id: dec, amount_cents, settled_on });
  }
  await add(dec, 'Ingresso de cinema', 3_000, '2026-12-07', {
    account_id: null,
    category_id: fun,
    settled: undefined,
    paid_by_person_id: caio,
  });
  // Saldo projetado: 5.000 + 1.000 combinados − 5.600 − 250 do notebook − 650 dos orçamentos = −500.
  const jan = idOf(await cycle('jan-27', '2027-01-01', '2027-01-31', 'planned'));
  const davi = (await post('{ws}/people', { name: 'Davi' })).id;
  await add(jan, 'Salário', 500_000, '2027-01-01', { type: 'income', settled: false });
  await add(jan, 'Empréstimo para o Davi', 320_000, '2027-01-05', {
    type: 'income',
    counterparty_person_id: davi,
    settled: false,
  });
  await add(jan, 'Reforma', 560_000, '2027-01-10', { settled: false });
  await send('PUT', `{ws}/cycles/${jan}/people/${davi}/agreement`, { amount_cents: 100_000 });
  // 5.000 + 2.200 do Davi, que ficaram de janeiro, − 7.500 − 250 − 650 = −1.200. Março: +4.100.
  const feb = idOf(await cycle('fev-27', '2027-02-01', '2027-02-28', 'planned'));
  await add(feb, 'Salário', 500_000, '2027-02-01', { type: 'income', settled: false });
  await add(feb, 'Seguro do carro', 750_000, '2027-02-05', { settled: false });
  const mar = idOf(await cycle('mar-27', '2027-03-01', '2027-03-31', 'planned'));
  await add(mar, 'Salário', 500_000, '2027-03-01', { type: 'income', settled: false });
  // Num ciclo que ainda não começou, com o vencimento fixo: a vencer para quem pergunta (hoje é 15/12), e na
  // lista de `vencimentos` em qualquer dia em que a avaliação rode depois.
  const apr = idOf(await cycle('abr-27', '2027-04-01', '2027-04-30', 'planned'));
  await add(apr, 'Dentista', 40_000, '2027-04-01', { due_date: '2026-12-16', settled: false });
  await send('PUT', `{ws}/budgets/${market}`, { amount_cents: 60_000 });
  await send('PUT', `{ws}/budgets/${fun}`, { amount_cents: 5_000 });
  await post('{ws}/installment-plans', {
    description: 'Notebook',
    account_id: card,
    installments_count: 10,
    installment_amount_cents: 25_000,
    first_reference_month: '2026-11-01',
  });
  const trip = await post('{ws}/goals', {
    name: 'Viagem',
    target_cents: 500_000,
    initial_balance_cents: 130_000,
  });
  await post(`{ws}/goals/${trip.id}/movements`, {
    cycle_id: dec,
    amount_cents: 20_000,
    occurred_on: '2026-12-03',
  });

  // Só o cadastro: sem lançamento nos ciclos, não mudam os números das outras perguntas.
  const monthly = (description: string, amount_cents: number) =>
    post('{ws}/recurring-templates', {
      type: 'expense',
      description,
      amount_cents,
      account_id: checking,
      day_of_month: 10,
      starts_on_month: '2026-12-01',
      apply_to_open_cycles: false,
    });
  await monthly('Internet de casa', 11_000);
  await monthly('Assinatura de filmes', 3_990);
  await monthly('Assinatura de música', 2_000);

  // O valor por dia depende do dia em que a avaliação roda: a API o calcula com a data de verdade.
  const meal = await post<{ per_day_cents: number }>('{ws}/prepaid-cards', {
    name: 'Vale-refeição',
    balance_cents: 42_000,
    topup_cents: 80_000,
    topup_day: 1,
  });
  const values = {
    vale_por_dia: (meal.per_day_cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 }),
  };

  const newToken = async () =>
    (await post<{ token: string }>('{ws}/agent-grants', { name: 'Avaliação' })).token;
  const token = await newToken();
  // O convite passa por e-mail, que não sai daqui: o outro membro entra direto no banco.
  auth = '';
  const member = await register('Otávio');
  const db = new pg.Client({ connectionString: DATABASE_URL });
  await db.connect();
  await db.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'editor')`,
    [ws, member.user.id],
  );
  await db.end();
  auth = member.access_token;
  const memberToken = await newToken();
  return { url: `${API}/mcp/workspaces/${ws}`, token, memberToken, values };
}

/** Pergunta ao Claude Code, só com as ferramentas do Tudo Acertado. */
async function ask(question: string, server: { url: string; token: string }) {
  const run = promisify(execFile)(
    'claude',
    [
      ...['-p', question, '--model', MODEL],
      ...['--tools', '', '--allowedTools', 'mcp__gastos', '--strict-mcp-config'],
      ...['--setting-sources', '', '--no-session-persistence'],
      ...['--output-format', 'stream-json', '--verbose'],
      '--system-prompt',
      'Você responde perguntas sobre as finanças da pessoa. Hoje é 15/12/2026.',
      '--mcp-config',
      JSON.stringify({
        mcpServers: {
          gastos: {
            type: 'http',
            url: server.url,
            headers: { Authorization: `Bearer ${server.token}` },
          },
        },
      }),
    ],
    { cwd: tmpdir(), maxBuffer: 32 * 1024 * 1024, timeout: 180_000 },
  );
  run.child.stdin?.end();
  // Com erro, o motivo (sem sessão aberta, por exemplo) também vem na última linha da saída.
  const { stdout } = await run.catch((err: { stdout?: string }) => ({ stdout: err.stdout ?? '' }));
  const tools: string[] = [];
  let answer = '';
  for (const line of stdout.split('\n').filter(Boolean)) {
    const event = JSON.parse(line) as {
      type: string;
      result?: string;
      is_error?: boolean;
      message?: { content?: { type: string; name?: string }[] };
    };
    if (event.type === 'result') {
      if (event.is_error) throw new Error(`claude: ${event.result ?? 'erro sem explicação'}`);
      answer = event.result ?? '';
    }
    if (event.type !== 'assistant') continue;
    for (const block of event.message?.content ?? []) {
      if (block.type === 'tool_use' && block.name?.startsWith('mcp__gastos__')) {
        tools.push(block.name.replace('mcp__gastos__', ''));
      }
    }
  }
  return { tools, answer };
}

const questions = JSON.parse(
  await readFile(new URL('../evals/perguntas.json', import.meta.url), 'utf8'),
) as Question[];
const server = await seed();
const plain = (text: string) => text.toLowerCase().replace(/\s+/g, ' ');

const results: { rightTool: boolean; rightAnswer: boolean }[] = [];
const queue = [...questions.entries()];
await Promise.all(
  Array.from({ length: PARALLEL }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [index, q] = next;
      const { tools, answer } = await ask(q.pergunta, {
        url: server.url,
        token: q.agente === 'membro' ? server.memberToken : server.token,
      });
      const rightTool = tools.some((tool) => q.ferramentas.includes(tool));
      const says = (text: string) => plain(answer).includes(plain(text));
      const wrong = q.proibido?.filter(says) ?? [];
      const expected = q.resposta.map((text) =>
        text.replace(
          /\{(\w+)\}/g,
          (_, name: string) => (server.values as Record<string, string>)[name]!,
        ),
      );
      const rightAnswer = expected.some(says) && wrong.length === 0;
      results[index] = { rightTool, rightAnswer };
      console.log(
        `${rightTool ? 'ok  ' : 'ERRO'} ferramenta  ${rightAnswer ? 'ok  ' : 'ERRO'} resposta  ` +
          `${q.pergunta}  [${tools.join(', ')}]`,
      );
      if (!rightAnswer) {
        const without = wrong.length > 0 ? `, sem ${wrong.join(' nem ')}` : '';
        console.log(`     esperava ${expected.join(' ou ')}${without}: ${plain(answer)}`);
      }
    }
  }),
);

const rightTools = results.filter((r) => r.rightTool).length;
const rightAnswers = results.filter((r) => r.rightAnswer).length;
console.log(
  `\n${MODEL}: ferramenta ${rightTools}/${questions.length}, resposta ${rightAnswers}/${questions.length}`,
);
if (rightTools / questions.length < PASS_RATE) process.exitCode = 1;
