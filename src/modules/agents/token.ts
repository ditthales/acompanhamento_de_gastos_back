import { createHash, randomBytes } from 'node:crypto';

/** Todo token de agente começa assim, para ser reconhecido (e achado, se vazar) à primeira vista. */
export const AGENT_TOKEN_PREFIX = 'agt_';

export const createAgentToken = (): string =>
  AGENT_TOKEN_PREFIX + randomBytes(32).toString('base64url');

export const hashAgentToken = (token: string): Buffer =>
  createHash('sha256').update(token).digest();
