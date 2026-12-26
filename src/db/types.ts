// Conversões do `pg`, iguais para toda conexão do processo. Quem abre a sua fora do pool importa este arquivo.
import pg from 'pg';

// bigint (int8) vem como string por padrão. Todos os valores em centavos cabem em Number
// (|valor| ≤ 10^11 < 2^53), então convertemos para number uma vez, aqui.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number(value));
// date: manter 'YYYY-MM-DD' (sem virar Date, que aplicaria o fuso do processo).
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);
