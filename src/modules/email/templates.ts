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

export const TEMPLATES = {
  /** Conferência do envio em produção (`send-test-email.sh`). */
  teste: (): Content => ({
    subject: 'Teste de envio do Tudo Acertado',
    paragraphs: ['O envio de e-mails do Tudo Acertado está funcionando.'],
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
