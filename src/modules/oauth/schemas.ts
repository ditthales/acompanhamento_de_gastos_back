// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { uuid } from '../../lib/schemas.js';

export const OAuthRequestParams = z.strictObject({ id: uuid });

/** O que a tela de autorização mostra (BE-165). */
export const OAuthRequest = z
  .object({
    id: uuid,
    client_name: z
      .string()
      .describe('Nome que o aplicativo se deu. **Não é verificado**: mostrar com `client_host`.'),
    client_host: z.string().describe('Domínio do aplicativo, conferido por esta API.'),
    redirect_host: z
      .string()
      .describe('Para onde a pessoa volta. `localhost` ou `127.0.0.1`: um programa nesta máquina.'),
    workspace: z.object({ id: uuid, name: z.string() }).describe('O espaço que ele poderá ler.'),
    scopes: z.array(z.enum(['finance:read', 'finance:write'])),
    idle_days: z
      .number()
      .int()
      .describe('O acesso se renova enquanto é usado e acaba depois de tantos dias parado.'),
    expires_at: z.iso
      .datetime({ offset: true })
      .describe('Até quando dá para responder a este pedido.'),
  })
  .meta({
    id: 'OAuthRequest',
    description: 'Pedido de acesso de um agente de IA, à espera da resposta da pessoa.',
    examples: [
      {
        id: '93000000-0000-4000-8000-000000000001',
        client_name: 'Claude',
        client_host: 'claude.ai',
        redirect_host: 'claude.ai',
        workspace: { id: 'b1000000-0000-4000-8000-000000000001', name: 'Casa' },
        scopes: ['finance:read'],
        idle_days: 30,
        expires_at: '2026-12-26T12:10:00.000Z',
      },
    ],
  });

export type OAuthRequestBody = z.output<typeof OAuthRequest>;

/** Corpo de `POST /v1/oauth/consent`. */
export const ConsentBody = z
  .strictObject({
    request_id: uuid,
    approve: z.boolean({ error: () => 'must be a boolean' }).describe('`false`: recusar.'),
  })
  .meta({ examples: [{ request_id: '93000000-0000-4000-8000-000000000001', approve: true }] });

export type ConsentInput = z.output<typeof ConsentBody>;

export const ConsentResult = z
  .object({
    redirect_to: z
      .string()
      .describe('Para onde mandar o navegador, tanto ao autorizar quanto ao recusar.'),
  })
  .meta({
    id: 'OAuthConsentResult',
    examples: [{ redirect_to: 'https://claude.ai/api/mcp/auth_callback?code=…&state=…&iss=…' }],
  });
