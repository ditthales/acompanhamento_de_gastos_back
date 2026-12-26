// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { uuid } from '../../lib/schemas.js';

const timestamp = z.iso.datetime({ offset: true });
const daysError = () => 'must be an integer between 1 and 365';

const example = {
  id: '92000000-0000-4000-8000-000000000001',
  kind: 'token' as const,
  name: 'Claude do Thales',
  scopes: ['finance:read' as const],
  user_id: 'a1000000-0000-4000-8000-000000000001',
  user_name: 'Thales',
  created_at: '2026-12-26T12:00:00.000Z',
  expires_at: '2027-03-26T12:00:00.000Z',
  last_used_at: null,
};

/** Acesso de um agente de IA ao espaço (BE-162). Nunca traz o token. */
export const AgentGrant = z
  .object({
    id: uuid,
    kind: z
      .enum(['token', 'oauth'])
      .describe('`token`: criado à mão. `oauth`: autorizado por um aplicativo.'),
    name: z.string(),
    scopes: z.array(z.enum(['finance:read', 'finance:write'])),
    user_id: uuid.describe('Quem autorizou. O agente vê o que essa pessoa vê neste espaço.'),
    user_name: z.string(),
    created_at: timestamp,
    expires_at: timestamp.describe('Pode já ter passado: a lista mostra também os vencidos.'),
    last_used_at: timestamp.nullable().describe('`null`: nunca usado.'),
  })
  .meta({ id: 'AgentGrant', examples: [example] });

export type AgentGrantBody = z.output<typeof AgentGrant>;

export const AgentGrantList = z.object({ items: z.array(AgentGrant) });

/** Corpo de `POST {ws}/agent-grants`. */
export const CreateAgentGrantBody = z
  .strictObject({
    id: uuid.optional().describe('Gerado pelo cliente, se quiser.'),
    name: z
      .string({ error: (i) => (i.input === undefined ? 'required' : 'must be a string') })
      .trim()
      .min(1, 'must have 1 to 60 characters')
      .max(60, 'must have 1 to 60 characters'),
    expires_in_days: z
      .number({ error: daysError })
      .int(daysError())
      .min(1, daysError())
      .max(365, daysError())
      .default(90),
    scopes: z
      .array(z.literal('finance:read', { error: () => "must be 'finance:read'" }))
      .length(1, "must be ['finance:read']")
      .default(['finance:read'])
      .describe('Por enquanto, só leitura.'),
  })
  .meta({ examples: [{ name: 'Claude do Thales', expires_in_days: 90 }] });

export type CreateAgentGrantInput = z.output<typeof CreateAgentGrantBody>;

/** Resposta da criação: a única vez em que o token aparece. */
export const CreatedAgentGrant = AgentGrant.extend({
  token: z.string().describe('Aparece só nesta resposta. O servidor guarda apenas o hash.'),
}).meta({
  id: 'CreatedAgentGrant',
  examples: [{ ...example, token: 'agt_EXEMPLO-nao-e-um-token-de-verdade-0000000000' }],
});

export type CreatedAgentGrantBody = z.output<typeof CreatedAgentGrant>;
