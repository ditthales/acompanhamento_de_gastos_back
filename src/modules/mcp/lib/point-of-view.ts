// De quem são os números (BE-207). "Eu" e "minha parte" são sempre da pessoa "eu" do espaço, que é quem o
// criou (D-038). Um membro também conecta o agente dele, e aí quem pergunta é outra pessoa.
import { z } from 'zod';
import type { WsCtx } from '../../../plugins/workspace.js';
import { findCreator } from '../../workspaces/repository.js';
import { userText } from './fields.js';

export const PointOfView = z
  .object({
    is_connected_user: z.literal(false),
    user_text: userText({ person: z.string().nullable() }),
  })
  .describe(
    'Só vem quando quem pergunta não é a pessoa de quem são os números. "Eu", "minha parte", "me deve" ' +
      'e "eu devo" (campos `my_…`, `i_…` e `…_me`) são desta pessoa, e não de quem pergunta. Diga o ' +
      'nome dela na resposta. Quem pergunta pode aparecer aqui como uma das outras pessoas.',
  );

/** `undefined` quando quem autorizou o agente é quem criou o espaço. */
export async function findPointOfView({
  tx,
  ws,
  userId,
}: WsCtx): Promise<z.output<typeof PointOfView> | undefined> {
  const creator = await findCreator(tx, ws.id);
  if (creator.user_id === userId) return undefined;
  return { is_connected_user: false, user_text: { person: creator.self_person_name } };
}
