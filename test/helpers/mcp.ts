import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { App } from '../../src/app.js';
import { login } from './app.js';

export const mcpUrl = (workspaceId: string) => `/mcp/workspaces/${workspaceId}`;

/** Cria um token de agente pela API, como a tela faz. */
export async function agentToken(
  app: App,
  user: { id: string },
  workspaceId: string,
): Promise<{ id: string; token: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/v1/workspaces/${workspaceId}/agent-grants`,
    headers: await login(user),
    payload: { name: 'Agente de teste' },
  });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json();
}

/** Um cliente MCP de verdade (o do SDK) ligado ao app por `inject`, sem abrir porta. */
export async function connectAgent(app: App, workspaceId: string, token: string): Promise<Client> {
  const client = new Client({ name: 'teste', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://localhost${mcpUrl(workspaceId)}`),
    {
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const payload = await req.text();
        const res = await app.inject({
          method: req.method as 'GET' | 'POST' | 'DELETE',
          url: new URL(req.url).pathname,
          headers: { ...Object.fromEntries(req.headers), authorization: `Bearer ${token}` },
          ...(payload ? { payload } : {}),
        });
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) headers.set(name, String(value));
        const empty = res.statusCode === 202 || res.statusCode === 204;
        return new Response(empty ? null : res.body, { status: res.statusCode, headers });
      },
    },
  );
  await client.connect(transport);
  return client;
}
