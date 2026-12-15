/**
 * Erro da API, no formato `{ "error": { code, message, details?, request_id } }`.
 *
 * BE-004 criou a classe e as mensagens que já usa (`UNAUTHENTICATED`, `TIMEOUT`).
 * TODO(BE-005): catálogo completo de mensagens, `businessRule()`, `notFound()` e o handler
 * em `src/plugins/errors.ts`.
 */
export const MESSAGES: Record<string, string> = {
  UNAUTHENTICATED: 'Sessão inválida. Entre novamente.',
  TIMEOUT: 'A operação demorou demais. Tente novamente.',
  INTERNAL: 'Erro inesperado.',
};

export interface ErrorDetail {
  field?: string;
  issue: string;
  [key: string]: unknown;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message?: string,
    public readonly details?: ErrorDetail[],
  ) {
    super(message ?? MESSAGES[code] ?? 'Erro.');
    this.name = 'ApiError';
  }
}
