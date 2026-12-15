/**
 * TODO(BE-004): `withUserTx(userId, fn)` abre uma transação no pool, executa
 * `SET LOCAL app.user_id = <userId>` e entrega a conexão para `fn`.
 * Commit se `fn` resolver, rollback se lançar.
 */
export {};
