import { sql } from 'kysely';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { createAgentBindings } from '../agent/bindings.ts';
import { leasedStatuses } from '../queue/next-due.ts';

type AgentDependencies = Awaited<ReturnType<typeof createAgentBindings>>;

export class AgentWorker {
  readonly db: Database;
  readonly workspaceId?: string;
  readonly #load: () => Promise<AgentDependencies>;
  #dependencies: Promise<AgentDependencies> | null = null;
  constructor(
    db: Database,
    dependencies: AgentDependencies | (() => Promise<AgentDependencies>),
    workspaceId?: string,
  ) {
    this.db = db;
    this.#load =
      typeof dependencies === 'function' ? dependencies : () => Promise.resolve(dependencies);
    this.workspaceId = workspaceId;
  }
  #loaded() {
    this.#dependencies ??= this.#load().catch((error: unknown) => {
      this.#dependencies = null;
      throw error;
    });
    return this.#dependencies;
  }
  private async workspaces(grace: number) {
    let selection = this.db
      .selectFrom('agent_runs')
      .select('workspace_id')
      .select(sql<Date>`min(available_at)`.as('due'))
      .where((eb) =>
        eb.or([
          eb.and([
            eb('status', 'in', policy.task_queue.claimable),
            eb(
              'available_at',
              '<=',
              sql<Date>`clock_timestamp() - ${policy.agent.unclaimed_grace_seconds} * interval '1 second'`,
            ),
          ]),
          eb.and([
            eb('status', 'in', leasedStatuses),
            eb('lease_expires_at', '<=', sql<Date>`clock_timestamp()`),
          ]),
          eb.and([
            eb('status', '=', 'cancelled'),
            eb.exists(
              eb
                .selectFrom('agent_model_attempts')
                .select('id')
                .whereRef('agent_model_attempts.run_id', '=', 'agent_runs.id')
                .whereRef('agent_model_attempts.workspace_id', '=', 'agent_runs.workspace_id')
                .where('outcome', '=', 'dispatched')
                .where(
                  'deadline_at',
                  '<=',
                  sql<Date>`clock_timestamp() - ${grace} * interval '1 second'`,
                ),
            ),
          ]),
        ]),
      );
    if (this.workspaceId) selection = selection.where('workspace_id', '=', this.workspaceId);
    const rows = await selection
      .groupBy('workspace_id')
      .orderBy('due')
      .orderBy('workspace_id')
      .limit(policy.agent.recovery_batch_size)
      .execute();
    return rows.map((row) => row.workspace_id);
  }
  async nextDue(): Promise<Date | null> {
    const row = await this.db
      .selectFrom('agent_runs')
      .select((eb) => [
        eb.fn
          .min('available_at')
          .filterWhere('status', 'in', policy.task_queue.claimable)
          .as('unclaimed'),
        eb.fn.min('lease_expires_at').filterWhere('status', 'in', leasedStatuses).as('expires'),
      ])
      .where('status', 'in', [...policy.task_queue.claimable, ...leasedStatuses])
      .$if(this.workspaceId !== undefined, (q) => q.where('workspace_id', '=', this.workspaceId!))
      .executeTakeFirst();
    const cancelled = await this.db
      .selectFrom('agent_model_attempts as a')
      .innerJoin('agent_runs as r', (join) =>
        join.onRef('r.id', '=', 'a.run_id').onRef('r.workspace_id', '=', 'a.workspace_id'),
      )
      .select((eb) => eb.fn.min('a.deadline_at').as('deadline'))
      .where('r.status', '=', 'cancelled')
      .where('a.outcome', '=', 'dispatched')
      .$call((q) => {
        const { workspaceId } = this;
        return workspaceId === undefined ? q : q.where('a.workspace_id', '=', workspaceId);
      })
      .executeTakeFirst();
    const due = [
      row?.unclaimed
        ? new Date(row.unclaimed).getTime() + policy.agent.unclaimed_grace_seconds * 1000
        : null,
      row?.expires ? new Date(row.expires).getTime() : null,
      cancelled?.deadline ? new Date(cancelled.deadline).getTime() : null,
    ].filter((time) => time !== null);
    return due.length ? new Date(Math.min(...due)) : null;
  }
  /**
   * Turns execute only inside the browser's request; this lane never runs one.
   * It ends turns whose process stopped or that no stream claimed, and closes
   * cancelled turns' outstanding model attempts.
   */
  async runOnce() {
    const { queue, models, settings } = await this.#loaded();
    const workspaces = await this.workspaces(settings.leaseMarginSeconds);
    const recovered = await queue.recover(
      workspaces,
      policy.agent.recovery_batch_size,
      policy.agent.unclaimed_grace_seconds,
      (db, run) => models.reconcile(db, run),
    );
    await models.recoverCancelled(
      workspaces,
      policy.agent.recovery_batch_size,
      settings.leaseMarginSeconds,
    );
    return recovered;
  }
}
