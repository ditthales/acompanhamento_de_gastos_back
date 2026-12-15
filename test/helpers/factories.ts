/**
 * Fábricas de dados para os testes. As próximas issues vão preenchendo:
 *   - makeUser (BE-003, via bootstrap_user)
 *   - makeWorkspace, makePerson (BE-023 em diante)
 *   - makeAccount, makeCategory (BE-030 em diante)
 *   - makeCycle, makeTransaction (BE-050 em diante)
 * Todas gravam com asOwner() (test/helpers/db.ts) e devolvem a linha criada.
 */
export interface TestUser {
  id: string;
  email: string;
}
