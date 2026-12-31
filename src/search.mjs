import { engineLabels, normalizeAgentId } from './agent_identity.mjs';
import os from 'node:os';
import path from 'node:path';
import { sameWorkspace } from './workspace_id.mjs';

const noiseTitle = /^(?:早间打招呼|午间打招呼|晚间打招呼|【定时巡检】|\/plan\s|请完整阅读当前目录|只根据记录回答|按标准答案判|兼容性测试)/i;
const cleanPath = value => String(value || '').replace(/\/+$/, '') || (value ? '/' : '');
const systemTemp = cleanPath(os.tmpdir());
const within = (value, parent) => Boolean(parent && (value === parent || value.startsWith(parent === '/' ? '/' : parent + '/')));

export function tokenizeQuery(raw) {
  return [...new Set(String(raw || '').toLowerCase().split(/\s+/u).filter(Boolean))];
}

export function isOrcaBotSession(session, workspacePath = '') {
  if (!session) return false;
  return Boolean(session.isBot) || [
    session.worktreeId, session.workspaceId, session.wsPath, session.launchDirectory, session.cwd, workspacePath,
  ].some(value => String(value || '').includes('/.orca/bots/'));
}

export function searchIgnorePatterns(profile = {}) {
  return [profile.searchIgnorePatterns, profile.ignoreTitlePatterns].flatMap(values =>
    Array.isArray(values) ? values : []).flatMap(value => {
    try { return [new RegExp(value, 'i')]; } catch { return []; }
  });
}

export function isSearchNoiseSession(item, extraIgnorePatterns = [], excludeWorkerBySid = () => false) {
  const structured = item.structuredSession || {};
  const sid = item.structuredSessionId || structured.sessionId || item.sessionId;
  const directories = [item.cwd, item.wsPath, item.launchDirectory].filter(Boolean);
  const titles = [item.title, item.providerTitle].map(title => String(title || '').trim());
  return String(item.agent || '').toLowerCase() === 'hermes'
    || isOrcaBotSession(item) || isOrcaBotSession(structured)
    || Boolean(sid && excludeWorkerBySid(sid, item))
    || directories.some(dir => {
      const normalized = path.normalize(dir);
      return /^\/(?:private\/)?(?:tmp|var\/folders)(?:\/|$)/.test(normalized) || within(normalized, systemTemp);
    })
    || titles.some(title => /^home$/i.test(title) || noiseTitle.test(title) ||
      extraIgnorePatterns.some(pattern => {
        try { return new RegExp(pattern, 'i').test(title); } catch { return false; }
      }));
}

const normalizeSearchText = value => String(value || '').replace(/\[\[|\]\]/g, '').toLowerCase();

