import { WS_CLIENT } from './order_policy.mjs';

export function normalizeReadyNotifyMode(raw) {
  return ['off', 'watched', 'priority', 'all'].includes(raw) ? raw : 'watched';
}

export function isPriorityReadyTask(task) {
  return Boolean(task.pinned || task.star || task.wsTier === WS_CLIENT);
}

function getTurnKey(task) {
  const { turnAt, submitAt, seq } = task.watermark || {};
  // Timestamps identify a turn more reliably than a sequence that advances during it.
  return turnAt ? `turn:${turnAt}` : submitAt ? `submit:${submitAt}`
    : seq ? `seq:${seq}` : `update:${task.updatedAt || 0}`;
}

function readyKind(current, prev) {
  if (current.seg !== 'me') return null;
  if (prev?.seg === 'ai') return current.zap ? 'zap' : 'done';
  if (current.zap && !prev?.zap) return 'zap';
  if (['wait', 'defer', 'closing'].includes(prev?.seg) || (!prev && current.awaited)) return 'wake';
  return null;
}

function allows(mode, task, kind) {
  return mode === 'all' || (mode !== 'off' && (task.notifyOnReady
    || (mode === 'priority' && (kind === 'zap' || isPriorityReadyTask(task)))));
}

function displayText(text) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
}

function truncate(text, limit) {
  const chars = [...text];
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text;
}

function notification(task, kind, meCount) {
  const prefix = { zap: '卡住等你', wake: '待你处理', done: '做完了' }[kind];
  const title = truncate(`${prefix}：${displayText(task.title) || '未命名会话'}`, 48);
  const workspace = displayText(task.ws).split(/[\\/]/).filter(Boolean).at(-1);
  const count = `当前共 ${meCount} 条待我处理`;
  const summary = workspace ? `${truncate(workspace, 32)}｜${count}` : count;
  const next = displayText(task.next);
  const shortNext = next && [...next].length <= 40 && !/^(?:无|暂无|无下一步)[。！!.]?$/.test(next);
  const body = shortNext && [...`${summary}｜${next}`].length <= 90 ? `${summary}｜${next}` : summary;
  return { taskId: task.id, kind, title, body };
}

export function createReadyNotifyTracker() {
  let previous = null;
  const notified = new Map();

  return {
    collect(snapshot, { mode } = {}) {
      if (snapshot?.ok === false || !Array.isArray(snapshot?.tasks)) return [];
      const tasks = snapshot.tasks;
      const current = new Map();
      const notices = [];
      const meCount = tasks.filter(task => task.seg === 'me').length;
      const policy = normalizeReadyNotifyMode(mode);

      for (const task of tasks) {
        const state = { seg: task.seg, zap: Boolean(task.zap), turnKey: getTurnKey(task), awaited: Boolean(task.awaited) };
        current.set(task.id, state);
        if (!previous) continue;
        const kind = readyKind(state, previous.get(task.id));
        if (!kind || !allows(policy, task, kind)) continue;
        const key = `${kind}:${state.turnKey}`;
        const keys = notified.get(task.id) || new Set();
        if (keys.has(key)) continue;
        keys.add(key);
        notified.set(task.id, keys);
        notices.push(notification(task, kind, meCount));
      }

      for (const id of notified.keys()) {
        if (!current.has(id)) notified.delete(id);
      }
      previous = current;
      return notices;
    },

    reset() {
      previous = null;
      notified.clear();
    },
  };
}
