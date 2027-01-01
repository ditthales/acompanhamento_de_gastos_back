import { expect, it } from 'vitest';
import { asAppUser, asOwner } from './helpers/db.js';

it('os helpers usam o banco deste processo, e não o modelo (BE-219)', async () => {
  const mine = `gastos_w${process.env.VITEST_POOL_ID}`;
  const query = 'SELECT current_database() AS name';
  expect((await asOwner<{ name: string }>(query)).rows).toEqual([{ name: mine }]);
  expect((await asAppUser(null, (c) => c.query(query))).rows).toEqual([{ name: mine }]);
});