export function scoreTextMatch(fields, tokens, rawQuery) {
  if (!tokens.length) return 0;
  const title = normalizeSearchText(fields.title);
  const original = normalizeSearchText(fields.providerTitle);
  const summary = [fields.summary, fields.waitPerson, fields.ws, fields.wsPath, fields.agent, fields.engine, fields.selectedAgent, fields.selectedEngine].map(normalizeSearchText);
  const snippet = normalizeSearchText(fields.snippet);
  const matched = group => tokens.every(token => group.some(value => value.includes(token)));
  if (!matched([title, original, ...summary, snippet])) return 0;
  const phrase = String(rawQuery || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (phrase && title.replace(/\s+/g, ' ').includes(phrase)) return 100;
  if (matched([title])) return 90;
  if (matched([title, original])) return 75;
  if (matched([title, original, ...summary])) return 55;
  return 30;
}

export function extractSearchSnippet(text, tokens) {
  const value = String(text || '');
  const lower = value.toLowerCase();
  const positions = tokens.map(token => lower.indexOf(token)).filter(index => index >= 0);
  if (!positions.length) return '';
  const start = Math.max(0, Math.min(...positions) - 55);
  const end = Math.min(value.length, start + 240);
  return (start ? '…' : '') + value.slice(start, end) + (end < value.length ? '…' : '');
}

function mainRepoPath(value) {
  return cleanPath(value).split(/\/(?:\.claude\/worktrees|\.worktrees|\.orca\/worktrees)\//)[0];
}

export function resolveWorkspaceForCwd(cwd, wsByPath = new Map(), workspaces = []) {
  if (!cwd) return null;
  const target = cleanPath(cwd);
  const exact = wsByPath.get(target) || workspaces.find(ws => cleanPath(ws.path) === target);
  if (exact) return exact;
  const candidates = workspaces.length ? workspaces : [...wsByPath.values()];
  const ancestor = candidates.filter(ws => within(target, cleanPath(ws.path)))
    .sort((a, b) => cleanPath(b.path).length - cleanPath(a.path).length)[0]
    || wsByPath.get(mainRepoPath(target));
  if (ancestor) return ancestor;
  const repoName = /\/\.worktrees\/([^/]+)\//.exec(target)?.[1];
  if (!repoName) return null;
  const matchingRepos = candidates.filter(ws =>
    path.basename(cleanPath(ws.path)) === repoName && ws.isMainWorktree !== false);
  return matchingRepos.length === 1 ? matchingRepos[0] : null;
}

export function matchesSearchWorkspace(item, wsFilter, wsPath, registry) {
  if (!wsFilter || wsFilter === '__all__') return true;
  if (sameWorkspace(item.workspaceId, wsFilter, registry, item.wsPath, wsPath)) return true;
  const targetRepo = registry?.byPath.get(cleanPath(wsPath))?.repoId;
  const itemRepo = registry?.byPath.get(cleanPath(item.wsPath))?.repoId;
  if (targetRepo && targetRepo === itemRepo) return true;
  const paths = [item.wsPath, item.cwd].map(cleanPath).filter(Boolean);
  return paths.some(value => within(value, cleanPath(wsPath)) ||
    Boolean(wsPath && mainRepoPath(value) === mainRepoPath(wsPath)) ||
    mainRepoPath(value).endsWith('/' + wsFilter)) || item.ws === wsFilter;
}

function timeSeconds(value) {
  const numeric = Number(value);
  return numeric ? Math.floor(numeric > 1e11 ? numeric / 1000 : numeric)
    : Math.floor((Date.parse(value) || 0) / 1000);
}

export function searchIdentityKeys(item) {
  const structuredId = item.structuredSessionId || item.structuredSession?.sessionId;
  return [
    structuredId && 'structured:' + structuredId,
    ...[item.sessionId, item.nativeId, ...(item.nativeIds || [])].filter(Boolean).map(id => 'native:' + id),
  ].filter(Boolean).map(key => key.toLowerCase());
}

export function mergeAndRankSearchResults({
  records = [], hits = [], allRenamedById = new Map(), activeTaskKeys = new Set(), activeNativeIds = new Map(),
  query = '', tokens = tokenizeQuery(query), sort = 'relevance', workspaces = [], extraIgnorePatterns = [],
  excludeWorkerBySid, wsFilter, wsPath, registry, agentDisplayNames, now = Date.now() / 1000,
} = {}) {
  const wsByPath = new Map(workspaces.filter(ws => ws.path).map(ws => [cleanPath(ws.path), ws]));
  const byIdentity = new Map();
  const activeSnippets = Object.create(null);
  const suppressed = new Set();
  const visible = new Set();
  for (const [item, indexed] of [...records.map(row => [row, false]), ...hits.map(row => [row, true])]) {
    const aliases = [item.structuredSession?.sessionId, item.sessionId, item.nativeId];
    const record = indexed ? aliases.map(id => allRenamedById.get(String(id || '').toLowerCase())).find(Boolean) : item;
    const structuredSessionId = String(record?.sessionId || item.structuredSession?.sessionId || '');
    const sessionId = String(item.nativeId || item.sessionId || structuredSessionId);
    if (!sessionId) continue;
    const cwd = item.cwd || record?.wsPath || '';
    const knownWorkspace = String(record?.workspaceId || item.structuredSession?.workspaceId || '');
    const ws = workspaces.find(entry => sameWorkspace(entry.id, knownWorkspace, registry))
      || resolveWorkspaceForCwd(cwd, wsByPath, workspaces);
    const title = record?.title || item.title || '';
    const providerTitle = record?.providerTitle || (item.title !== title ? item.title : '') || '';
    const agent = normalizeAgentId(record?.agent ?? item.structuredSession?.agent ?? item.agent);
    const selectedAgent = normalizeAgentId(record?.selectedAgent ?? item.structuredSession?.selectedAgent) || agent;
    const archivedAt = Math.max(timeSeconds(item.updatedAt), timeSeconds(record?.updatedAt));
    const id = 'orca_' + (structuredSessionId || sessionId);
    const workspaceId = ws?.id || knownWorkspace;
    const evidence = item.evidence || {};
    const summary = record?.lastAssistantMessage || '';
    const snippet = evidence.snippet || item.snippet || extractSearchSnippet(summary, tokens);
    const row = {
      id, structuredSessionId, sessionId, nativeIds: record?.nativeIds || [], workspaceId,
      wsPath: ws?.path || cwd, cwd, ws: path.basename(mainRepoPath(ws?.path || cwd)), title, providerTitle,
      agent, engine: engineLabels(agent, agentDisplayNames)[0],
      selectedAgent, selectedEngine: engineLabels(selectedAgent, agentDisplayNames)[0],
      archivedAt, snippet, role: evidence.role || (snippet ? 'assistant' : ''), timestamp: evidence.timestamp || '',
      source: 'closed', sourceLabel: '已关闭标签', resumeCommand: item.resumeCommand || '',
      canResume: Boolean(workspaceId && (structuredSessionId || ['codex', 'claude'].includes(agent))),
    };
    const keys = searchIdentityKeys(row);
    if (item.background || record?.background || isSearchNoiseSession(item, extraIgnorePatterns) || isSearchNoiseSession({
      ...item, ...row, isBot: record?.isBot || item.isBot,
    }, extraIgnorePatterns, excludeWorkerBySid)) {
      keys.forEach(key => suppressed.add(key));
      continue;
    }
    const match = scoreTextMatch({ ...row, summary }, tokens, query);
    if (!indexed && tokens.length && !match) continue;
    const activeId = activeTaskKeys.has(id) ? id :
      [sessionId, ...(row.nativeIds || [])].map(native => activeNativeIds.get?.(native) ||
        (activeNativeIds.has(native) ? 'orca_' + native : '')).find(Boolean);
    if (activeId) {
      if (snippet && (indexed || !activeSnippets[activeId])) {
        activeSnippets[activeId] = { snippet, role: row.role, timestamp: row.timestamp };
      }
      continue;
    }
    if (!title || !matchesSearchWorkspace(row, wsFilter, wsPath, registry)) continue;
    // One excerpt may omit terms matched in other turns. Use it for ranking, not inclusion.
    const previewFields = [title, providerTitle, snippet].map(normalizeSearchText);
    const matchedCount = tokens.filter(token => previewFields.some(field => field.includes(token))).length;
    const partialScore = 20 + (tokens.length ? Math.round(15 * matchedCount / tokens.length) : 0);
    const relevance = (match || partialScore) + Math.min(4, Math.max(0, Number(item.score) || 0) / 10)
      + 2 / (1 + Math.max(0, now - archivedAt) / 86400);
    const duplicates = new Set(keys.map(key => byIdentity.get(key)).filter(Boolean));
    const merged = { ...row, relevance };
    for (const prior of duplicates) {
      visible.delete(prior);
      merged.relevance = Math.max(merged.relevance, prior.relevance);
      merged.archivedAt = Math.max(merged.archivedAt, prior.archivedAt);
      merged.snippet ||= prior.snippet;
      merged.role ||= prior.role;
      merged.timestamp ||= prior.timestamp;
      merged.resumeCommand ||= prior.resumeCommand;
      for (const key of searchIdentityKeys(prior)) if (!keys.includes(key)) keys.push(key);
    }
    merged.nativeIds = keys.filter(key => key.startsWith('native:')).map(key => key.slice(7));
    for (const key of keys) byIdentity.set(key, merged);
    visible.add(merged);
  }
  const items = [...visible].filter(row => !searchIdentityKeys(row).some(key => suppressed.has(key)))
    .sort((a, b) => (sort === 'newest' ? 0 : b.relevance - a.relevance)
      || b.archivedAt - a.archivedAt || a.id.localeCompare(b.id));
  return { items, activeSnippets };
}
