import { readStoredJsonSet, writeStoredJsonSet } from './mobile-appearance.mjs';

const storageKey = (engine) => engine === 'codex' ? 'rc:codexPinnedProjects' : 'agy_remote_pinned_projects_v1';

export function loadPinnedProjects(engine) {
  return readStoredJsonSet(storageKey(engine));
}

export function toggleProjectPin(engine, ids, projectId) {
  if (!projectId) return;
  if (ids.has(projectId)) ids.delete(projectId);
  else ids.add(projectId);
  writeStoredJsonSet(storageKey(engine), ids);
}

// Partition the display order only. The desktop order and chat allocation stay intact.
export function pinnedProjectsFirst(projects, ids) {
  if (!ids?.size || !Array.isArray(projects)) return projects;
  const pinned = [], rest = [];
  for (const project of projects) {
    const id = project?.projectId ?? project?.id;
    (id && ids.has(id) ? pinned : rest).push(project);
  }
  return pinned.concat(rest);
}
