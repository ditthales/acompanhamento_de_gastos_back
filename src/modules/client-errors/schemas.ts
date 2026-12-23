import { z } from 'zod';

/**
 * Corpo de `POST /v1/client-errors` (BE-144). Campo desconhecido é ignorado, e não recusado: um front
 * mais novo que a API continua conseguindo avisar.
 */
export const ClientErrorBody = z
  .object({
    message: z.string().min(1).describe('`error.message`.'),
    stack: z.string().optional().describe('`error.stack`.'),
    route: z
      .string()
      .optional()
      .describe('Tela em que aconteceu, com os ids trocados por `:id` e sem query string.'),
    release: z.string().max(64).optional().describe('Versão do front.'),
    request_id: z
      .string()
      .regex(/^[\w-]{1,64}$/)
      .optional()
      .describe('`X-Request-Id` da resposta que causou o erro, se houver.'),
  })
  .meta({
    examples: [
      {
        message: "Cannot read properties of undefined (reading 'name')",
        stack: 'TypeError: Cannot read…\n    at Checklist (/assets/index-3f48a2bb.js:1:2345)',
        route: '/ciclos/:id',
        release: '3f48a2bb616c',
        request_id: '01JF3Q9X2B7Y8Z',
      },
    ],
  });
