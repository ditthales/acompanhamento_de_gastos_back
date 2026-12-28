/**
 * Erro da API, no formato `{ "error": { code, message, details?, request_id } }` (BE-005).
 *
 * `code` é estável e em inglês: o frontend decide o que fazer por ele (e, em `BUSINESS_RULE`,
 * pelo `details[].issue`). `message` é em português e pode ser mostrada ao usuário, mas nenhum
 * código deve depender do texto dela.
 */
export const MESSAGES = {
  VALIDATION_ERROR: 'Alguns campos são inválidos.',
  UNAUTHENTICATED: 'Sessão inválida. Entre novamente.',
  TOKEN_EXPIRED: 'Sua sessão expirou. Entre novamente.',
  INVALID_CREDENTIALS: 'E-mail ou senha incorretos.',
  INVALID_REFRESH_TOKEN: 'Sessão inválida. Entre novamente.',
  INVALID_TOKEN: 'Este link não vale mais. Peça outro.',
  INVALID_PASSKEY: 'Não foi possível confirmar a chave de acesso.',
  FORBIDDEN: 'Você não tem permissão para fazer isso.',
  DEMO_ACCOUNT: 'Isso não está disponível na conta de demonstração.',
  REGISTRATION_NOT_ALLOWED: 'O cadastro é só por convite, e este não vale.',
  WORKSPACE_NOT_FOUND: 'Espaço não encontrado.',
  WORKSPACE_ARCHIVED: 'Este espaço está arquivado. Restaure-o para alterar.',
  LAST_WORKSPACE: 'Este é o seu único espaço ativo. Crie outro antes de arquivar.',
  NOT_FOUND: 'Não encontrado.',
  DUPLICATE_ID: 'Este registro já existe.',
  DUPLICATE_NAME: 'Já existe um registro com este nome.',
  DUPLICATE_CODE: 'Já existe uma categoria com este código.',
  TOO_MANY_ACCOUNTS: 'Este navegador já tem 5 contas logadas. Saia de uma para entrar com outra.',
  EMAIL_TAKEN: 'Este e-mail já está cadastrado.',
  ALREADY_MEMBER: 'Esta pessoa já tem esse acesso ao espaço.',
  INVITATION_EMAIL_MISMATCH: 'Este convite é de outro e-mail. Entre com a conta convidada.',
  LAST_OWNER: 'Um espaço compartilhado ficaria sem dono. Passe a posse a outra pessoa antes.',
  OPEN_CYCLE_EXISTS: 'Já existe um ciclo aberto. Feche-o antes de abrir outro.',
  CYCLE_OVERLAP: 'As datas deste ciclo se sobrepõem às de outro ciclo.',
  REFERENCE_MONTH_TAKEN: 'Já existe um ciclo com este mês de referência.',
  CYCLE_CLOSED: 'Este ciclo está fechado. Reabra-o para alterar.',
  PUSH_DISABLED: 'As notificações não estão disponíveis neste servidor.',
  CONFLICT: 'Conflito com um registro existente.',
  INVALID_REFERENCE: 'Um dos registros informados não existe.',
  BUSINESS_RULE: 'Operação não permitida.',
  RATE_LIMITED: 'Muitas requisições. Aguarde um pouco e tente novamente.',
  INTERNAL: 'Erro inesperado.',
  TIMEOUT: 'A operação demorou demais. Tente novamente.',
} as const satisfies Record<string, string>;

/** Os `code` que a API devolve (catálogo do BE-005). Viram o `enum` de `ErrorResponse` (#91). */
export type ErrorCode = keyof typeof MESSAGES;

/** `ErrorCode` em lista, na ordem do catálogo, para o `z.enum` do OpenAPI. */
export const ERROR_CODES = Object.keys(MESSAGES) as [ErrorCode, ...ErrorCode[]];

export interface ErrorDetail {
  field?: string;
  issue: string;
  [key: string]: unknown;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message?: string,
    public readonly details?: ErrorDetail[],
  ) {
    super(message ?? MESSAGES[code]);
    this.name = 'ApiError';
  }
}

/** `422 BUSINESS_RULE` com o motivo em `details[0].issue` (ex.: `account_has_transactions`). */
export const businessRule = (issue: string, extra?: Record<string, unknown>) =>
  new ApiError(422, 'BUSINESS_RULE', undefined, [{ ...extra, issue }]);

/** `404 NOT_FOUND`: o recurso não existe no workspace (ou o RLS o esconde). */
export const notFound = () => new ApiError(404, 'NOT_FOUND');
