import type { Sql } from "@/lib/db";

export const SCOUT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const LEASE_SECONDS = 180;

export type ScoutJob = {
  id: string;
  status: "queued" | "running" | "completed" | "failed";
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
};

export function scoutWakeupId(now: number | Date = Date.now()): string {
  const millis = now instanceof Date ? now.getTime() : now;
  return "scout-" + Math.floor(millis / SCOUT_INTERVAL_MS);
}

export function isScoutWorkerAuthorized(request: Request, expectedSecret: string, production: boolean): boolean {
  if (!expectedSecret) return !production;
  const authorization = request.headers.get("authorization") ?? "";
  const bearer = /^Bearer\\s+(.+)$/i.exec(authorization)?.[1]?.trim();
  const supplied = request.headers.get("x-axon-scout")
    ?? bearer
    ?? new URL(request.url).searchParams.get("secret")
    ?? "";
  return supplied === expectedSecret;
}

export async function enqueueScoutWakeup(sql: Sql, now: Date = new Date()): Promise<{ id: string; status: string }> {
  const id = scoutWakeupId(now);
  const inserted = await sql<{ id: string; status: string }>`
    insert into scout_jobs (id, kind, status, available_at)
    values (${id}, 'catalog_refresh', 'queued', ${now.toISOString()})
    on conflict (id) do nothing
    returning id, status
  `;
  if (inserted[0]) return inserted[0];
  const existing = await sql<{ id: string; status: string }>`
    select id, status from scout_jobs where id = ${id} limit 1
  `;
  if (!existing[0]) throw new Error("Scout wake-up could not be persisted.");
  return existing[0];
}

/** Atomic claim; expired leases can be recovered after a worker crash. */
export async function claimScoutWakeup(sql: Sql, workerId: string): Promise<ScoutJob | null> {
  const rows = await sql<ScoutJob>`
    with expired_exhausted as (
      update scout_jobs
      set status = 'failed',
          lease_owner = null,
          lease_until = null,
          last_error = case when last_error = '' then 'Worker lease expired after the final attempt.' else last_error end,
          updated_at = now()
      where status = 'running'
        and lease_until < now()
        and attempts >= max_attempts
      returning id
    ),
    candidate as (
      select id
      from scout_jobs
      where attempts < max_attempts
        and available_at <= now()
        and (status = 'queued' or (status = 'running' and lease_until < now()))
      order by created_at asc
      for update skip locked
      limit 1
    )
    update scout_jobs as job
    set status = 'running',
        attempts = job.attempts + 1,
        lease_owner = ${workerId},
        lease_until = now() + (${LEASE_SECONDS} * interval '1 second'),
        updated_at = now()
    from candidate
    where job.id = candidate.id
    returning job.id, job.status, job.attempts, job.max_attempts, job.lease_owner
  `;
  return rows[0] ?? null;
}

export async function completeScoutWakeup(sql: Sql, jobId: string, workerId: string): Promise<void> {
  const rows = await sql<{ id: string }>`
    update scout_jobs
    set status = 'completed', lease_owner = null, lease_until = null,
        completed_at = now(), updated_at = now(), last_error = ''
    where id = ${jobId} and status = 'running' and lease_owner = ${workerId}
    returning id
  `;
  if (!rows[0]) throw new Error("Scout job lease was lost before completion.");
}

export async function failScoutWakeup(sql: Sql, jobId: string, workerId: string, error: string): Promise<void> {
  const rows = await sql<{ id: string }>`
    update scout_jobs
    set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
        available_at = case when attempts >= max_attempts then available_at else now() + interval '1 minute' end,
        lease_owner = null, lease_until = null,
        last_error = ${error.slice(0, 500)}, updated_at = now()
    where id = ${jobId} and status = 'running' and lease_owner = ${workerId}
    returning id
  `;
  if (!rows[0]) throw new Error("Scout job lease was lost before failure was recorded.");
}
