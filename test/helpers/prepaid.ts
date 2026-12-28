import type { App } from '../../src/app.js';
import { login } from './app.js';

export interface Card {
  id: string;
  name: string;
  balance_cents: number;
  last_checked_on: string | null;
  next_topup_on: string | null;
  overdue_topup_on: string | null;
  per_day_cents: number | null;
  archived_at: string | null;
}

export interface Movement {
  id: string;
  kind: string;
  amount_cents: number;
  occurred_on: string;
  description: string | null;
}

export interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** Chama as rotas de um espaço como um usuário. `ok` espera sucesso e devolve o corpo. */
export function client(app: App, ws: { id: string }, user: { id: string }) {
  const call = async (method: Method, path: string, payload?: object) =>
    app.inject({
      method,
      url: `/v1/workspaces/${ws.id}${path}`,
      headers: await login(user),
      ...(payload && { payload }),
    });
  const ok = async <T>(method: Method, path: string, payload?: object): Promise<T> => {
    const res = await call(method, path, payload);
    if (res.statusCode >= 300) throw new Error(`${method} ${path}: ${res.statusCode} ${res.body}`);
    return (res.body ? res.json() : undefined) as T;
  };
  return { call, ok };
}

export type Client = ReturnType<typeof client>;
type Response = Awaited<ReturnType<Client['call']>>;

/** Status, código e o motivo (`details[0].issue`) de uma resposta de erro. */
export const errorOf = (res: Response) => {
  const { error } = res.json<ErrorBody>();
  return [res.statusCode, error.code, error.details?.[0]?.issue];
};
