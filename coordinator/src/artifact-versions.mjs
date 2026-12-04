export function artifactTitle({ label, version }) {
  return label === version || label.endsWith(' ' + version) ? label : label + ' · ' + version;
}

function orderedArtifacts(tasks) {
  // Older records have no registration time. Keep them behind dated versions, in append order on ties.
  return tasks.flatMap(task => task.artifacts.map(artifact => ({
    task, artifact, registered: Date.parse(artifact.registeredAt) || 0,
    legacyTime: artifact.registeredAt ? 0 : Date.parse(task.updatedAt) || 0
  }))).reverse().sort((a, b) => b.registered - a.registered || b.legacyTime - a.legacyTime);
}

export function latestTaskArtifacts(tasks) {
  const newest = new Map();
  for (const { task, artifact } of orderedArtifacts(tasks)) {
    if (!newest.has(task)) newest.set(task, artifact);
  }
  return [...newest].filter(([, artifact]) => !artifact.expired);
}

export function currentArtifactIds(task) {
  const ids = new Set([...task.acceptance, ...task.decisions].flatMap(item => item.artifactIds ?? []));
  const entries = orderedArtifacts([task]);
  const newest = entries[0]?.artifact;
  const seen = new Set();
  for (const { artifact } of entries) {
    if (artifact !== newest && (!newest.registeredAt || artifact.registeredAt !== newest.registeredAt)) break;
    if (!seen.has(artifact.url)) ids.add(artifact.id);
    seen.add(artifact.url);
  }
  return ids;
}
