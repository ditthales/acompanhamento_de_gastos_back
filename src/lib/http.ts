// Utilitários de resposta HTTP compartilhados pelas rotas.
import type { FastifyReply } from 'fastify';

/**
 * Resposta de criação (convenção da API): `201 Created`, cabeçalho `Location` com o caminho do
 * recurso novo e o próprio recurso no corpo. Usado por todas as rotas `POST` que criam algo.
 */
export function created<T>(reply: FastifyReply, path: string, body: T) {
  return reply.code(201).header('location', path).send(body);
}
