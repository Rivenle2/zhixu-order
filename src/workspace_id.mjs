// Keep opaque host identifiers intact. Only absolute paths can join distinct IDs.
export function stripWorktreePrefix(raw) {
  return String(raw ?? '').trim().replace(/^worktree:/, '');
}

export function normalizeWorkspacePath(raw, fallbackPath = '') {
  for (const candidate of [raw, fallbackPath]) {
    const value = stripWorktreePrefix(candidate);
    const path = value.startsWith('/') ? value : value.replace(/^[^/]+?::(?=\/)/, '');
    if (path.startsWith('/')) return path.replace(/\/+$/, '') || '/';
  }
  return '';
}

export function createWorkspaceRegistry(workspaces = []) {
  const byId = new Map(), byRaw = new Map(), byPath = new Map();
  for (const ws of workspaces) {
    const hostId = stripWorktreePrefix(ws?.id);
    if (!hostId) continue;
    const path = normalizeWorkspacePath(ws.path || ws.wsPath, ws.worktreeId || hostId);
    const entry = { ...ws, hostId, path };
    byId.set(hostId, entry);
    if (path) byPath.set(path, entry);
    for (const raw of [ws.id, ws.worktreeId, ws.workspaceKey, ws.key, ws.rawId, path,
      path && ws.repoId && ws.repoId + '::' + path]) {
      if (!raw) continue;
      byRaw.set(raw, entry);
      byRaw.set(stripWorktreePrefix(raw), entry);
    }
    if (hostId.startsWith('identity:wt2:')) byRaw.set(hostId.slice('identity:'.length), entry);
    if (hostId.startsWith('wt2:')) byRaw.set('identity:' + hostId, entry);
  }
  return { byId, byPath, byRaw };
}

function lookup(raw, fallback, registry) {
  const id = stripWorktreePrefix(raw);
  return registry?.byId.get(id) || registry?.byRaw.get(id)
    || registry?.byPath.get(normalizeWorkspacePath(id, fallback));
}

export function sameWorkspace(wsA, wsB, registry = null, pathA = '', pathB = '') {
  const a = stripWorktreePrefix(wsA), b = stripWorktreePrefix(wsB);
  if (a && a === b) return true;
  const left = lookup(a, pathA, registry), right = lookup(b, pathB, registry);
  if (left?.hostId && left.hostId === right?.hostId) return true;
  const p = left?.path || normalizeWorkspacePath(a, pathA);
  return Boolean(p && p === (right?.path || normalizeWorkspacePath(b, pathB)));
}

export function toHostWorkspaceId(anyWsId, wsPath = '', registry = null) {
  return lookup(anyWsId, wsPath, registry)?.hostId || stripWorktreePrefix(anyWsId);
}
