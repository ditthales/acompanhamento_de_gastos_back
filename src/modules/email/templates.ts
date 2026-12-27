/**
 * Modelos de e-mail (BE-146): texto puro e HTML simples, sem imagem nem rastreamento. Cada modelo diz
 * o que recebe (`payload` da fila) e devolve o conteúdo; quem monta o HTML, com tudo escapado, é
 * `render`.
 */
interface Content {
  subject: string;
  paragraphs: string[];
  action?: { label: string; url: string };
}

/** O que cada acesso permite, no convite (BE-182). */
const INVITED_TO = {
  editor: 'Você vai poder ver tudo e lançar.',
  viewer: 'Você vai poder ver tudo, sem alterar.',
  person: 'Você vai poder ver só o que há entre vocês dois: o que deve e o que já pagou.',
};

export const TEMPLATES = {
  /** Conferência do envio em produção (`send-test-email.sh`). */
  teste: (): Content => ({
    subject: 'Teste de envio do Tudo Acertado',
    paragraphs: ['O envio de e-mails do Tudo Acertado está funcionando.'],
  }),

  /** Link para trocar a senha (BE-147). */
  recuperar_senha: ({ link }: { link: string }): Content => ({
    subject: 'Troque a senha do Tudo Acertado',
    paragraphs: [
      'Recebemos um pedido para trocar a senha da sua conta.',
      'O link vale por 1 hora e só funciona uma vez. Se você pediu mais de um, use o mais recente.',
      'Se não foi você, ignore este e-mail: a senha continua a mesma.',
    ],
    action: { label: 'Criar senha nova', url: link },
  }),

  /** Link para confirmar o e-mail (BE-148). */
  confirmar_email: ({ link }: { link: string }): Content => ({
    subject: 'Confirme seu e-mail no Tudo Acertado',
    paragraphs: [
      'Confirme que este e-mail é seu. É por ele que você recupera a conta se esquecer a senha.',
      'O link vale por 3 dias. Se você não criou uma conta, ignore este e-mail.',
    ],
    action: { label: 'Confirmar e-mail', url: link },
  }),

  /** Aviso depois da troca pelo link (BE-147). */
  senha_alterada: ({ agentsLink }: { agentsLink: string }): Content => ({
    subject: 'A senha do Tudo Acertado foi trocada',
    paragraphs: [
      'A senha da sua conta foi trocada, e todos os aparelhos saíram. Entre com a senha nova.',
      'Se não foi você, peça outra troca em "Esqueci a senha" e troque também a senha deste e-mail.',
      'As chaves de acesso (Face ID ou digital) continuam entrando. Para apagar alguma, abra Configurações no app.',
      'Agentes de IA que você conectou continuam com acesso. Para tirar algum, revogue na lista.',
    ],
    action: { label: 'Ver agentes com acesso', url: agentsLink },
  }),

  /** Aviso de acesso dado a um agente de IA (BE-162). */
  agente_autorizado: (p: { name: string; workspace: string; link: string }): Content => ({
    subject: 'Um agente de IA ganhou acesso ao Tudo Acertado',
    paragraphs: [
      `"${p.name}" agora pode ler os dados do espaço "${p.workspace}". Ele não altera nada.`,
      'Se não foi você, revogue o acesso na lista de agentes e troque a sua senha.',
    ],
    action: { label: 'Ver agentes com acesso', url: p.link },
  }),

  /** Aviso de chave de acesso criada (BE-203). */
  chave_criada: (p: { name: string; link: string }): Content => ({
    subject: 'Uma chave de acesso foi criada no Tudo Acertado',
    paragraphs: [
      `A chave "${p.name}" agora entra na sua conta com Face ID ou digital, sem a senha.`,
      'Se não foi você, apague a chave em Configurações e troque a sua senha.',
    ],
    action: { label: 'Abrir Configurações', url: p.link },
  }),

  /** Convite para um espaço (BE-182). */
  convite: (p: {
    inviter: string;
    workspace: string;
    access: 'editor' | 'viewer' | 'person';
    link: string;
  }): Content => ({
    subject: `${p.inviter} convidou você para o Tudo Acertado`,
    paragraphs: [
      `${p.inviter} convidou você para o espaço "${p.workspace}" no Tudo Acertado. ${INVITED_TO[p.access]}`,
      'O link vale por 7 dias e só funciona com este e-mail. Quem ainda não tem conta cria uma por ele.',
      'Se você não conhece essa pessoa, ignore este e-mail.',
    ],
    action: { label: 'Ver convite', url: p.link },
  }),

  /** Aviso depois de excluir a conta (BE-150). `until` já vem como dia/mês/ano. */
  conta_excluida: ({ until }: { until: string }): Content => ({
    subject: 'Sua conta do Tudo Acertado foi excluída',
    paragraphs: [
      `A conta foi excluída, e todos os aparelhos saíram. Os dados serão apagados de vez depois de ${until}.`,
      'Se mudou de ideia, ou se não foi você, peça a restauração até essa data a quem administra o ' +
        'Tudo Acertado.',
    ],
  }),
} satisfies Record<string, (payload: never) => Content>;

export type TemplateName = keyof typeof TEMPLATES;
export type TemplatePayload<T extends TemplateName> =
  Parameters<(typeof TEMPLATES)[T]> extends [infer P] ? P : Record<string, never>;

export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const FOOTER = 'Tudo Acertado. Este e-mail é automático, não precisa responder.';

export function render({ subject, paragraphs, action }: Content) {
  const text = [...paragraphs, ...(action ? [`${action.label}: ${action.url}`] : []), FOOTER];
  const p = (html: string) => `<p style="margin:0 0 16px">${html}</p>`;
  const html = [
    ...paragraphs.map((paragraph) => p(escapeHtml(paragraph))),
    ...(action
      ? [
          p(
            `<a href="${escapeHtml(action.url)}" style="display:inline-block;padding:12px 20px;` +
              `background:#1f2937;color:#ffffff;text-decoration:none;border-radius:6px">` +
              `${escapeHtml(action.label)}</a>`,
          ),
          p(`Se o botão não abrir, copie este endereço: ${escapeHtml(action.url)}`),
        ]
      : []),
    `<p style="margin:24px 0 0;color:#6b7280;font-size:13px">${FOOTER}</p>`,
  ].join('\n');

  return {
    // Um nome com quebra de linha não pode virar outro cabeçalho.
    subject: subject.replace(/\s+/g, ' '),
    text: `${text.join('\n\n')}\n`,
    html:
      '<!doctype html>\n<html lang="pt-BR"><body style="margin:0;padding:24px;' +
      'font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#111827">\n' +
      `${html}\n</body></html>\n`,
  };
}

/** Monta o e-mail a partir da linha da fila. */
export function renderTemplate(template: string, payload: unknown) {
  if (!Object.hasOwn(TEMPLATES, template)) throw new Error(`Modelo desconhecido: ${template}`);
  const build = TEMPLATES[template as TemplateName] as (payload: unknown) => Content;
  return render(build(payload));
}
