export const meta = {
  purpose:
    "Which job runs failed recently and why: for each failed run, the job, when it started, how long it ran, the run's state message, and for each failing task its key, state and error (and the start of its stack trace). Counts failures by job.",
  params: {
    days: "how far back, default 7",
    job: "a job id or a job name, optional",
    max: "most failed runs examined in detail, default 10",
    trace: "characters of stack trace kept per task, default 600",
  },
  returns:
    "{since, completed, failed, byJob:[{job, jobId, failed}], runs:[{runId, jobId, job, started, seconds, state, message, url, tasks:[{key, runId, state, message, error, trace}]}], skipped, errors}",
  example: 'await scripts.run("job-failures", { days: 3 })',
};

const BAD = new Set(["FAILED", "TIMEDOUT", "INTERNAL_ERROR"]);
const failed = (s) => BAD.has(s?.result_state) || s?.life_cycle_state === "INTERNAL_ERROR";

export default async function ({ databricks }, { days = 7, job, max = 10, trace = 600 } = {}) {
  const errors = {};
  const since = Date.now() - days * 86_400_000;
  const args = ["jobs", "list-runs", "--completed-only", "--start-time-from", String(since), "--limit", "500"];
  if (job != null && job !== "") {
    let id = /^\d+$/.test(String(job)) ? String(job) : null;
    if (!id) {
      const r = await databricks.json("jobs", "list", "--name", String(job));
      const arr = Array.isArray(r) ? r : r?.jobs ?? [];
      id = arr[0]?.job_id != null ? String(arr[0].job_id) : null;
      if (!id) return { since: new Date(since).toISOString(), completed: 0, failed: 0, byJob: [], runs: [], errors: { job: `no job named ${job}` } };
    }
    args.push("--job-id", id);
  }
  const r = await databricks.json(...args);
  const runs = Array.isArray(r) ? r : r?.runs ?? [];
  const bad = runs.filter((x) => failed(x.state)).sort((a, b) => (b.start_time ?? 0) - (a.start_time ?? 0));
  const by = new Map();
  for (const x of bad) {
    const k = String(x.job_id);
    by.set(k, { job: x.run_name ?? null, jobId: x.job_id, failed: (by.get(k)?.failed ?? 0) + 1 });
  }
  const detail = await Promise.all(
    bad.slice(0, max).map(async (x) => {
      const row = { runId: x.run_id, jobId: x.job_id, job: x.run_name ?? null, started: x.start_time ? new Date(x.start_time).toISOString() : null, seconds: x.start_time && x.end_time ? Math.round((x.end_time - x.start_time) / 1000) : null, state: x.state?.result_state ?? x.state?.life_cycle_state, message: x.state?.state_message ?? null, url: x.run_page_url ?? null, tasks: [] };
      try {
        const full = await databricks.json("jobs", "get-run", String(x.run_id));
        const tasks = (full.tasks ?? []).filter((t) => failed(t.state));
        row.tasks = await Promise.all(
          tasks.map(async (t) => {
            const o = { key: t.task_key, runId: t.run_id, state: t.state?.result_state ?? t.state?.life_cycle_state, message: t.state?.state_message ?? null, attempt: t.attempt_number ?? 0, error: null, trace: null };
            try {
              const out = await databricks.json("jobs", "get-run-output", String(t.run_id));
              o.error = out.error ?? null;
              o.trace = out.error_trace ? String(out.error_trace).slice(0, trace) : null;
            } catch (e) {
              o.outputError = e.message.slice(0, 200);
            }
            return o;
          }),
        );
      } catch (e) {
        row.detailError = e.message.slice(0, 200);
      }
      return row;
    }),
  );
  return { since: new Date(since).toISOString(), completed: runs.length, failed: bad.length, byJob: [...by.values()].sort((a, b) => b.failed - a.failed), runs: detail, skipped: Math.max(0, bad.length - max), errors };
}
