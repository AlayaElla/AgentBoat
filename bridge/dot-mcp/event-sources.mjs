import { watch } from 'node:fs';
import path from 'node:path';
import { alert, attention, canonical, kinds, milestone, states } from './event-schema.mjs';
import { tailAlerts } from './event-files.mjs';
import { alertData } from './push-event.mjs';

export function createSources({ requestBridge, file, pollMs, workspaceName, sender, emit, now, error }) {
  let watcher, fallback, timer, cards, polling, tail, wantMilestones = false;
  const projects = new Map(), cooldown = new Map();
  const key = (p, t, i) => JSON.stringify([p, t, i]);
  const muted = (p, t, i) => cooldown.get(key(p, t, i)) > now();
  function feedback(p, t, i) {
    if (!timer) return;
    cooldown.set(key(p, t, i), now() + 10_000);
    cooldown.set(key(p, t), now() + 10_000);
    // The regular 15s interval can miss the entire cooldown. Refresh after any older in-flight read.
    const generation = timer;
    if (!polling) void poll();
    else void polling.then(() => { if (timer === generation) void poll(); });
  }
  async function read(name, input = {}) {
    const reply = await requestBridge(name, input);
    const data = reply?.ok === true ? reply.result?.result : reply;
    if (!data || data.error || reply.ok === false) throw Error('Source unavailable');
    return data;
  }

  function updateCards(overview) {
    const names = new Map(overview.projects.map(p => [p.id, p.name]));
    const counts = Object.fromEntries(kinds.map(k => [k, 0]));
    const rows = overview.attention.filter(a => kinds.includes(a.kind) && names.has(a.projectId));
    for (const row of rows) counts[row.kind]++;
    const next = new Map();
    for (const row of rows) {
      const { projectId, taskId, itemId, title, summary, kind } = row;
      const id = key(projectId, taskId, itemId) + kind;
      const fingerprint = canonical(row);
      next.set(id, fingerprint);
      if (!cards || cards.get(id) === fingerprint || muted(projectId, taskId, itemId)) continue;
      emit(attention, { workspaceName, action: cards.has(id) ? 'updated' : 'added', counts,
        projectId, projectName: names.get(projectId), taskId, itemId, title, summary, kind });
    }
    cards = next;
  }

  async function updateProject(p, generation) {
    const previous = projects.get(p.id);
    if (previous && p.revision != null && previous.revision === p.revision) return;
    const { project } = await read('project.agent.read', { projectId: p.id });
    if (timer !== generation || !wantMilestones || (p.revision != null && project.revision !== p.revision)) return;
    const tasks = new Map();
    for (const task of project.tasks) {
      const { id, title, state } = task;
      tasks.set(id, state);
      const before = previous?.tasks.get(id) ?? '';
      if (!previous || before === state || !states.includes(state) || muted(p.id, id)) continue;
      emit(milestone, { workspaceName, projectId: p.id, projectName: p.name, taskId: id,
        title, previousState: before, currentState: state, summary: task.progress || task.summary || title });
    }
    projects.set(p.id, { revision: project.revision, tasks });
  }

  async function snapshot(generation) {
    const overview = await read('workspace.overview.brief');
    if (timer !== generation) return;
    for (const [id, until] of cooldown) if (until <= now()) cooldown.delete(id);
    updateCards(overview);
    if (!wantMilestones) return;
    const ids = new Set(overview.projects.map(p => p.id));
    for (const id of projects.keys()) if (!ids.has(id)) projects.delete(id);
    for (const project of overview.projects) {
      if (timer !== generation || !wantMilestones) return;
      try { await updateProject(project, generation); } catch { error('project_read'); }
    }
  }
  function poll() {
    if (!timer) return;
    if (!polling) {
      const generation = timer;
      polling = snapshot(generation).catch(() => error('overview_read')).finally(() => {
        if (timer === generation) polling = null;
      });
    }
    return polling;
  }

  function drain() {
    try { tail?.(); } catch { error('queue_read'); }
  }
  function monitor() {
    try {
      tail ??= tailAlerts(file, input => emit(alert, alertData(input, workspaceName, sender)));
      if (!watcher) {
        watcher = watch(path.dirname(file), { persistent: false }, (_, name) => {
          if (!name || name === path.basename(file)) drain();
        });
        watcher.on('error', () => { watcher?.close(); watcher = undefined; });
      }
    } catch { error('queue_watch'); }
    drain();
  }
  function sync(names) {
    const startMilestones = !wantMilestones && names.has(milestone);
    wantMilestones = names.has(milestone);
    if (!wantMilestones) projects.clear();
    if (wantMilestones || names.has(attention)) {
      if (!timer) {
        timer = setInterval(poll, pollMs).unref();
        void poll();
      } else if (startMilestones) void poll();
    } else {
      clearInterval(timer);
      timer = cards = polling = undefined;
      projects.clear();
      cooldown.clear();
    }
    if (names.has(alert)) {
      if (!fallback) {
        fallback = setInterval(monitor, 5000).unref();
        monitor();
      }
    } else {
      clearInterval(fallback);
      watcher?.close();
      watcher = fallback = tail = undefined;
    }
  }
  return { sync, poll, drain, feedback };
}
