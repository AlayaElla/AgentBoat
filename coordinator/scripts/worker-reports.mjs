export const reportWait = 30 * 60_000;
export const escalationWait = 2 * 60 * 60_000;
export const parseOrcaTime = value => Date.parse(typeof value === 'string' ? value.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2Z') : '');

export function workerReport(message) {
  if (message.type !== 'worker_done' || typeof message.id !== 'string' || !message.id) return;
  let payload = message.payload;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { payload = undefined; }
  }
  if (payload?._orcaLifecycleRejection) return;
  const sender = message.from_handle ?? message.from;
  const from = typeof sender === 'string' ? sender : '';
  const at = parseOrcaTime(message.created_at);
  return {
    id: message.id, from, body: message.body || message.subject || '', runId: message.run_id,
    outcome: typeof payload?.outcome === 'string' ? payload.outcome : undefined,
    taskId: typeof payload?.taskId === 'string' ? payload.taskId : undefined,
    dispatchId: typeof payload?.dispatchId === 'string' ? payload.dispatchId : from.startsWith('dispatch:') ? from.slice(9) : undefined,
    at: Number.isFinite(at) ? at : undefined
  };
}

export function reportSubmitted(report, submission, observedAfterReport = false) {
  return !!(report.runId && report.taskId && report.dispatchId) && Array.isArray(submission.executions) && submission.executions.some(e => {
    const at = e?.submittedAt === undefined ? submission.at : Date.parse(e.submittedAt);
    return e?.runId === report.runId && e.taskId === report.taskId && e.dispatchId === report.dispatchId &&
      Number.isFinite(at) && (Number.isFinite(report.at) ? at >= report.at : observedAfterReport);
  });
}

export function projectSubmissions(project) {
  const submissions = project.tasks.map(task => ({ at: Date.parse(task.submittedAt), executions: task.executions }));
  if (Array.isArray(project.settledExecutions) && project.settledExecutions.length) {
    submissions.push({ at: NaN, executions: project.settledExecutions });
  }
  if (Array.isArray(project.requests)) {
    for (const r of project.requests) {
      const sub = r?.submission;
      if (Array.isArray(sub?.executions) && sub.executions.length) {
        submissions.push({ at: Date.parse(sub.submittedAt), executions: sub.executions });
      }
    }
  }
  return submissions;
}
