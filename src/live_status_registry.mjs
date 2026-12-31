import { normalizeAgentId } from './agent_identity.mjs';
import { createWorkspaceRegistry, sameWorkspace } from './workspace_id.mjs';

export function extractStructuredSid(paneKey) {
  return /^structured-agent-session-([^:]+)/.exec(String(paneKey || '').trim())?.[1] || '';
}

function normalizeSec(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? (n > 1e12 ? n / 1000 : n) : 0;
}

function statusFields(agent, fallbackTime) {
  return {
    paneKey: String(agent.paneKey || ''),
    state: String(agent.state || '').toLowerCase(),
    mainAgentState: String(agent.mainAgent?.state || agent.state || '').toLowerCase(),
    mainAgentOutcome: String(agent.mainAgent?.outcome || '').toLowerCase(),
    startedAtSec: normalizeSec(agent.mainAgent?.stateStartedAt || fallbackTime),
  };
}

export function createLiveStatusRegistry() {
  let eventSeq = 0;
  let hydrated = false;
  const chatBySid = new Map();
  const terminalByPane = new Map();

  function ingestStatusChanged(ev) {
    if (!ev) return;
    // sessionId 是提供方编号，不能作为聊天主键。
    const sid = extractStructuredSid(ev.paneKey);
    const status = statusFields(ev, ev.receivedAt);
    const receivedAtMs = Number(ev.receivedAt) || Date.now();
    if (sid) {
      chatBySid.set(sid, { seq: ++eventSeq, sid, ...status, receivedAtMs, source: 'orca_event' });
      return;
    }
    const tid = String(ev.terminalId || '').trim();
    if (!tid) return;
    terminalByPane.set(status.paneKey || tid, {
      ...status, seq: ++eventSeq, orcaSessionId: `term-${tid}`,
      kind: 'terminal', source: 'agent_status_event', agent: normalizeAgentId(ev.agent),
      worktreeId: String(ev.workspaceListId || ev.workspaceId || ''),
      terminalId: tid, title: String(ev.title || '终端会话'), updatedAt: receivedAtMs,
      nativeState: status.state, nativeStateStartedAtSec: status.startedAtSec,
    });
  }

  function applyWorktreePsSnapshot(worktrees, token) {
    const present = new Set();
    for (const ws of worktrees) {
      for (const ag of ws?.agents || []) {
        const sid = String(ag?.orcaSessionId || extractStructuredSid(ag?.paneKey));
        if (!sid) continue;
        present.add(sid);
        if (chatBySid.get(sid)?.seq > token) continue;
        chatBySid.set(sid, {
          seq: token, sid, ...statusFields(ag, ag.stateStartedAt || ag.updatedAt),
          workingMode: String(ag.workingMode || ''), interrupted: Boolean(ag.interrupted),
          hasLiveChildren: Array.isArray(ag.children) && ag.children.some(
            c => c && c.state !== 'done' && c.membership === 'live'),
          receivedAtMs: Date.now(), source: 'orca_worktree_ps',
        });
      }
    }
    for (const [sid, entry] of chatBySid) {
      if (!present.has(sid) && entry.seq <= token) chatBySid.delete(sid);
    }
    hydrated = true;
  }

  function gcClosedChats(openSidSet, backgroundSidSet = new Set()) {
    for (const [sid, entry] of chatBySid) {
      if (entry.state === 'done' && !openSidSet.has(sid) && !backgroundSidSet.has(sid)) chatBySid.delete(sid);
    }
  }

  return {
    ingestStatusChanged, beginHydration: () => eventSeq, applyWorktreePsSnapshot, gcClosedChats,
    getChatStatus: sid => chatBySid.get(sid), getChatStatusMap: () => chatBySid,
    isHydrated: () => hydrated, getTerminalByPane: () => terminalByPane,
  };
}

export function enrichChatWithLiveStatus(session, registry) {
  const status = registry.getChatStatus(session.orcaSessionId || session.sessionId);
  return {
    ...session, nativeState: status?.state || '', mainAgentState: status?.mainAgentState || '',
    mainAgentOutcome: status?.mainAgentOutcome || '', nativeStateStartedAtSec: status?.startedAtSec || 0,
    hasLiveChildren: Boolean(status?.hasLiveChildren),
    sourceUnknown: Boolean(session.sourceUnknown || (!status && !registry.isHydrated())),
  };
}

export function detectBidirectionalWorkspaceMismatches(workspaces = [], tasks = []) {
  const registry = createWorkspaceRegistry(workspaces);
  const mismatches = [];
  const foreground = t => t.phase === 'running' || t.phase === 'ask';
  for (const ws of workspaces) {
    const state = String(ws?.status?.state || '').toLowerCase();
    const busy = ['working', 'permission'].includes(state);
    if (!busy && !['done', 'active', 'inactive'].includes(state)) continue;
    const open = tasks.filter(t => !t.tabClosed && sameWorkspace(ws.id, t.workspaceId, registry, ws.path, t.wsPath));
    if (!open.length) continue;
    if (busy ? !open.some(t => foreground(t) || t.phase === 'held' || t.seg === 'ai' || t.zap)
      : open.some(foreground)) {
      mismatches.push({
        kind: 'workspace_status_mismatch', direction: busy ? 'forward' : 'reverse',
        workspaceId: ws.id, officialState: state, computedCount: open.length,
      });
    }
  }
  return mismatches;
}
