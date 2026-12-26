import type { Tool } from '../tool.js';
import { listarCiclos } from './listar-ciclos.js';

/** Todas as ferramentas, na ordem em que o agente as vê. */
export const TOOLS: readonly Tool[] = [listarCiclos];
