// PostgreSQL-backed job queue (pg-boss) for screenshot, analytics and test-run jobs.
import { PgBoss } from "pg-boss";
import { config } from "../config.js";

export const QUEUES = {
  visual: "visual-run",
  analytics: "analytics-run",
  testRun: "test-run",
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

let boss: PgBoss | null = null;

export async function startQueue(): Promise<PgBoss> {
  if (boss) return boss;
  const b = new PgBoss({ connectionString: config.DATABASE_URL, schema: "pgboss" });
  b.on("error", (err) => console.error("[queue]", err));
  await b.start();
  for (const name of Object.values(QUEUES)) {
    await b.createQueue(name, { retryLimit: 0, expireInSeconds: 60 * 30 }).catch(() => undefined);
  }
  boss = b;
  return b;
}

export async function enqueue(name: QueueName, data: { id: string }): Promise<void> {
  const b = await startQueue();
  await b.send(name, data);
}

export async function registerWorker(name: QueueName, handler: (id: string) => Promise<void>): Promise<void> {
  const b = await startQueue();
  await b.work<{ id: string }>(name, { localConcurrency: config.WORKER_CONCURRENCY, pollingIntervalSeconds: 1 }, async (jobs) => {
    for (const job of jobs) {
      try {
        await handler(job.data.id);
      } catch (err) {
        console.error(`[queue] ${name} job ${job.data.id} crashed`, err);
      }
    }
  });
}

export async function stopQueue(): Promise<void> {
  if (boss) await boss.stop({ graceful: true, timeout: 10_000 }).catch(() => undefined);
  boss = null;
}
