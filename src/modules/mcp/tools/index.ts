import type { Tool } from '../tool.js';
import { acertos } from './acertos.js';
import { buscarLancamentos } from './buscar-lancamentos.js';
import { faturas } from './faturas.js';
import { gastosPorCategoria } from './gastos-por-categoria.js';
import { historicoDeAlteracoes } from './historico-de-alteracoes.js';
import { listarCadastros } from './listar-cadastros.js';
import { listarCiclos } from './listar-ciclos.js';
import { orcamentos } from './orcamentos.js';
import { parcelamentos } from './parcelamentos.js';
import { prePagos } from './pre-pagos.js';
import { previsaoDosCiclos } from './previsao-dos-ciclos.js';
import { recorrentes } from './recorrentes.js';
import { reservas } from './reservas.js';
import { resumoDoCiclo } from './resumo-do-ciclo.js';
import { saldosDePessoas } from './saldos-de-pessoas.js';
import { vencimentos } from './vencimentos.js';

/** Todas as ferramentas, na ordem em que o agente as vê. */
export const TOOLS: readonly Tool[] = [
  resumoDoCiclo,
  vencimentos,
  previsaoDosCiclos,
  buscarLancamentos,
  gastosPorCategoria,
  faturas,
  orcamentos,
  recorrentes,
  parcelamentos,
  saldosDePessoas,
  acertos,
  reservas,
  prePagos,
  historicoDeAlteracoes,
  listarCiclos,
  listarCadastros,
];
