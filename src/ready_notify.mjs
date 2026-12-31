import { WS_CLIENT } from './order_policy.mjs';

export function normalizeReadyNotifyMode(raw) {
  return ['all', 'priority', 'off'].includes(raw) ? raw : 'all';
}

export function normalizeTaskReadyNotify(raw) {
  return raw === 'strong' || raw === 'mute' ? raw : 'default';
}

export function normalizeStoredReadyNotify(raw) {
  return raw === 'normal' ? raw : normalizeTaskReadyNotify(raw);
}

export function isPriorityReadyTask(task) {
  return Boolean(task?.pinned || task?.star || task?.wsTier === WS_CLIENT);
}

export function isAutoStrongReadyTask(task) {
  return Boolean(task?.pinned || task?.star);
}

export function resolveTaskReadyNotify(task) {
  const stored = normalizeStoredReadyNotify(task?.readyNotifyPref ?? task?.readyNotify);
  if (stored === 'mute' || stored === 'strong') return { mode: stored, auto: false };
  if (stored === 'default' && isAutoStrongReadyTask(task)) return { mode: 'strong', auto: true };
  return { mode: 'default', auto: false };
}

function getTurnKey(task) {
  const { turnAt, submitAt, seq } = task.watermark || {};
  return turnAt ? `turn:${turnAt}` : submitAt ? `submit:${submitAt}`
    : seq ? `seq:${seq}` : `update:${task.updatedAt || 0}`;
}

function displayText(text) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
}

function truncate(text, limit) {
  const chars = [...text];
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text;
}

function sessionTitle(task) {
  return displayText(task.title) || '未命名会话';
}

function workspaceKey(task) {
  return task.workspaceId || displayText(task.ws);
}

function noticeTitle(task, workspaces) {
  const title = truncate(sessionTitle(task), 20);
  const ws = displayText(task.ws).split(/[\\/]/).filter(Boolean).at(-1);
  return ws && workspaces.size > 1 ? `${title}（${truncate(ws, 16)}）` : title;
}

export function createReadyNotifyTracker({ followupMs = 300_000 } = {}) {
  let previous = null;
  let focusedSessionId;
  const notified = new Map();
  const pending = new Map();

  return {
    collect(snapshot, { mode, nowMs = Date.now() } = {}) {
      const policy = normalizeReadyNotifyMode(mode);
      if (policy === 'off') pending.clear();
      if (snapshot?.ok === false || !Array.isArray(snapshot?.tasks)) return [];
      const tasks = snapshot.tasks;
      const current = new Map();
      const notices = [];
      const workspacesByTitle = new Map();
      for (const task of tasks) {
        const title = sessionTitle(task);
        const workspaces = workspacesByTitle.get(title) || new Set();
        if (workspaceKey(task)) workspaces.add(workspaceKey(task));
        workspacesByTitle.set(title, workspaces);
      }

      for (const task of tasks) {
        const id = task.id;
        const prev = previous?.get(id);
        const turnKey = getTurnKey(task);
        const eligible = task.seg === 'me' && !task.zap;
        const { mode: effective } = resolveTaskReadyNotify(task);
        current.set(id, { seg: task.seg, exact: Boolean(task.isExactTab) });
        const focused = snapshot.focusedSessionId === id
          || Boolean(task.sessionId && snapshot.focusedSessionId === task.sessionId);
        const newlyViewed = (focused && snapshot.focusedSessionId !== focusedSessionId)
          || (task.isExactTab && !prev?.exact);
        const followup = pending.get(id);
        if (followup) {
          if (!eligible || newlyViewed || effective !== 'strong' || turnKey !== followup.turnKey) {
            pending.delete(id);
          } else if (nowMs >= followup.dueAtMs) {
            pending.delete(id);
            notices.push({ taskId: id, level: 'strong_followup', title: '重点 · 还没看',
              body: `「${followup.title}」首次提醒 5 分钟后仍未查看` });
          }
        }

        if (!previous || !eligible || policy === 'off' || effective === 'mute') continue;
        if (!['ai', 'wait', 'defer', 'closing'].includes(prev?.seg) && (prev || !task.awaited)) continue;
        const strong = effective === 'strong';
        if (!strong && policy === 'priority' && !isPriorityReadyTask(task)) continue;
        const kind = prev?.seg === 'ai' ? 'done' : 'wake';
        const last = notified.get(id);
        const turn = last?.turnKey === turnKey ? last : { turnKey, kinds: new Set(), strongScheduled: false };
        if (turn.kinds.has(kind)) continue;
        turn.kinds.add(kind);
        notified.set(id, turn);
        const title = noticeTitle(task, workspacesByTitle.get(sessionTitle(task)));
        const next = displayText(task.next);
        const summary = next && [...next].length <= 36 && !/^(?:无|暂无|无下一步)[。！!.]?$/.test(next)
          ? next : '等你看结果';
        if (strong && !turn.strongScheduled && !focused && !task.isExactTab) {
          turn.strongScheduled = true;
          pending.set(id, { taskId: id, turnKey, title, dueAtMs: nowMs + followupMs });
        }
        notices.push({ taskId: id, level: strong ? 'strong' : 'normal',
          title: strong ? '重点 · 待你处理' : '待你处理', body: `「${title}」已交回，${summary}` });
      }

      for (const [id, turn] of notified) {
        if (current.has(id)) continue;
        // A temporarily absent task can wake again, but cannot rearm the same turn.
        if (turn.strongScheduled) turn.kinds.clear();
        else notified.delete(id);
      }
      for (const id of pending.keys()) {
        if (!current.has(id)) pending.delete(id);
      }
      previous = current;
      focusedSessionId = snapshot.focusedSessionId;
      return notices;
    },

    confirmDelivery(taskId, nowMs = Date.now()) {
      const record = pending.get(taskId);
      if (record) record.dueAtMs = nowMs + followupMs;
    },
    cancel(taskId) { pending.delete(taskId); },
    clearFollowups() { pending.clear(); },
    nextDueAt() {
      let next = Infinity;
      for (const { dueAtMs } of pending.values()) next = Math.min(next, dueAtMs);
      return Number.isFinite(next) ? next : null;
    },
    reset() {
      previous = null;
      focusedSessionId = undefined;
      notified.clear();
      pending.clear();
    },
  };
}
