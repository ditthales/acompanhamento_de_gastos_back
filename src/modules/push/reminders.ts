import { createHash } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { withAnonTx, withUserTx } from '../../db/tx.js';
import { addDays, type IsoDate } from '../../lib/dates.js';
import { PollingQueue } from '../../lib/polling-queue.js';
import { countDue, findDueItems } from '../cycles/due-items.js';
import { dueText } from './due-text.js';
import { enqueuePush } from './outbox.js';
import { claimReminders, listReminderTargets, type ReminderTarget } from './repository.js';
import { getPreferences } from './service.js';

const CHECK_MS = 5 * 60 * 1000;
/** A partir desta hora não avisa mais: fica para o dia seguinte. */
const LAST_HOUR = 22;

interface LocalTime {
  date: IsoDate;
  hour: number;
  minute: number;
}

/** Data e hora de `now` no fuso dado. */
export function localTime(now: Date, timeZone: string): LocalTime {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)!.value;
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    hour: Number(part('hour')),
    minute: Number(part('minute')),
  };
}

/** 23h59 do dia. Se o relógio mudar no meio dele, erra por uma hora, o que não importa aqui. */
const endOfDay = (now: Date, { hour, minute }: LocalTime) =>
  new Date(now.getTime() + (23 * 60 + 59 - (hour * 60 + minute)) * 60_000);

/**
 * O assunto da notificação: a de amanhã substitui a de hoje no aparelho. Leva a pessoa porque duas contas do
 * mesmo aparelho podem dividir um espaço, e o aviso de uma não pode apagar o da outra (BE-213).
 */
const topicOf = (userId: string, workspaceId: string) =>
  `v-${createHash('sha256').update(`${userId}:${workspaceId}`).digest('base64url').slice(0, 16)}`;

/**
 * Os lembretes de vencimento (BE-202): a cada 5 minutos, procura quem já passou da hora escolhida e ainda
 * não foi verificado hoje. No máximo um aviso por dia e por espaço, mesmo com várias instâncias.
 */
export class DueReminders extends PollingQueue {
  constructor(
    private readonly outbox: { wake(): void },
    log: FastifyBaseLogger,
    private readonly now: () => Date = () => new Date(),
  ) {
    super('lembretes', log, CHECK_MS);
  }

  protected async sendAll(): Promise<void> {
    const now = this.now();
    const users = new Map<string, ReminderTarget[]>();
    for (const target of await withAnonTx(listReminderTargets)) {
      users.set(target.user_id, [...(users.get(target.user_id) ?? []), target]);
    }

    let sent = 0;
    for (const [userId, targets] of users) {
      if (this.stopping) break;
      try {
        sent += await this.remind(userId, targets, now);
      } catch (err) {
        // O de uma pessoa não segura o das outras. O dia dela não foi gravado: tenta na próxima volta.
        this.log.error({ err, user_id: userId }, 'lembrete não enviado');
      }
    }
    if (sent > 0) {
      this.log.info({ reminders: sent }, 'lembretes de vencimento na fila');
      this.outbox.wake();
    }
  }

  /** Devolve quantos avisos entraram na fila: até um por espaço. */
  private async remind(userId: string, targets: ReminderTarget[], now: Date): Promise<number> {
    const { timezone, hour } = targets[0]!;
    const local = localTime(now, timezone);
    const today = local.date;
    if (local.hour < hour || local.hour >= LAST_HOUR) return 0;
    // `>=`: quem mudou para um fuso atrasado já teve o aviso deste dia.
    const waiting = targets.filter((t) => !(t.last_date !== null && t.last_date >= today));
    if (waiting.length === 0) return 0;

    return withUserTx(userId, async (tx) => {
      const claimed = await claimReminders(
        tx,
        userId,
        waiting.map((t) => t.workspace_id),
        today,
      );
      if (claimed.length === 0) return 0;

      const preferences = await getPreferences(tx, userId);
      const items = await findDueItems(
        tx,
        targets.map((t) => t.workspace_id),
        addDays(today, preferences.days_before),
        { includeIncome: preferences.include_income },
      );
      const { overdue_count, today_count } = countDue(items, today);

      let sent = 0;
      for (const workspaceId of claimed) {
        const own = items.filter((i) => i.workspace_id === workspaceId);
        const text = dueText(own, today, {
          daysBefore: preferences.days_before,
          showDetails: preferences.show_details,
        });
        if (!text) continue;
        await enqueuePush(tx, userId, {
          ...text,
          path: `/ciclos/${own[0]!.cycle_id}?espaco=${workspaceId}`,
          badge: overdue_count + today_count,
          topic: topicOf(userId, workspaceId),
          expires_at: endOfDay(now, local),
        });
        sent += 1;
      }
      return sent;
    });
  }
}
