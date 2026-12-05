import { dbAll, dbFirst, dbRun } from '../database/db.ts';
import { waitUntilSafe } from '../runtime/context.ts';
import { writeLog } from './logger.ts';

export interface JobRecord {
  id: string;
  userId: string;
  jobType: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  progress: number;
  input: Record<string, unknown>;
  result: Record<string, unknown> | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

const activeAbortControllers = new Map<string, AbortController>();

function mapJobRow(row: Record<string, unknown>): JobRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    jobType: String(row.job_type),
    status: row.status as JobRecord['status'],
    progress: Number(row.progress || 0),
    input: JSON.parse(String(row.input_json || '{}')) as Record<string, unknown>,
    result: row.result_json ? (JSON.parse(String(row.result_json)) as Record<string, unknown>) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function createJob(
  userId: string,
  jobType: string,
  input: Record<string, unknown>
): Promise<JobRecord> {
  const id = crypto.randomUUID();
  await dbRun(
    `INSERT INTO jobs (id, user_id, job_type, status, progress, input_json)
     VALUES (?, ?, ?, 'queued', 0, ?)`,
    [id, userId, jobType, JSON.stringify(input)]
  );
  const job = await getJob(id, userId);
  if (!job) {
    throw new Error('Failed to create background job record.');
  }
  return job;
}

export async function getJob(jobId: string, userId?: string): Promise<JobRecord | null> {
  const row = userId
    ? await dbFirst<Record<string, unknown>>('SELECT * FROM jobs WHERE id = ? AND user_id = ?', [jobId, userId])
    : await dbFirst<Record<string, unknown>>('SELECT * FROM jobs WHERE id = ?', [jobId]);
  return row ? mapJobRow(row) : null;
}

export async function listUserJobs(userId: string, limit = 30): Promise<JobRecord[]> {
  const rows = await dbAll<Record<string, unknown>>(
    'SELECT * FROM jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?',
    [userId, limit]
  );
  return rows.map(mapJobRow);
}

export async function updateJobProgress(
  jobId: string,
  progress: number,
  status: JobRecord['status'] = 'running'
): Promise<void> {
  await dbRun(
    "UPDATE jobs SET progress = ?, status = ?, updated_at = datetime('now') WHERE id = ?",
    [Math.min(100, Math.max(0, Math.round(progress))), status, jobId]
  );
}

export async function completeJob(jobId: string, result: Record<string, unknown>): Promise<void> {
  activeAbortControllers.delete(jobId);
  await dbRun(
    "UPDATE jobs SET status = 'completed', progress = 100, result_json = ?, updated_at = datetime('now') WHERE id = ?",
    [JSON.stringify(result), jobId]
  );
}

export async function failJob(jobId: string, errorMessage: string): Promise<void> {
  activeAbortControllers.delete(jobId);
  await dbRun(
    "UPDATE jobs SET status = 'failed', error_message = ?, updated_at = datetime('now') WHERE id = ?",
    [errorMessage, jobId]
  );
  writeLog('WARN', 'Background job failed', { jobId, errorMessage });
}

export async function cancelJob(jobId: string, userId: string): Promise<boolean> {
  const job = await getJob(jobId, userId);
  if (!job) return false;
  if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
    return false;
  }
  const ctrl = activeAbortControllers.get(jobId);
  if (ctrl) {
    ctrl.abort();
    activeAbortControllers.delete(jobId);
  }
  await dbRun("UPDATE jobs SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?", [jobId]);
  return true;
}

export async function enqueueBackgroundJob(
  userId: string,
  jobType: string,
  input: Record<string, unknown>,
  runner: (ctx: { jobId: string; signal: AbortSignal; setProgress: (p: number) => Promise<void> }) => Promise<Record<string, unknown>>
): Promise<JobRecord> {
  const job = await createJob(userId, jobType, input);
  const controller = new AbortController();
  activeAbortControllers.set(job.id, controller);

  const task = (async () => {
    try {
      await updateJobProgress(job.id, 5, 'running');
      const result = await runner({
        jobId: job.id,
        signal: controller.signal,
        setProgress: (p: number) => updateJobProgress(job.id, p, 'running'),
      });
      if (controller.signal.aborted) return;
      await completeJob(job.id, result);
    } catch (err) {
      if (controller.signal.aborted) return;
      await failJob(job.id, err instanceof Error ? err.message : 'Job execution failed');
    }
  })();

  waitUntilSafe(task);
  return job;
}
