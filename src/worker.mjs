import { AGENT_NAMES, normalizeAgentId } from './agent_identity.mjs';
import { createNativeAgentIconReader } from './native_agent_icons.mjs';
import {
  createLiveStatusRegistry, detectBidirectionalWorkspaceMismatches, enrichChatWithLiveStatus, extractStructuredSid,
} from './live_status_registry.mjs';
import { createInterface } from 'node:readline';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createWorkspaceRegistry, normalizeWorkspacePath, sameWorkspace, toHostWorkspaceId } from './workspace_id.mjs';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mergeAndRankSearchResults, searchIdentityKeys, searchIgnorePatterns, tokenizeQuery } from './search.mjs';
import {
  ARCHIVE_WINDOW_SEC,
  HISTORY_BROWSE_LIMIT,
  atomicWriteJson,
  buildSnapshot,
  collectClosedTrackedOrcaSessionIds,
  computeManualCloseSettlements,
  createPaths,
  findHtmlSessionByUuid,
  inferIdeaFolder,
  snapToIdeaProjectFolder,
  isBlankUntitledSession,
  isSelfWriteEcho,
  isOpenWechatWait,
  isUnsentWait,
  isWechatWait,
  loadOpenWaits,
  loadWorkspaceProfile,
  mutateUserAction,
  readJson,
  orchestrationWorkerFilter,
  recordDecisionTrail,
  waitSessionAliases,
  userReadyNotifyPref,
  withUserLock,
} from './board.mjs';
import { createOrcaDbPaths, extractSessionHintsFromHtmlUrl, extractSessionIdFromTabId, OrcaNativeStore, partitionStructuredChatsByOpenTabs } from './orca_store.mjs';
import { createReadyNotifyTracker, isAutoStrongReadyTask, isPriorityReadyTask, normalizeReadyNotifyMode, resolveTaskReadyNotify } from './ready_notify.mjs';
import { LIVE_PHASE } from './state_machine.mjs';
import { createHtmlTabAutoCloser } from './html_tab_cleanup.mjs';
import { defaultFocusSocketPath, startFocusBridge } from './focus_bridge.mjs';

import { compareSemver, resolveUpdateNotice } from './update_notice.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(__dirname, '..');
const TAB_AX_SCRIPT = path.resolve(__dirname, '../scripts/orca_tab_ax.py');
const ORCA_BIN = process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca';
const PYTHON_BIN = fs.existsSync('/opt/homebrew/opt/python@3.14/bin/python3.14')
  ? '/opt/homebrew/opt/python@3.14/bin/python3.14'
  : '/usr/bin/python3';

function execFileAsync(cmd, args, { timeout = 15000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? err.code : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

const OWN_PLUGIN_KEY = /^[a-z0-9][a-z0-9-]*\.zhixu-order$/i;
const pluginKeyLookups = new Map();

export async function resolveOwnPluginKey(orca, { pluginDir = PLUGIN_DIR, execFileAsync: exec = execFileAsync } = {}) {
  if (typeof orca?.pluginKey === 'string' && orca.pluginKey.trim()) return orca.pluginKey;
  const dir = path.resolve(pluginDir);
  const name = path.basename(dir);
  const parent = path.dirname(dir);
  if (path.basename(parent) === 'plugins' && OWN_PLUGIN_KEY.test(name)) return name;
  if (path.basename(path.dirname(parent)) === 'plugins' && OWN_PLUGIN_KEY.test(path.basename(parent))) {
    return path.basename(parent);
  }
  if (!pluginKeyLookups.has(dir)) {
    const lookup = (async () => {
      try {
        const response = await exec(ORCA_BIN, ['plugin', 'list', '--json'], { timeout: 6000 });
        if (response?.ok === false) return null;
        const result = JSON.parse(response.stdout);
        const plugins = result?.result?.plugins ?? result?.plugins ?? result;
        const matching = plugins.filter(plugin => OWN_PLUGIN_KEY.test(plugin?.pluginKey));
        const exact = matching.find(plugin => plugin.source?.contentHash === name
          || (['local-path', 'development'].includes(plugin.source?.kind)
            && path.resolve(plugin.source.reference || '.') === dir));
        return (exact || matching.find(plugin => plugin.status === 'running') || matching[0])?.pluginKey || null;
      } catch {
        return null;
      }
    })();
    pluginKeyLookups.set(dir, lookup);
    void lookup.then(key => {
      if (!key && pluginKeyLookups.get(dir) === lookup) pluginKeyLookups.delete(dir);
    });
  }
  return await pluginKeyLookups.get(dir) || 'local.zhixu-order';
}

export function createUpdateNoticeState({ storage, seenFile, currentVersion, changelog, onCleared, isCurrent = () => true }) {
  const key = 'zhixu.lastSeenVersion';
  let notice = null;
  let confirmed = false;
  let dismissal = null;
  const isConfirmed = version => currentVersion && typeof version === 'string' && version
    && compareSemver(version, currentVersion) >= 0;

  function confirm() {
    confirmed = true;
    if (!notice) return;
    notice = null;
    onCleared?.();
  }

  async function persist(version) {
    if (!isCurrent()) return false;
    let saved = false;
    if (typeof storage?.set === 'function') {
      try {
        await storage.set(key, version);
        saved = true;
      } catch {}
    }
    if (!isCurrent()) return false;
    try {
      atomicWriteJson(seenFile, { version });
      saved = true;
    } catch {}
    return saved;
  }

  const ready = (async () => {
    let seen;
    try { seen = await storage?.get?.(key); } catch {}
    if (!isCurrent()) return;
    const local = readJson(seenFile, null)?.version;
    if (typeof local === 'string' && (!seen || compareSemver(local, seen) > 0)) seen = local;
    if (confirmed || isConfirmed(seen)) {
      confirm();
      return;
    }
    const result = resolveUpdateNotice({ currentVersion, lastSeenVersion: seen, changelog });
    notice = result.notice;
    if (result.shouldPersistSeen && await persist(result.shouldPersistSeen)) confirm();
  })();

  return {
    ready,
    get notice() { return notice; },
    dismiss(version) {
      if (!currentVersion || version !== currentVersion) return Promise.resolve(false);
      if (confirmed) return Promise.resolve(true);
      dismissal ??= ready.then(async () => {
        if (!isCurrent()) return false;
        if (confirmed || !notice) return true;
        if (await persist(currentVersion)) confirm();
        return confirmed;
      }).finally(() => { dismissal = null; });
      return dismissal;
    },
    async syncSeen(change) {
      if (change?.key !== key) return;
      let seen;
      try { seen = await storage?.get?.(key); } catch { return; }
      if (isCurrent() && isConfirmed(seen)) confirm();
    },
  };
}

export async function readWorkspaceSettings(orca, manifest, explicitKeys = new Set()) {
  if (typeof orca.settings?.get !== 'function') return null;
  try {
    const values = await orca.settings.get();
    // Orca returns the static default for both absent values and matching writes.
    // A recorded setting change distinguishes the second case.
    return Object.fromEntries((manifest?.contributes?.settings || [])
      .filter(({ key, type, default: initial }) => (type === 'string' || type === undefined) && typeof values?.[key] === 'string' && (values[key] !== initial || explicitKeys.has(key)))
      .map(({ key }) => [key, values[key]]));
  } catch {
    return null;
  }
}

export async function readIntegrationSettings(orca) {
  let values;
  try { values = await orca.settings?.get?.(); } catch {}
  return {
    enableLocalFocusBridge: values?.enableLocalFocusBridge === true,
    enableLegacyLocalIntegration: values?.enableLegacyLocalIntegration === true,
  };
}

async function readReadyNotifyConfig(orca) {
  try {
    const settings = orca.settings;
    const values = typeof settings?.getAll === 'function' ? await settings.getAll() : await settings?.get?.();
    if (!values || typeof values !== 'object') return { ok: false };
    return { ok: true, config: { mode: normalizeReadyNotifyMode(values.readyNotifyMode), strongSound: values.readyNotifyStrongSound !== false } };
  } catch {
    return { ok: false };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TabAxDaemon {
  constructor(launch = spawn, once = runTabAxOnce) {
    this.launch = launch;
    this.once = once;
    this.nextId = 0;
    this.pending = new Map();
  }

  start() {
    const child = this.launch(PYTHON_BIN, ['-B', TAB_AX_SCRIPT, '--pid', String(process.ppid), '--daemon'],
      { stdio: ['pipe', 'pipe', 'ignore'] });
    this.child = child;
    this.consecutiveTimeouts = 0;
    const disconnect = () => this.disconnect(child);
    child.once('error', disconnect);
    child.once('exit', disconnect);
    child.stdin.on('error', disconnect);
    child.stdout.on('error', disconnect);
    const lines = createInterface({ input: child.stdout });
    lines.on('error', disconnect);
    lines.on('line', line => {
      if (child !== this.child) return;
      try {
        const { id, ...result } = JSON.parse(line);
        const request = this.pending.get(id);
        if (!request) return;
        this.pending.delete(id);
        this.consecutiveTimeouts = 0;
        clearTimeout(request.timer);
        request.resolve(result);
      } catch { disconnect(); }
    });
    return child;
  }

  disconnect(child, closing = false) {
    if (!child || child !== this.child) return;
    this.child = null;
    if (closing) child.stdin.end('{"op":"close"}\n');
    else child.kill();
    for (const { timer, resolve } of this.pending.values()) {
      clearTimeout(timer);
      resolve(closing ? { ok: false, reason: 'disposed' } : null);
    }
    this.pending.clear();
  }

  async run(action, target = '', fallbacks = [], { timeout = 2500, beforeRetry } = {}) {
    if (this.closed) return { ok: false, reason: 'disposed' };
    // 历史恢复可耗时数秒，单独执行以免阻塞前台检查。关闭请求已发出后绝不重放。
    if (action !== 'reopen-closed') {
      try {
        const child = this.child || this.start();
        const id = ++this.nextId;
        const result = await new Promise(resolve => {
          const timer = setTimeout(() => {
            if (action === 'active-tab') {
              this.pending.delete(id);
              resolve({ ok: false, reason: 'ax_timeout' });
              if (++this.consecutiveTimeouts >= 2) this.disconnect(child);
            } else {
              this.disconnect(child);
            }
          }, timeout);
          this.pending.set(id, { timer, resolve });
          child.stdin.write(JSON.stringify({ id, action, target, fallbacks }) + '\n');
        });
        if (result) return result;
        if (action.startsWith('close-')) return { ok: false, reason: 'close_unconfirmed' };
      } catch { this.disconnect(this.child); }
    }
    if (this.closed) return { ok: false, reason: 'disposed' };
    if (beforeRetry && !await beforeRetry()) return { ok: false, reason: 'superseded' };
    return this.once(action, target, fallbacks, timeout);
  }

  close() {
    this.closed = true;
    this.disconnect(this.child, true);
  }
}

async function runTabAxOnce(action, title, fallbacks, timeout) {
  const args = ['-B', TAB_AX_SCRIPT];
  if (typeof process.ppid === 'number' && process.ppid > 1) {
    args.push('--pid', String(process.ppid));
  }
  args.push(action);
  if (title || fallbacks.length > 0) args.push(title || '');
  for (const fb of fallbacks) {
    if (fb !== undefined && fb !== null && fb !== '') args.push(String(fb));
  }
  const res = await execFileAsync(PYTHON_BIN, args, { timeout });
  if (!res.ok) {
    return { ok: false, reason: `exec_failed:${String(res.stderr || res.code || '').trim().slice(0, 120)}` };
  }
  try {
    return JSON.parse(res.stdout || '{}');
  } catch {
    return { ok: false, reason: 'parse_failed' };
  }
}

export function buildFocusTitleCandidates(title, engine = '') {
  const out = [];
  const t = String(title || '').trim();
  if (t && t !== '未命名会话') out.push(t);
  if (!t || t === '未命名会话') {
    const id = normalizeAgentId(engine);
    const name = Object.hasOwn(AGENT_NAMES, id) ? AGENT_NAMES[id]
      : Object.values(AGENT_NAMES).find(label => normalizeAgentId(label) === id);
    if (name) out.push(name + ' Chat');
  }
  return out;
}

function resolveTabSlot(profileFocus, sid, tabId = '') {
  if (!profileFocus?.ok) return null;
  if (sid && profileFocus.tabSlotBySessionId?.[String(sid)]) {
    return profileFocus.tabSlotBySessionId[String(sid)];
  }
  if (tabId && profileFocus.tabSlotByTabId?.[String(tabId)]) {
    return profileFocus.tabSlotByTabId[String(tabId)];
  }
  return null;
}

/**
 * 仅在单标签组、非 bot 目录、未自定义快捷键且索引在 1..9 内时返回原生 Ctrl+<N> 槽位，
 * 避免分屏多组（如右侧开了 HTML 预览页）时快捷键误命中另一分屏组。
 */
export function pickTabIndexShortcut(profileFocus, sid, tabId = '') {
  if (!profileFocus?.ok || (!sid && !tabId)) return 0;
  if (profileFocus.hasDefaultTabIndexShortcut === false) return 0;
  const slot = resolveTabSlot(profileFocus, sid, tabId);
  if (!slot || typeof slot !== 'object') return 0;
  if (Number(slot.groupCount) !== 1) return 0;
  if (String(slot.worktreeId || '').startsWith('folder:')) return 0;
  const idx = Number(slot.index);
  if (!Number.isInteger(idx) || idx < 0 || idx > 8) return 0;
  return idx + 1;
}

export async function readWorktreePsViaCli() {
  const res = await execFileAsync(ORCA_BIN, ['worktree', 'ps', '--environment', 'local', '--limit', '500', '--json'], { timeout: 8000 });
  if (res.ok) {
    try {
      const parsed = JSON.parse(res.stdout);
      const result = parsed?.result ?? parsed;
      if (parsed?.ok !== false && !result?.truncated && Array.isArray(result?.worktrees)
          && result.worktrees.every(ws => ws && (!ws.agents || Array.isArray(ws.agents)))) {
        return { ok: true, worktrees: result.worktrees };
      }
    } catch {}
  }
  // 失败和截断不能当作空快照清除已有事件。
  return { ok: false, worktrees: [] };
}

async function readRecentClosedHits() {
  const res = await execFileAsync(
    ORCA_BIN,
    ['search', '下一步', '--sort', 'newest', '--limit', String(HISTORY_BROWSE_LIMIT), '--json'],
    { timeout: 6000 },
  );
  if (!res.ok) return [];
  try {
    const parsed = JSON.parse(res.stdout || '{}');
    return Array.isArray(parsed?.result?.hits) ? parsed.result.hits : [];
  } catch {
    return [];
  }
}

export async function readIndexedHistory(query, sort, cursor = '', exec = execFileAsync) {
  const args = ['search', '--query', query, '--sort', sort, '--limit', cursor ? '40' : '60', '--json'];
  if (cursor) args.push('--cursor', cursor);
  try {
    const res = await exec(ORCA_BIN, args, { timeout: 3500 });
    if (!res.ok) return { degraded: true, hits: [], cursor: '' };
    const parsed = JSON.parse(res.stdout);
    const result = parsed.result;
    if (parsed.ok !== false && Array.isArray(result?.hits)) {
      return { degraded: false, hits: result.hits, cursor: result.page?.hasMore ? result.page.cursor || '' : '' };
    }
  } catch {}
  return { degraded: true, hits: [], cursor: '' };
}

export async function searchHistoryPage(input, context, previous = null) {
  const started = Date.now();
  const query = String(input.query || '').trim();
  const tokens = tokenizeQuery(query);
  const sort = input.sort === 'newest' ? 'newest' : 'relevance';
  const limit = Math.min(60, Math.max(1, Math.trunc(Number(input.limit) || 30)));
  const { store, readIndex = readIndexedHistory, ...options } = context;
  const cliCursor = previous?.cliCursor || '';
  const [records, indexed, vault] = await Promise.all([
    previous ? null : store.searchAllChats({ query, tokens, limit: Infinity, agentDisplayNames: options.agentDisplayNames }).catch(() => null),
    !previous || cliCursor ? readIndex(query, sort, cliCursor).catch(() => ({ degraded: true, hits: [], cursor: '' })) : null,
    previous ? null : store.searchVaultIndex?.({ tokens, bodyFallback: false }).catch(() => null),
  ]);
  const allRenamedById = records?.allRenamedById ?? previous?.allRenamedById;
  const hits = [...(indexed?.hits || []), ...(vault?.hits || [])];
  const rank = () => mergeAndRankSearchResults({ ...options, query, tokens, sort, allRenamedById,
    records: records?.sessions, hits });
  let ranked = rank();
  let vaultAvailable = Boolean(vault?.ok || previous?.vaultAvailable);
  if (!previous && vault?.ok && ranked.items.length + Object.keys(ranked.activeSnippets).length < 8
    && (tokens.length >= 2 || /\p{Script=Han}/u.test(query))) {
    const body = await store.searchVaultIndex({ tokens, bodyFallback: true }).catch(() => null);
    vaultAvailable ||= Boolean(body?.ok);
    if (body?.hits?.length) {
      hits.push(...body.hits);
      ranked = rank();
    }
  }
  const delivered = new Map(previous?.delivered);
  const updates = [];
  const pool = new Map();
  const candidates = new Set();
  for (const item of [...(previous?.pending || []), ...ranked.items]) {
    const keys = searchIdentityKeys(item);
    const existingId = keys.map(key => delivered.get(key)).find(Boolean);
    if (existingId) {
      if (item.snippet || item.resumeCommand) updates.push({ ...item, id: existingId });
      for (const key of keys) delivered.set(key, existingId);
      continue;
    }
    const overlaps = [...new Set(keys.map(key => pool.get(key)).filter(Boolean))];
    const merged = { ...item, nativeIds: [...item.nativeIds] };
    for (const old of overlaps) {
      candidates.delete(old);
      merged.snippet ||= old.snippet;
      merged.role ||= old.role;
      merged.timestamp ||= old.timestamp;
      merged.resumeCommand ||= old.resumeCommand;
      merged.relevance = Math.max(merged.relevance, old.relevance);
      merged.archivedAt = Math.max(merged.archivedAt, old.archivedAt);
      merged.nativeIds.push(old.sessionId, ...old.nativeIds);
      for (const key of searchIdentityKeys(old)) if (!keys.includes(key)) keys.push(key);
    }
    merged.nativeIds = [...new Set(merged.nativeIds)];
    candidates.add(merged);
    for (const key of keys) pool.set(key, merged);
  }
  const pending = [...candidates].sort((a, b) => (sort === 'newest' ? 0 : b.relevance - a.relevance)
    || b.archivedAt - a.archivedAt || a.id.localeCompare(b.id));
  const items = pending.splice(0, limit);
  for (const item of items) for (const key of searchIdentityKeys(item)) delivered.set(key, item.id);
  const cliDegraded = Boolean(indexed?.degraded || previous?.cliDegraded);
  const next = { cliCursor: indexed?.cursor || '', cliDegraded, vaultAvailable, pending, delivered, allRenamedById };
  return {
    ok: true, items, updates, activeSnippets: ranked.activeSnippets, hasMore: Boolean(pending.length || next.cliCursor),
    cliDegraded, durationMs: Date.now() - started, next,
    message: cliDegraded && !vaultAvailable ? '全文索引暂不可用，仍可搜索会话标题与摘要。' : '',
  };
}

function waitsForSession(paths, key, nativeId) {
  const aliases = new Set([...waitSessionAliases(key), ...waitSessionAliases(nativeId)]);
  return loadOpenWaits(paths.waitingLedgerPath).filter(wait =>
    waitSessionAliases(wait.session_id || wait.session_key).some(alias => aliases.has(alias)));
}

async function resolveWaitsForSession(paths, key, nativeId, { excludeWechat, isCurrent }) {
  if (!isCurrent()) return 0;
  return resolveWaits(paths, waitsForSession(paths, key, nativeId).filter(wait => !excludeWechat || !isWechatWait(wait)), isCurrent);
}

async function resolveWaits(paths, waits, isCurrent) {
  if (!paths.waitingLedgerTool || !isCurrent()) return 0;
  let count = 0;
  for (const wait of waits) {
    if (!isCurrent()) return 0;
    const wid = String(wait.wait_id || wait.id || '');
    if (wid && fs.existsSync(paths.waitingLedgerTool)) {
      const result = await execFileAsync(PYTHON_BIN, [paths.waitingLedgerTool, 'resolve', wid], { timeout: 10000 });
      if (result.ok) count += 1;
    }
  }
  return isCurrent() ? count : 0;
}

async function readReplyWatchResult(paths, args) {
  const tool = paths.replyWatchTool;
  if (!tool || !fs.existsSync(tool)) return null;
  try {
    const result = await execFileAsync(PYTHON_BIN, ['-B', tool, ...args], { timeout: 8_000 });
    // A tool may return structured details even when the operation fails.
    const payload = JSON.parse(result.stdout);
    return !result.ok && payload?.ok === true ? null : payload;
  } catch {
    return null;
  }
}

function normalizeWaitCandidates(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter((row) => typeof row?.chat_id === 'string' && row.chat_id.trim()
      && typeof row.chat === 'string' && row.chat.trim()).slice(0, 3).map((row) => ({
    chat_id: row.chat_id,
    chat: row.chat,
    last_mine_ts: Number(row.last_mine_ts) || 0,
    last_mine_preview: String(row.last_mine_preview || ''),
    replied_count: Number(row.replied_count) || 0,
  }));
}

async function startWatchingMovedWait(paths, key, nativeId, { title, ws, chatId } = {}) {
  if (!paths.replyWatchTool) return null;
  const result = await readReplyWatchResult(paths, [
    'bind-session', '--session', key,
    ...(nativeId ? ['--native-id', nativeId] : []),
    ...(title ? ['--title', title] : []),
    ...(ws ? ['--ws', ws] : []),
    ...(chatId ? ['--chat-id', chatId] : []),
  ]);
  return {
    ok: result?.ok === true,
    action: String(result?.action || 'unmatched'),
    chat: String(result?.chat || ''),
    delivered: result?.delivered === true,
    repliedCount: Number(result?.replied_count) || 0,
    reason: String(result?.reason || ''),
    candidates: normalizeWaitCandidates(result?.candidates),
  };
}

function maybeRefreshMeetingsAsync(paths) {
  try {
    if (!paths.meetingsEntry || !fs.existsSync(paths.meetingsEntry)) return;
    const child = spawn(PYTHON_BIN, ['-B', paths.meetingsEntry, 'meetings-fetch'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {}
}

/**
 * 用各工作区真实存活终端清单裁剪 terminalByPane 缓存，彻底清除已关闭终端残留的旧事件状态。
 */
export function pruneClosedTerminals(terminalByPane, focusedContext, hostAgents) {
  if (!terminalByPane || terminalByPane.size === 0) return 0;
  const liveTermIdsByWs = new Map();

  // 只裁剪宿主已提供完整终端清单的当前工作区。
  const focusedWsId = String(focusedContext?.workspaceId || '');
  if (focusedWsId && Array.isArray(focusedContext?.terminals)) {
    const s = new Set(focusedContext.terminals.map((t) => String(t?.id || '')).filter(Boolean));
    for (const ha of hostAgents || []) {
      if (ha?.terminalId) s.add(String(ha.terminalId));
    }
    liveTermIdsByWs.set(focusedWsId, s);
  }

  let removed = 0;
  for (const [paneKey, ev] of Array.from(terminalByPane.entries())) {
    const wid = String(ev?.worktreeId || '');
    const tid = String(ev?.terminalId || '');
    if (wid && tid && liveTermIdsByWs.has(wid) && !liveTermIdsByWs.get(wid).has(tid)) {
      terminalByPane.delete(paneKey);
      removed += 1;
    }
  }
  return removed;
}

/**
 * 将原生聊天只读库记录与终端 Agent 实时状态合并为统一输入列表（按 orcaSessionId、nativeId 与 structured paneKey 严格去重，绝不生成幽灵「终端会话」）。
 */
export function mergeLiveAgents(chatSessions, terminalByPane, hostAgentsList) {
  const bySid = new Map();
  for (const s of chatSessions || []) {
    if (!s?.orcaSessionId) continue;
    bySid.set(String(s.orcaSessionId), s);
  }

  // 合并来自 agent.status.changed 与 agents.list 的记录：
  // 1. structured-agent-session-* 或无 terminalId 的属于原生结构化聊天，由原生事件与聊天记录合并，不重复建条目；
  // 2. 拥有真实 terminalId 的终端窗格一律按 terminalId 独立保留并去重（即使用户在终端里 resume 了与聊天同 nativeId 的会话，也能看到终端里的审批/运行态）。
  const terminalByTid = new Map();
  for (const ev of (terminalByPane ? terminalByPane.values() : [])) {
    if (!ev || !ev.terminalId || extractStructuredSid(ev.paneKey)) continue;
    const tid = String(ev.terminalId).trim();
    if (!tid) continue;
    terminalByTid.set(tid, { ...ev, orcaSessionId: `term-${tid}`, terminalId: tid });
  }

  for (const ha of hostAgentsList || []) {
    if (!ha || typeof ha !== 'object') continue;
    const tid = String(ha.terminalId || '').trim();
    // 宿主 agents.list 里的结构化聊天 terminalId 为 null，严格跳过
    if (!tid || terminalByTid.has(tid)) continue;
    terminalByTid.set(tid, {
      orcaSessionId: `term-${tid}`,
      kind: 'terminal',
      source: 'host_agents_list',
      agent: normalizeAgentId(ha.agent),
      state: String(ha.state || 'done'),
      mainAgentState: ha.mainAgent?.state || ha.state,
      mainAgentOutcome: ha.mainAgent?.outcome || '',
      nativeStateStartedAtSec: (Number(ha.mainAgent?.stateStartedAt || ha.stateStartedAt) || 0) / 1000,
      worktreeId: String(ha.workspaceId || ''),
      paneKey: tid,
      terminalId: tid,
      title: String(ha.title || ha.task?.title || '终端会话'),
      updatedAt: Number(ha.stateStartedAt) || Date.now(),
    });
  }

  for (const tc of terminalByTid.values()) {
    bySid.set(tc.orcaSessionId, tc);
  }
  return Array.from(bySid.values());
}

const TAB_CLOSE_ALIGN_MAX_MS = 260;
const TAB_CLOSE_ALIGN_BATCH_MAX_MS = 520;
const TAB_CLOSE_ALIGN_STEP_MS = 30;
const RECENT_CLOSE_TTL_MS = 2500;
const SELF_WRITTEN_ATT_FILES = new Set(['user.json', 'orca_seen.json', 'orca_compact.json', 'orca_orphans.json']);

/**
 * 检测关闭标签页瞬间 agent-session-domain.db 与 profile-state.db 异步落盘产生的双库撕裂帧：
 * 1. ui_ahead：profile-state.db 已删标签，但 agent_session_tabs 仍有该行（出现在 orphanedClosedChats）；
 * 2. chat_ahead：agent_session_tabs 已删行，但 profile-state.db 仍保留该标签或焦点仍指向该已关标签。
 * 仅用于关标签瞬间触发短暂微屏障对齐（上限 260ms），日常切标签与运行态变化零延迟放行。
 */
export function detectTabCloseTear({
  hasHealthyOpenBaseline,
  chatOk,
  profileRes,
  prevOpenSnapBySid,
  prevTabIdBySid,
  curLiveIds,
  orphanedClosedChats,
}) {
  if (!hasHealthyOpenBaseline || !chatOk || !profileRes?.ok || !prevOpenSnapBySid || prevOpenSnapBySid.size === 0) {
    return null;
  }
  for (const c of orphanedClosedChats || []) {
    const sid = String(c?.sessionId || '');
    if (sid && prevOpenSnapBySid.has(sid)) {
      return { kind: 'ui_ahead', sid };
    }
  }
  const openSidSet = new Set(Array.isArray(profileRes.openTabSessionIds) ? profileRes.openTabSessionIds : []);
  const openTabIdSet = new Set(Array.isArray(profileRes.openTabIds) ? profileRes.openTabIds : []);
  const activeTabId = String(profileRes.activeTabId || '');
  const focusedSid = String(profileRes.focusedSessionId || '');
  for (const sid of prevOpenSnapBySid.keys()) {
    if (!sid || sid.startsWith('term-') || curLiveIds.has(sid)) continue;
    const prevTabId = String(prevTabIdBySid?.get?.(sid) || '');
    if (
      focusedSid === sid
      || openSidSet.has(sid)
      || (prevTabId && (activeTabId === prevTabId || openTabIdSet.has(prevTabId)))
    ) {
      return { kind: 'chat_ahead', sid };
    }
  }
  return null;
}

export async function resolveHtmlLinkedSession(store, profile, liveAgents, activeWorkers, user, readHeadMeta = true) {
  const excludeWorker = orchestrationWorkerFilter(activeWorkers, user);
  const openSessions = liveAgents.filter((agent) => !excludeWorker(agent));
  const liveBySid = new Map(liveAgents.map((agent) => [agent.orcaSessionId || agent.sessionId, agent]));
  const isAllowed = async (record) => {
    if (!record) return false;
    const live = liveBySid.get(record.sessionId);
    if (live) return !excludeWorker(live);
    if (!excludeWorker(record)) return true;
    const detail = await store.readSessionsByIds?.([record.sessionId]);
    return Boolean(detail?.sessions?.[0] && !excludeWorker(detail.sessions[0]));
  };
  const url = profile?.activeBrowserTab?.url;
  if (!url || profile.focusedSessionId || (profile.activeTabType && profile.activeTabType !== 'browser')) return null;
  const hints = extractSessionHintsFromHtmlUrl(url, { readHeadMeta });
  if (!hints) return null;
  if (hints.kind === 'exact_uuid') {
    const live = findHtmlSessionByUuid(openSessions.filter((agent) => agent.kind !== 'terminal'), hints.uuid);
    if (live) return { sessionId: live.orcaSessionId || live.sessionId, matchKind: hints.kind, url };
    const record = await store.findSessionByAnyId(hints.uuid);
    return await isAllowed(record) ? { ...record, archived: !record.isOpen, matchKind: hints.kind, url } : null;
  }
  const record = await store.findOpenSessionReferencingHtmlPath(hints.filePath, url, {
    activeWorktreeId: profile.activeWorktreeId,
    recentTabIds: profile.activeGroupRecentTabIds,
    openSessions,
  });
  return await isAllowed(record) ? { ...record, url } : null;
}

export function resolveStatusBarTarget(snap) {
  if (!snap) return null;
  if (!snap.focusedTabNonChat) {
    const task = (snap.tasks || []).find((item) => item.isExactTab);
    return task ? { via: 'chat', task, meta: task } : null;
  }
  const meta = snap.linkedHtmlSession;
  if (!meta) return null;
  const task = (snap.tasks || []).find((item) => item.id === meta.id);
  if (task) return { via: 'html', task, meta, url: meta.url };
  return meta.archived ? { via: 'html_archived', task: null, meta, url: meta.url } : null;
}

export async function verifyHtmlStatusTarget(store, target, browserWorktreeId, registry = null, user, readHeadMeta = true) {
  const matches = (profile) => profile?.ok && !profile.focusedSessionId
    && (!profile.activeTabType || profile.activeTabType === 'browser')
    && sameWorkspace(profile.activeWorktreeId, browserWorktreeId, registry)
    && sameWorkspace(profile.activeBrowserTab?.worktreeId, browserWorktreeId, registry)
    && profile.activeBrowserTab?.url === target.url;
  const profile = await store.readProfileFocus();
  if (!matches(profile)) return false;
  const chats = await store.readStructuredChats();
  const { openSessions } = partitionStructuredChatsByOpenTabs(chats.sessions, profile);
  const activeWorkers = await store.readActiveOrchestrationWorkers?.();
  const resolved = await resolveHtmlLinkedSession(store, profile, openSessions, activeWorkers, user, readHeadMeta);
  if (!resolved?.sessionId || resolved.sessionId !== target.meta.sessionId) return false;
  store.profileCache.wsRev = -1;
  const latest = await store.readProfileFocus();
  return Boolean(matches(latest) && latest.wsRev === profile.wsRev);
}

function shortenTitle(title, length) {
  const chars = Array.from(title);
  return chars.length > length ? chars.slice(0, length).join('') + '…' : title;
}

export function htmlSessionStatusItem(target) {
  const id = 'zhixu-current-session';
  if (!target || target.via === 'chat') return { id, visible: false };
  const { task, meta } = target;
  const rawTitle = String(meta.title || '当前会话');
  const archived = target.via === 'html_archived';
  const running = task?.seg === 'ai';
  const reopen = archived || (!running && task?.tabClosed);
  return {
    id,
    visible: true,
    text: (running ? '运行中' : reopen ? '重开会话' : '回会话') + ' · ' + shortenTitle(rawTitle, 14),
    tone: reopen ? 'neutral' : 'accent',
    tooltip: (archived
      ? '当前 HTML 对应已收起会话：' + rawTitle + '\n点击原生重开该会话'
      : '当前 HTML 对应会话：' + rawTitle + '\n点击' + (task?.tabClosed ? '原生重开并' : '') + '切回会话标签页'
    ).slice(0, 240),
  };
}

export function snapshotSignature(snap) {
  if (!snap || !snap.ok) return '';
  return JSON.stringify({
    updateNotice: snap.updateNotice,
    agentIconsVersion: snap.agentIconsVersion || '',
    notifyConfig: snap.notifyConfig,
    recentNotified: snap.recentNotified,
    focusedSessionId: snap.focusedSessionId,
    hasReplyWatchTool: snap.hasReplyWatchTool,
    focusedTabNonChat: Boolean(snap.focusedTabNonChat),
    linkedHtmlSessionId: snap.linkedHtmlSession?.id || '',
    linkedHtmlArchived: Boolean(snap.linkedHtmlSession?.archived),
    degraded: Boolean(snap.sourceHealth?.degraded),
    degradedReason: snap.sourceHealth?.reason || '',
    alerts: snap.alerts,
    tasks: (snap.tasks || []).map((t) => [
      t.id, t.title, t.providerTitle || '', t.seg, t.phase, t.phaseReason, t.pendingCardKind, t.pendingCardCount, t.activeWorkerCount || 0,
      t.pinned, t.readyNotify, Boolean(t.readyNotifyAuto), t.star, t.zap, t.due, t.next, t.eta,
      t.seg === 'closing' ? Boolean(t.seen) : false,
      t.compacted, t.waitChat, t.waitCheckedAt, t.waitWatchIssue, t.waitUnbound, t.waitBindCandidates,
      Boolean(t.aiSlow), Boolean(t.unverifiedReply), Boolean(t.hasNewReply),
      // 仅对当前焦点会话保留精确 ctxK，非焦点会话按 10k 分桶避免后台工具调用引发整栏抖动
      t.isExactTab ? t.ctxK : Math.floor((t.ctxK || 0) / 10),
      t.agent, t.selectedAgent, t.engine, t.selectedEngine, Boolean(t.ctxK > 0),
      t.ctxMax, t.isFocused, t.isExactTab, Boolean(t.tabClosed), Boolean(t.isBlank), Number(t.tabIndex) || 0,
    ]),
    archived: (snap.archivedSessions || []).map((a) => [a.id, a.title, a.providerTitle || '', a.archivedAt, a.source, a.stillOpen, a.agent, a.selectedAgent, a.engine, a.selectedEngine]),
    notes: snap.notes,
    doneNotes: snap.doneNotes,
    hasDueIdeas: Boolean(snap.hasDueIdeas),
    ideaLampState: snap.ideaLampState || '',
    deadlineSoonIdeaCount: Number(snap.deadlineSoonIdeaCount) || 0,
    deadlineOverdueIdeaCount: Number(snap.deadlineOverdueIdeaCount) || 0,
    ideaWorkspaces: snap.ideaWorkspaces,
    // 仅在临会 5 分钟内精确追踪分钟倒计时，其余一律按静态时间避免每分钟重绘整个侧栏
    meetings: (snap.meetings || []).map((m) => [m.id, (m.inMin >= 0 && m.inMin <= 5) ? m.inMin : -1, Boolean(m.ongoing), m.hidden]),
    candidates: snap.candidates,
    orphans: snap.orphanClosings,
  });
}

export async function executePromoteIdea({
  paths,
  input = {},
  execFileFn = execFileAsync,
  orcaBin = ORCA_BIN,
  refreshFn = null,
  currentWorkspace = '',
  currentAgent = '',
  ideaWorkspaces = null,
}) {
  const nid = String(input?.id || '').trim();
  if (!nid) return { ok: false, message: '未找到该条灵感' };
  const user = readJson(paths.userFile, {});
  const notes = Array.isArray(user?.['念头']) ? user['念头'] : [];
  const target = notes.find((n) => n && typeof n === 'object' && !n.deleted && String(n.id) === nid);
  const title = String(target?.title || target?.text || '').trim();
  if (!target || !title) {
    return { ok: false, message: '未找到该条灵感' };
  }
  const rawContext = typeof target.context === 'string' ? target.context : String(target.quote || '');
  const context = rawContext.trim();
  const prompt = context ? `${title}\n\n背景与要求：\n${context}` : title;
  const explicitFolder = String(input?.folder || '').trim() || String(target.folder || '').trim();
  const folders = ideaWorkspaces ?? input.ideaWorkspaces;
  const inferred = inferIdeaFolder({ ...target, folder: explicitFolder }, paths, undefined, folders);
  const isDirectory = folder => {
    try { return Boolean(folder && fs.statSync(folder).isDirectory()); } catch { return false; }
  };
  if (explicitFolder && !isDirectory(inferred)) {
    return { ok: false, error: '目标目录不存在，请先重新选择目录后再开会话' };
  }
  const targetFolder = explicitFolder ? inferred
    : [inferred, snapToIdeaProjectFolder(currentWorkspace, folders, paths.devDir), paths.homeDir, os.homedir()].find(isDirectory);
  if (!targetFolder) return { ok: false, error: '未找到可用的工作区或用户目录' };
  const requestedAgent = typeof input.agent === 'string' ? input.agent.trim() : '';
  let agent = requestedAgent || String(currentAgent || '').trim();
  if (!requestedAgent) {
    try {
      const installed = await execFileFn(orcaBin, ['agent', 'installed', '--json'], { timeout: 6000 });
      const agents = JSON.parse(installed.stdout)?.result?.agents;
      if (Array.isArray(agents)) {
        agent = (agents.find(item => item.id === agent) || agents.find(item => item.default) || agents[0])?.id || '';
      }
    } catch {}
  }
  if (!agent) return { ok: false, message: '未找到可用的 Orca 代理，灵感与背景已原样保留' };
  const res = await execFileFn(orcaBin, [
    'agent', 'launch',
    '--agent', agent,
    '--worktree', 'path:' + targetFolder,
    '--prompt', prompt,
    '--surface', 'chat',
    '--focus',
    '--json',
  ], { timeout: 30000 });
  if (!res?.ok) {
    return { ok: false, message: '启动新会话失败，灵感与背景已原样保留' };
  }
  let parsed = null;
  if (typeof res.stdout === 'string' && res.stdout.trim()) {
    try {
      parsed = JSON.parse(res.stdout);
    } catch {}
  }
  if (parsed && parsed.ok === false) {
    return { ok: false, message: '启动新会话失败，灵感与背景已原样保留' };
  }
  const payload = parsed?.result && typeof parsed.result === 'object' ? parsed.result : (parsed || {});
  const sessionId = String(
    payload.orcaSessionId || payload.sessionId || payload.agentSessionId || payload.id || '',
  ).trim();
  try {
    mutateUserAction(paths, 'mark_idea_launched', { id: nid, sessionId });
  } catch (err) {
    if (err?.code === 'user_lock_busy') {
      return { ok: false, reason: 'user_lock_busy', message: '后台正在写入，请稍后重试' };
    }
    throw err;
  }
  if (refreshFn) await refreshFn('promote_idea', true);
  return { ok: true, sessionId, folder: targetFolder };
}

export async function deliverDueIdeaNotificationsWithDeps(snapshot, {
  paths,
  showNotification,
  memorySet,
  refreshFn = null,
}) {
  const notes = Array.isArray(snapshot?.notes) ? snapshot.notes : [];
  const activeUnnotifiedKeys = new Set();
  for (const n of notes) {
    if (n && n.isDue && !n.notifiedAt) {
      activeUnnotifiedKeys.add(`${n.id}:${n.wakeAt || 0}`);
    }
  }
  for (const key of Array.from(memorySet)) {
    if (!activeUnnotifiedKeys.has(key)) memorySet.delete(key);
  }
  let notifiedCount = 0;
  for (const n of notes) {
    if (!n || !n.isDue || n.notifiedAt) continue;
    const key = `${n.id}:${n.wakeAt || 0}`;
    if (memorySet.has(key)) continue;
    memorySet.add(key);
    try {
      await showNotification({
        title: '灵感已到点：' + n.text,
        body: (n.context || '点击知序右上角灯泡即可查看并新开会话').slice(0, 90),
      });
    } catch {
      memorySet.delete(key);
      continue;
    }
    try {
      const marked = mutateUserAction(paths, 'mark_idea_notified', { id: n.id });
      if (marked?.ok) notifiedCount += 1;
      else memorySet.delete(key);
    } catch {
      memorySet.delete(key);
    }
  }
  if (notifiedCount > 0 && refreshFn) {
    await refreshFn('idea_notified', true);
  }
  return notifiedCount;
}

export function createReviewFlowState() {
  return {
    state: 'IDLE',
    currentSid: '',
    switchSeq: 0,
    switchStartedAtMs: 0,
    focusedAtMs: 0,
    focusConfirmed: false,
    queueSids: [],
    originAnchor: null,
  };
}

function resetReviewFlow(flow) {
  return { ...createReviewFlowState(), switchSeq: flow.switchSeq + 1, queueSids: flow.queueSids };
}

function isOpenClosingTask(task) {
  return task.seg === 'closing' && !task.tabClosed && task.sessionId && !task.sessionId.startsWith('term-');
}

function beginReviewSwitch(flow, sid, nowMs) {
  return {
    ...flow,
    state: 'SWITCHING',
    currentSid: sid,
    switchSeq: flow.switchSeq + 1,
    switchStartedAtMs: nowMs,
    focusedAtMs: nowMs,
    focusConfirmed: false,
  };
}

export function pickNextClosingTarget(prevQueueSids, closedSid, openClosingTasks) {
  const tasks = openClosingTasks.filter(task => isOpenClosingTask(task) && task.sessionId !== closedSid);
  const idx = prevQueueSids.indexOf(closedSid);
  if (idx >= 0) {
    const bySid = new Map(tasks.map(task => [task.sessionId, task]));
    const neighbors = [...prevQueueSids.slice(idx + 1), ...prevQueueSids.slice(0, idx).reverse()];
    for (const sid of neighbors) {
      if (bySid.has(sid)) return bySid.get(sid);
    }
  }
  return tasks[0] || null;
}

export function captureOriginAnchor(snap, profileFocus, excludeSid = '', registry = null) {
  const profileWorktreeId = String(profileFocus?.activeWorktreeId || '');
  const identity = task => {
    const hostWorkspaceId = toHostWorkspaceId(task?.workspaceId || profileWorktreeId, task?.wsPath, registry);
    const wsPath = normalizeWorkspacePath(profileWorktreeId, task?.wsPath || registry?.byId.get(hostWorkspaceId)?.path);
    return { workspaceId: hostWorkspaceId, hostWorkspaceId, profileWorktreeId, wsPath };
  };
  const cur = !snap?.focusedTabNonChat && snap?.tasks?.find(task => task.isExactTab && task.seg !== 'closing' && !task.tabClosed
    && task.sessionId && task.sessionId !== excludeSid && !task.sessionId.startsWith('term-'));
  if (cur && (!profileFocus?.focusedSessionId || profileFocus.focusedSessionId === cur.sessionId)) {
    return {
      kind: 'chat', id: cur.id, sid: cur.sessionId, tabId: cur.tabId || '',
      ...identity(cur), title: cur.title || '', engine: cur.engine || '',
    };
  }
  if (snap?.focusedTabNonChat && profileFocus?.ok && !profileFocus.focusedSessionId
    && profileFocus.activeTabType !== 'agent-session' && profileFocus.activeWorktreeId && profileFocus.activeTabId) {
    return {
      kind: 'workspace_non_chat',
      ...identity(),
      tabId: String(profileFocus.activeTabId),
    };
  }
  return null;
}

function isOpenOrigin(anchor, curLiveIds, profileFocus) {
  if (anchor?.kind === 'chat') return curLiveIds.has(anchor.sid);
  return anchor?.kind === 'workspace_non_chat' && profileFocus?.ok
    && Array.isArray(profileFocus.openTabIds) && profileFocus.openTabIds.includes(anchor.tabId);
}

export function planReviewAdvance(flow, { nowMs, snap, curLiveIds, profileFocus, closedSnapshot }) {
  const closedSid = closedSnapshot.sessionId;
  const tasks = snap.tasks || [];
  const openClosingTasks = tasks.filter(task => isOpenClosingTask(task) && task.sessionId !== closedSid);
  const queueSids = openClosingTasks.map(task => task.sessionId);
  const hiddenClosedCount = tasks.filter(task => task.seg === 'closing' && task.tabClosed).length;
  const target = pickNextClosingTarget(flow.queueSids, closedSid, openClosingTasks);
  const details = { remaining: openClosingTasks.length, hiddenClosedCount, closedSnapshot };
  if (target) {
    const nextFlow = { ...beginReviewSwitch(flow, target.sessionId, nowMs), queueSids };
    return { flow: nextFlow, action: 'next', seq: nextFlow.switchSeq, target, ...details };
  }
  const nextFlow = { ...resetReviewFlow(flow), queueSids };
  const anchor = flow.originAnchor;
  const open = isOpenOrigin(anchor, curLiveIds, profileFocus);
  const live = open && anchor.kind === 'chat' && tasks.find(t => t.sessionId === anchor.sid);
  const origin = { flow: nextFlow, action: 'origin', seq: nextFlow.switchSeq, anchor,
    target: live ? { ...anchor, ...live } : undefined, ...details };
  if (open && (anchor.kind === 'workspace_non_chat' || live?.seg === 'me')) return origin;
  const topMe = tasks.find(t => t.seg === 'me' && !t.tabClosed && t.sessionId && !t.sessionId.startsWith('term-'));
  if (topMe) return { flow: nextFlow, action: 'top_me', seq: nextFlow.switchSeq, target: topMe, ...details };
  if (open) return origin;
  return { flow: nextFlow, action: 'cleared', ...details };
}

// 关页后宿主可能先选中相邻标签。仅投影面板首帧，归档与焦点校验仍读取真实快照。
export function projectReviewAdvanceFocus(snap, reviewPlan) {
  if (!['next', 'origin', 'top_me'].includes(reviewPlan?.action)) return snap;
  const id = (reviewPlan.target || reviewPlan.anchor)?.id;
  if (!id || !snap?.tasks?.some(task => task.id === id)) return snap;
  return {
    ...snap, focusedSessionId: id, focusedTabNonChat: false,
    tasks: snap.tasks.map(task => ({ ...task, isExactTab: task.id === id, isFocused: task.id === id })),
  };
}

export function reconcileReviewFlowOnSnapshot(flow, {
  nowMs, snap, curLiveIds, ownClosedSids, profileFocus, prevOpenSnapBySid, brakeMs = 450, graceMs = 2500,
}) {
  const tasks = snap.tasks || [];
  const openClosingTasks = tasks.filter(isOpenClosingTask);
  const queueSids = openClosingTasks.map(task => task.sessionId);
  let nextFlow = { ...flow, queueSids };
  const sid = flow.currentSid;

  if (flow.state === 'ACTIVE' && !curLiveIds.has(sid)) {
    if (ownClosedSids?.get(sid) > nowMs) return { flow: nextFlow, action: 'none' };
    const previous = prevOpenSnapBySid?.get(sid);
    const closedSnapshot = { id: `orca_${sid}`, seg: 'closing', ...previous, sessionId: sid, tabClosed: false };
    if (nowMs - flow.focusedAtMs < brakeMs) {
      return { flow: resetReviewFlow(nextFlow), action: 'brake', closedSnapshot };
    }
    return planReviewAdvance(flow, { nowMs, snap, curLiveIds, profileFocus, closedSnapshot });
  }

  if (flow.state === 'ACTIVE') {
    if (snap.focusedTabNonChat && snap.linkedHtmlSession?.sessionId === sid) {
      return { flow: nextFlow, action: 'none' };
    }
    const curTask = tasks.find(task => task.sessionId === sid);
    if (curTask?.seg !== 'closing') {
      nextFlow = resetReviewFlow(nextFlow);
    } else if (curTask.isExactTab) {
      nextFlow.focusConfirmed = true;
    } else if (flow.focusConfirmed || nowMs - flow.focusedAtMs >= graceMs) {
      const other = openClosingTasks.find(task => task.isExactTab);
      nextFlow = other
        ? { ...nextFlow, currentSid: other.sessionId, focusedAtMs: nowMs, focusConfirmed: true }
        : resetReviewFlow(nextFlow);
    }
  } else if (flow.state === 'SWITCHING' && nowMs - flow.switchStartedAtMs > 5000) {
    nextFlow = resetReviewFlow(nextFlow);
  }
  return { flow: nextFlow, action: 'none' };
}

function isAutoCloseWaitCandidate(task) {
  return task.seg === 'wait' && !task.tabClosed && task.phase === 'quiet'
    && !task.isExactTab && !task.waitUnsent && !task.isManualWait;
}

export function selectAutoCloseWaitCandidates(tasks, attemptedMap, nowMs, cooldownMs) {
  return tasks.filter((task) => {
    const attemptedAt = attemptedMap.get(task.id);
    return isAutoCloseWaitCandidate(task)
      && (attemptedAt === undefined || nowMs - attemptedAt >= cooldownMs);
  });
}

// Persisted workspace context normally arrives around 150–180 ms.
const WS_DELAYS = [15, 25, 35, 35, 25, 25, 25, 40, 65, 100, 150, 180, 190];
const LIVE_FOCUS_POLL_MS = 220;
const LIVE_FOCUS_TTL_MS = 6500;

export function sanitizeJsonValue(value, ancestors = new Set()) {
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (!value || typeof value !== 'object' || ancestors.has(value)) return null;
  ancestors.add(value);
  const clean = Array.isArray(value)
    ? Array.from(value, entry => sanitizeJsonValue(entry, ancestors))
    : Object.fromEntries(Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .map(([key, entry]) => [key, sanitizeJsonValue(entry, ancestors)]));
  ancestors.delete(value);
  return clean;
}

function tabTitleMatches(axTitle, title) {
  const actual = String(axTitle || '').trim();
  const expected = String(title || '').trim();
  if (!actual || !expected) return false;
  const prefix = actual.replace(/(?:…|\.\.\.)$/, '').trim();
  return actual === expected || (prefix !== actual && prefix.length >= 4 && expected.startsWith(prefix));
}

function defaultTabTitle(value) {
  const title = String(value || '').trim();
  return !title || /^(?:new (?:chat|session)|(?:codex|claude|antigravity) chat|新(?:建)?(?:会话|聊天)|未命名会话)$/i.test(title);
}

export function resolveActiveTabFromAx(axTab, { activeWorktreeId, profileFocus, liveAgents = [], workspaceRegistry }) {
  if (!axTab?.ok || axTab.skipped || axTab.activeCount !== 1) return null;
  const orders = profileFocus?.activeGroupTabOrderByWorktree || {};
  const key = Object.keys(orders).find(ws => sameWorkspace(ws, activeWorktreeId, workspaceRegistry));
  const order = orders[key];
  const agents = liveAgents.filter(agent => agent.orcaSessionId && agent.kind !== 'terminal'
    && sameWorkspace(agent.workspaceId || agent.worktreeId, activeWorktreeId, workspaceRegistry, agent.wsPath));
  if (profileFocus?.activeGroupCountByWorktree?.[key] === 1 && order?.length === axTab.count
      && Number.isInteger(axTab.activeIndex) && axTab.activeIndex >= 0 && axTab.activeIndex < order.length) {
    const tabId = order[axTab.activeIndex];
    if (!tabId) return null;
    const sid = extractSessionIdFromTabId(tabId) || agents.find(agent =>
      agent.tabId === tabId || agent.orcaSessionId === tabId)?.orcaSessionId;
    if (!sid) return { kind: 'non_chat', tabId };
    const agent = agents.find(agent => agent.orcaSessionId === sid);
    if (defaultTabTitle(axTab.activeTitle) || defaultTabTitle(agent?.title) || tabTitleMatches(axTab.activeTitle, agent.title)) {
      return { kind: 'chat', sid, tabId };
    }
  }
  const label = String(axTab.activeTitle || '').trim();
  if (defaultTabTitle(label)) return null;
  const matches = agents.filter(agent => String(agent.title || '').trim() === label);
  if (matches.length !== 1) return null;
  const [agent] = matches;
  return { kind: 'chat', sid: agent.orcaSessionId, tabId: agent.tabId || 'structured-agent-session-' + agent.orcaSessionId };
}

export function applyLiveFocusOverride(profileFocus, liveFocusHint, { liveAgents = [], workspaceRegistry, nowMs = Date.now() } = {}) {
  const hint = liveFocusHint;
  if (!profileFocus?.ok || !hint || nowMs - hint.at >= LIVE_FOCUS_TTL_MS) return profileFocus;
  const sid = hint.sid || '';
  const tabId = hint.tabId || (sid && (liveAgents.find(agent => agent.orcaSessionId === sid)?.tabId
    || 'structured-agent-session-' + sid));
  const aligned = sameWorkspace(profileFocus.activeWorktreeId, hint.wsId, workspaceRegistry)
    && (sid ? focusedOn(profileFocus, sid, tabId) : profileFocus.activeTabId === tabId);
  const diskChanged = !hint.baseFocus || profileFocus.activeTabId !== hint.baseFocus.activeTabId
    || profileFocus.focusedSessionId !== hint.baseFocus.focusedSessionId
    || !sameWorkspace(profileFocus.activeWorktreeId, hint.baseFocus.activeWorktreeId, workspaceRegistry);
  if (profileFocus.wsRev > hint.baseWsRev && (aligned || diskChanged)) return profileFocus;
  const browser = sid ? null : (hint.activeBrowserTab
    || (profileFocus.activeBrowserTab?.tabId === tabId ? profileFocus.activeBrowserTab : null));
  return { ...profileFocus, activeWorktreeId: hint.wsId, activeTabId: tabId,
    activeTabType: sid ? 'agent-session' : (browser ? 'browser' : 'non-chat'),
    focusedSessionId: sid, activeBrowserTab: browser };
}

async function readWorkspaceContext(orca) {
  return orca.host?.has('workspace.readContext')
    ? orca.host.call('workspace.readContext', {}).catch(() => null) : null;
}

function createWorkspaceSwitchGate() {
  let active = null;
  const switchState = { pendingTarget: null };
  return async run => {
    while (active) {
      try {
        const result = await active;
        if (result?.reason === 'workspace_changed' || result?.workspaceChanged) {
          throw new Error('workspace_changed');
        }
      } catch (err) {
        if (err?.message === 'workspace_changed') throw err;
      }
    }
    const operation = Promise.resolve().then(() => run(switchState));
    active = operation;
    try {
      return await operation;
    } finally {
      active = null;
    }
  };
}

async function issueWorkspaceOpen(orca, state, workspaceId) {
  const previous = state.pendingTarget;
  state.pendingTarget = workspaceId;
  const result = await orca.host.call('workspace.open', { workspaceId });
  if (result?.ok === false || result?.opened === false) state.pendingTarget = previous;
  return result;
}

async function waitForWorkspace({ read, readContext, inTarget, contextInTarget, delay, onOther = () => {}, onTarget = () => {}, targetReady = () => true }) {
  for (const ms of WS_DELAYS) {
    await delay(ms);
    const [profile, context] = await Promise.all([read(), readContext()]);
    if ((context?.workspaceId ? contextInTarget(context) : inTarget(profile)) && targetReady()) {
      onTarget();
      return { profile, context };
    }
    onOther(profile, context);
  }
  throw new Error('workspace_switch_unconfirmed');
}


export function focusedOn(profile, sid, tabId) {
  if (!profile?.ok) return false;
  if (sid && profile.activeTabType && profile.activeTabType !== 'agent-session') return false;
  if (sid && profile.focusedSessionId) return profile.focusedSessionId === sid;
  return Boolean(tabId && profile.activeTabId === tabId);
}

export async function focusVerified({ sid, tabId, title, engine, read, matches, runTabAx,
  readLiveTab, readLiveTabFresh, targetWorkspace, delay, registry, allowIndex = true, onInput = () => {}, trace = {} }) {
  const profile = await read();
  const slot = resolveTabSlot(profile, sid, tabId);
  const slotInTarget = slot && (!slot.worktreeId
    || sameWorkspace(slot.worktreeId, targetWorkspace || profile.activeWorktreeId, registry));
  const index = slot?.index == null || slot.index === '' ? NaN : Number(slot.index);
  const expectedIndex = slotInTarget && Number(slot.groupCount) === 1
    && Number.isInteger(index) && index >= 0 ? index : -1;
  const digit = allowIndex && slotInTarget ? pickTabIndexShortcut(profile, sid, tabId) : 0;
  const hasAxFocus = live => live?.ok && !live.skipped && live.activeCount === 1;
  const liveMatches = live => {
    const byTitle = tabTitleMatches(live.activeTitle, title);
    if (expectedIndex < 0) return byTitle;
    return live.activeIndex === expectedIndex
      && (byTitle || defaultTabTitle(live.activeTitle) || defaultTabTitle(title));
  };
  const verify = async delays => {
    for (const ms of delays) {
      await delay(ms);
      const [fresh, live] = await Promise.all([read(), readLiveTab?.()]);
      if (hasAxFocus(live) ? liveMatches(live) : matches(fresh)) return true;
      if (matches(fresh) && live?.cached && readLiveTabFresh) break;
    }
    if (!readLiveTabFresh) return false;
    const live = await readLiveTabFresh();
    return hasAxFocus(live) ? liveMatches(live) : matches(await read());
  };
  if (matches(profile)) {
    const live = await readLiveTab?.();
    if (!hasAxFocus(live) || liveMatches(live)) {
      trace.method = 'native_already_focused';
      return true;
    }
  }
  if (digit) {
    trace.method = 'ctrl_' + digit;
    onInput('index');
    const key = await runTabAx('select-index', String(digit), ['--require-frontmost']);
    if (key?.ok && await verify([20, 35, 55, 80, 110])) return true;
    if (key?.reason === 'orca_not_frontmost') throw new Error(key.reason);
  }
  if (!sid) throw new Error('work_tab_unavailable');
  const [candidate] = buildFocusTitleCandidates(title, engine);
  trace.usedFallback = true;
  trace.method = 'ax_focus_space';
  onInput('ax');
  const result = await runTabAx('focus', candidate, ['--no-pointer', '--strict', '--require-frontmost']);
  if (!result?.ok) throw new Error(result?.reason || 'ax_failed');
  if (!await verify([30, 50, 80, 120])) throw new Error('focus_unverified');
  return true;
}

function protectedLanding(dest, nowMs) {
  const { id, title, ws, workspaceId, wsPath, nativeId, tabId, watermark,
    updatedAt, since, star, awaited, isLife, wsTier, etaMinutes, due, dueTs, dueUrgent } = dest;
  return { sid: dest.sessionId || dest.sid, id, title, ws, workspaceId, wsPath,
    agent: dest.agent || dest.engine, nativeId, tabId, watermark, untilMs: nowMs + 2500,
    order: { updatedAt, since, star, awaited, isLife, wsTier, etaMinutes, due, dueTs, dueUrgent } };
}

export function collectHtmlCloseEdges({
  hasHealthyOpenBaseline, chatOk, profileOk, liveShrunk,
  prevOpenSnapBySid, prevTabIdBySid, curLiveIds, protectedClose,
}) {
  if (!hasHealthyOpenBaseline || !chatOk || !profileOk || !liveShrunk) return [];
  return [...prevOpenSnapBySid.entries()]
    .filter(([sid]) => sid && !sid.startsWith('term-') && sid !== protectedClose?.sid && !curLiveIds.has(sid))
    .map(([sessionId, session]) => ({
      ...session, sessionId, tabId: session.tabId || prevTabIdBySid?.get(sessionId) || '',
    }));
}

function isChatTabAbsentFromProfile(profile, sid, tabId) {
  return Boolean(profile.ok && profile.hasTabGroupsData
    && !profile.openTabSessionIds?.includes(sid)
    && (!tabId || !profile.openTabIds?.includes(tabId)));
}

export async function confirmHtmlSessionClosed(store, isLive, sid, tabId = '') {
  if (isLive(sid)) return false;
  const tabState = await store.isSessionTabOpenState(sid);
  // 界面已移除标签时，聊天库可能还有残留行。
  const closed = tabState === 'closed' || (tabState === 'open'
    && isChatTabAbsentFromProfile(await store.readProfileFocus(), sid, tabId));
  return closed && !isLive(sid);
}

export function manualCloseBatch({
  paths, protection, prevOpenSnapBySid, curLiveIds, ownClosedSids, nowMs, user, activeWorkers,
}) {
  // 悬卡能展示，但不能单独成为自动完结的证据。
  const excludeWorker = orchestrationWorkerFilter(activeWorkers, user, { allowPendingCards: false });
  let previous = new Map([...prevOpenSnapBySid].filter(([sid, item]) =>
    !excludeWorker({ ...item, sessionId: sid })));
  let protectedClose = null;
  const sid = protection?.sid;
  if (sid && nowMs < protection.untilMs && previous.has(sid) && !curLiveIds.has(sid)
      && !ownClosedSids.has(sid) && !ownClosedSids.has(protection.id)
      && !user?.['放一放']?.[protection.id] && !user?.['转等别人回']?.[protection.id]
      && !user?.['完成']?.[protection.id]) {
    previous = new Map(previous);
    previous.delete(sid);
    mutateUserAction(paths, 'pull_back', { ...protection, closedTab: true });
    protectedClose = protection;
  }
  return { protectedClose, candidates: computeManualCloseSettlements(
    previous, curLiveIds, user, ownClosedSids, Math.floor(nowMs / 1000), loadWorkspaceProfile(paths),
  ) };
}

export function createReviewAdvanceExecutor({ orca, store, runTabAx, getFlow, setFlow,
  getRegistry, registry, sleep: delay = sleep, now = Date.now, protect = () => {},
  confirm = () => {}, refresh = () => {}, readContext = async () => null, readLiveTab,
  syncAxWorkspace = () => {},
  publishFocus = () => {}, readFreshProfileFocus = async () => {
    if (store.profileCache) store.profileCache.wsRev = -1;
    return store.readProfileFocus();
  } }) {
  return async function executeReviewAdvance(plan, { isRequestCurrent = () => true,
    switchState = {}, observe = () => () => {} } = {}) {
    const { seq, action, emitStep = true } = plan;
    const started = now();
    const closedSid = plan.closedSnapshot?.sessionId || '';
    const dest = plan.target || plan.anchor;
    const sid = dest.sessionId || dest.sid || '';
    const tabId = dest.tabId || '';
    const map = getRegistry?.() || registry;
    const hostId = toHostWorkspaceId(dest.hostWorkspaceId || dest.workspaceId, dest.wsPath, map);
    const wsName = id => map?.byId.get(id)?.name || normalizeWorkspacePath(id).split('/').pop() || id || '-';
    const toWs = dest.ws || wsName(hostId);
    const trace = { method: '-', usedFallback: false };
    let before, baseline, context, liveBaseline, lastInput, sameWs = false, switchedWs = false, verified = false, rolledBack = false;
    let reason = '-', takenOver = false, workspaceChanged = false, targetObserved = false, allowIndexDrift = false;
    let stopObserving = () => {};
    const isCurrent = () => isRequestCurrent() && seq === getFlow().switchSeq;
    const inTarget = p => p?.ok && (!hostId || sameWorkspace(p.activeWorktreeId, hostId, map, '', dest.wsPath));
    const matches = p => inTarget(p) && focusedOn(p, sid, tabId);
    const contextInTarget = ctx => !hostId || sameWorkspace(ctx?.workspaceId, hostId, map, ctx?.path, dest.wsPath);
    const readGuardedContext = async () => {
      const ctx = await readContext();
      ensureCurrent();
      return ctx;
    };
    const snapshot = p => ({
      hostWsId: toHostWorkspaceId(p.activeWorktreeId, '', map), profileWsId: p.activeWorktreeId,
      activeTabId: p.activeTabId, focusedSid: p.focusedSessionId,
    });
    const unchanged = (p, ref) => sameWorkspace(p.activeWorktreeId, ref.profileWsId, map)
      && p.activeTabId === ref.activeTabId && p.focusedSessionId === ref.focusedSid;
    const yieldFocus = () => {
      takenOver = true;
      throw new Error('user_takeover');
    };
    const ensureCurrent = () => { if (!isCurrent() || workspaceChanged) yieldFocus(); };
    const fresh = async () => {
      ensureCurrent();
      const p = await readFreshProfileFocus();
      ensureCurrent();
      if (!p?.ok) throw new Error('profile_unavailable');
      return p;
    };
    const checkOpen = p => {
      if (p.hasTabGroupsData && !p.openTabSessionIds?.includes(sid) && !p.openTabIds?.includes(tabId)) {
        throw new Error('target_closed');
      }
    };
    const guardedRead = async (rollback = false) => {
      const p = await fresh();
      if (matches(p)) return p;
      if (!unchanged(p, baseline) && !(closedSid && p.focusedSessionId === closedSid)) {
        // 首次按键可能因标签顺序变动落错。只认一次同区偏移，后续变化让权。
        const diskCaughtWorkspace = switchedWs && context?.workspaceId
          && !sameWorkspace(baseline.profileWsId, hostId, map) && inTarget(p);
        if (!diskCaughtWorkspace && (!allowIndexDrift || !inTarget(p))) yieldFocus();
        baseline = snapshot(p);
      }
      allowIndexDrift = false;
      if (!rollback) {
        if (switchedWs && !inTarget(p) && !context?.workspaceId) yieldFocus();
        checkOpen(p);
      }
      return p;
    };
    const front = async () => {
      ensureCurrent();
      const fm = await runTabAx('is-frontmost');
      ensureCurrent();
      if (!fm?.ok || !fm.frontmost) yieldFocus();
    };
    const checkContext = async () => {
      const ctx = await readGuardedContext();
      if (ctx?.workspaceId && !contextInTarget(ctx)) { workspaceChanged = true; yieldFocus(); }
    };
    let refreshContainer = false;
    const guardedLiveTab = readLiveTab && (async () => {
      const refresh = refreshContainer;
      refreshContainer = false;
      const [live] = await Promise.all([readLiveTab(refresh), checkContext()]);
      ensureCurrent();
      if (live?.skipped) yieldFocus();
      return live;
    });
    const rememberLiveTab = async () => {
      const live = await guardedLiveTab?.();
      return live?.ok && live.activeCount === 1
        ? JSON.stringify([live.activeIndex, live.activeTitle, live.count]) : null;
    };
    const guardInput = async () => {
      await checkContext();
      const current = await rememberLiveTab();
      if (current && liveBaseline && current !== liveBaseline && lastInput !== 'index') yieldFocus();
      liveBaseline = current;
    };
    // 守护进程失联时，一次性调用也必须重新核对现场，防止重放过时按键。
    const guardedAx = async (action, title, flags) => {
      await guardInput();
      lastInput = action === 'select-index' ? 'index' : 'ax';
      return runTabAx(action, title, flags, {
        beforeRetry: async () => {
          allowIndexDrift = false;
          await guardInput();
          const p = await guardedRead();
          return !matches(p) && isCurrent() && (context?.workspaceId || inTarget(p));
        },
      });
    };
    const open = async id => {
      const response = await issueWorkspaceOpen(orca, switchState, id);
      if (response?.ok === false || response?.opened === false) throw new Error('workspace_open_failed');
    };
    const send = step => {
      const result = { ...step, verified, switchedWs, rolledBack, method: trace.method,
        ...(workspaceChanged ? { workspaceChanged } : {}),
        usedFallback: trace.usedFallback, reason, hiddenClosedCount: plan.hiddenClosedCount || 0 };
      if (emitStep && step.mode && isCurrent()) {
        orca.panels.post('review.step', sanitizeJsonValue({ ...result, closedSnapshot: plan.closedSnapshot }));
      }
      return result;
    };
    try {
      let p = await fresh();
      context = await readGuardedContext();
      before = baseline = snapshot(p);
      if (context?.workspaceId) before.hostWsId = toHostWorkspaceId(context.workspaceId, context.path, map);
      sameWs = context?.workspaceId ? contextInTarget(context) : inTarget(p);
      if (sameWs && switchState.pendingTarget) {
        if (!contextInTarget({ workspaceId: switchState.pendingTarget })) throw new Error('workspace_switch_unconfirmed');
        switchState.pendingTarget = null;
      }
      if (sameWs && matches(p) && !readLiveTab) {
        trace.method = 'native_already_focused';
      } else {
        checkOpen(p);
        if (!sameWs) {
          if (!hostId || !before.hostWsId || !orca.host.has('workspace.open')) throw new Error('workspace_unavailable');
          await front();
          p = await guardedRead();
          ensureCurrent();
          if (context?.workspaceId || !matches(p)) {
            stopObserving = observe(ctx => {
              if (!ctx?.workspaceId) return;
              if (contextInTarget(ctx)) targetObserved = true;
              else if (targetObserved || !sameWorkspace(ctx.workspaceId, before.hostWsId, map, ctx.path)) workspaceChanged = true;
            });
            await open(hostId);
            switchedWs = true;
            refreshContainer = true;
          }
          if (switchedWs) {
            ({ profile: p, context } = await waitForWorkspace({
              read: readFreshProfileFocus, readContext, inTarget, contextInTarget, delay,
              onTarget: () => { targetObserved = true; },
              onOther: (profile, ctx) => {
                const observed = ctx?.workspaceId || profile?.activeWorktreeId;
                if (workspaceChanged || (observed
                  && !sameWorkspace(observed, before.hostWsId, map, ctx?.path))) {
                  workspaceChanged = true;
                  yieldFocus();
                }
                if (isCurrent() && !unchanged(profile, before) && !inTarget(profile)
                  && profile.focusedSessionId !== closedSid) yieldFocus();
              },
            }));
            if (!workspaceChanged) switchState.pendingTarget = null;
            ensureCurrent();
            if (inTarget(p)) baseline = snapshot(p);
          }
        }
        syncAxWorkspace(context?.workspaceId ? context : { workspaceId: p.activeWorktreeId });
        liveBaseline = await rememberLiveTab();
        if (matches(p) && !readLiveTab) trace.method = switchedWs ? 'workspace_active_tab' : 'native_already_focused';
        else await focusVerified({ sid, tabId, title: dest.title, engine: dest.agent || dest.engine,
          read: guardedRead, matches, runTabAx: guardedAx, readLiveTab: guardedLiveTab, targetWorkspace: hostId,
          delay, registry: map, trace, onInput: kind => { ensureCurrent(); allowIndexDrift = kind === 'index'; } });
      }
      ensureCurrent();
      verified = true;
      publishFocus({ sid, tabId }, hostId || p.activeWorktreeId, p);
      if (action === 'next') confirm(sid, true);
      else if (sid && dest.seg === 'me') protect(protectedLanding(dest, now()));
      refresh();
      return send({ mode: action, targetId: dest.id, targetTitle: dest.title || '', targetWs: toWs, remaining: plan.remaining });
    } catch (err) {
      reason = err.message || 'failed';
      if (reason === 'orca_not_frontmost') takenOver = true;
      allowIndexDrift = false;
      if (!takenOver && !workspaceChanged && switchedWs && isCurrent() && !verified) {
        try {
          await front();
          await guardInput();
          const latest = await guardedRead(true);
          ensureCurrent();
          if (!matches(latest) && (context?.workspaceId || inTarget(latest))) {
            stopObserving();
            await open(before.hostWsId);
            rolledBack = true;
          }
        } catch { /* 前台或焦点无法确认时，不再争夺焦点。 */ }
      }
      if (takenOver || !isCurrent()) {
        reason = 'user_takeover';
        return send({});
      }
      if (action !== 'next') return send({ mode: 'cleared', remaining: 0 });
      const title = String(dest.title || '').slice(0, 24);
      const back = rolledBack ? '，已退回原工作区' : '';
      const message = reason === 'ambiguous_match'
        ? '下一条看后可关在〔' + toWs + '〕存在同名标签「' + title + '」' + back + '，请从侧栏点开'
        : '未能切到〔' + toWs + '〕的「' + title + '」' + back;
      return send({ mode: 'failed', message });
    } finally {
      stopObserving();
      if (!verified && isCurrent()) {
        setFlow(resetReviewFlow(getFlow()));
        refresh();
      }
      orca.log?.(`zhixu-order review-advance: seq=${seq} action=${action} closedSid=${closedSid} targetSid=${sid || '-'} fromWs=${wsName(before?.hostWsId)} toWs=${toWs} sameWs=${sameWs} switchedWs=${switchedWs} method=${trace.method} fallback=${trace.usedFallback} verified=${verified} rolledBack=${rolledBack} elapsedMs=${now() - started} reason=${reason}`);
    }
  };
}

let activeWorker;

export function deactivate() {
  activeWorker?.dispose();
}

export default async function activate(orca, { liveRetryMs = 5000 } = {}) {
  const tabAx = new TabAxDaemon();
  // A scan already running when the user clicks cannot block the input daemon.
  const livePollAx = new TabAxDaemon();
  const runTabAx = tabAx.run.bind(tabAx);
  const handlePanel = (name, handler) => orca.panels.handle(name, async input =>
    sanitizeJsonValue(await handler(input)));
  let workspaceRegistry = createWorkspaceRegistry();
  let postClearProtectedMe = null;
  let integrationSettings = await readIntegrationSettings(orca);
  let integrationGen = 0;
  const initialNotify = await readReadyNotifyConfig(orca);
  let notifyConfig = initialNotify.config ?? { mode: 'off', strongSound: true };
  let notifyModeKnown = initialNotify.ok;
  let notifySoundKnown = initialNotify.ok;
  let notifyReloadQueued = false;
  let notifyConfigVersion = 0;
  let notifyWritesPending = 0;
  let notifySettingWrites = Promise.resolve();
  const readyTaskEdits = new Map();

  function latestReadyTask(id) {
    const row = lastSnapshot?.tasks?.find(task => task.id === id);
    const edit = readyTaskEdits.get(id);
    return row && edit ? { ...row, ...edit } : row;
  }

  async function reloadNotifyConfig() {
    if (notifyWritesPending) {
      notifyReloadQueued = true;
      return;
    }
    const version = ++notifyConfigVersion;
    const result = await readReadyNotifyConfig(orca);
    if (!result.ok || version !== notifyConfigVersion || disposed) return;
    notifyConfig = result.config;
    notifyModeKnown = true;
    notifySoundKnown = true;
    if (notifyConfig.mode === 'off') clearReadyFollowups();
  }

  function saveNotifySetting(key, value, patch) {
    notifyConfigVersion += 1;
    notifyWritesPending += 1;
    const write = notifySettingWrites.then(async () => {
      try {
        await orca.settings.set(key, value);
        notifyConfig = { ...notifyConfig, ...patch };
        if (Object.hasOwn(patch, 'mode')) notifyModeKnown = true;
        if (Object.hasOwn(patch, 'strongSound')) notifySoundKnown = true;
        if (notifyConfig.mode === 'off') clearReadyFollowups();
      } catch (err) {
        notifyReloadQueued = true;
        throw err;
      } finally {
        notifyConfigVersion += 1;
        notifyWritesPending -= 1;
        // Settings callbacks can be awaited by settings.set, so refresh here only after the write drains.
        if (!notifyWritesPending && notifyReloadQueued) {
          notifyReloadQueued = false;
          await reloadNotifyConfig();
        }
      }
    });
    notifySettingWrites = write.catch(() => {});
    return write;
  }
  const readyNotifyTracker = createReadyNotifyTracker();
  const recentNotifiedByTaskId = new Map();
  const readyFlashMs = 2000;
  let readyNotifyTimer;
  let readyFlashTimer;

  function clearReadyFollowups() {
    readyNotifyTracker.clearFollowups();
    clearTimeout(readyNotifyTimer);
  }

  function cancelReadyFollowup(id) {
    readyNotifyTracker.cancel(id);
    if (readyNotifyTracker.nextDueAt() === null) clearTimeout(readyNotifyTimer);
  }

  function scheduleReadyFollowup(gen, minDelay = 0) {
    clearTimeout(readyNotifyTimer);
    const due = readyNotifyTracker.nextDueAt();
    if (due === null || !integrationIsCurrent(gen)) return;
    readyNotifyTimer = setTimeout(() => {
      if (!integrationIsCurrent(gen)) return;
      void refreshFreshSnapshot('ready.followup').catch(() => {}).finally(() => {
        if (integrationIsCurrent(gen)) scheduleReadyFollowup(gen, 1000);
      });
    }, Math.max(minDelay, due - Date.now()));
  }

  function readyFlashSnapshot() {
    const now = Date.now();
    for (const [id, at] of recentNotifiedByTaskId) {
      if (now - at >= readyFlashMs) recentNotifiedByTaskId.delete(id);
    }
    return Object.fromEntries(recentNotifiedByTaskId);
  }

  function broadcastReadyFlash(gen) {
    clearTimeout(readyFlashTimer);
    if (!integrationIsCurrent(gen)) return;
    const recentNotified = readyFlashSnapshot();
    if (lastSnapshot) lastSnapshot.recentNotified = recentNotified;
    if (lastDisplaySnapshot) {
      lastDisplaySnapshot = { ...lastDisplaySnapshot, recentNotified, snapshotSeq: ++snapshotSeq };
      try {
        const signature = snapshotSignature(lastDisplaySnapshot);
        orca.panels.post('board.updated', lastDisplaySnapshot);
        lastSignature = signature;
      } catch {}
    }
    if (recentNotifiedByTaskId.size) {
      const first = Math.min(...recentNotifiedByTaskId.values());
      readyFlashTimer = setTimeout(() => {
        if (integrationIsCurrent(gen)) broadcastReadyFlash(gen);
      }, Math.max(0, first + readyFlashMs - Date.now()));
    }
  }
  let focusBridgeHandle;
  let paths = createPaths(os.homedir(), process.env, integrationSettings);
  const manifest = readJson(path.join(PLUGIN_DIR, 'orca-plugin.json'), {});
  function createUpdates() {
    const gen = integrationGen;
    return createUpdateNoticeState({
      storage: orca.storage,
      seenFile: path.join(paths.attDir, 'orca_seen_version.json'),
      currentVersion: manifest.version,
      changelog: readJson(path.join(PLUGIN_DIR, 'CHANGELOG.json'), {}),
      onCleared: refreshClearedUpdateNotice,
      isCurrent: () => integrationIsCurrent(gen),
    });
  }
  let updates = createUpdates();
  let profile = loadWorkspaceProfile(paths);
  const settingsKey = 'zhixu.explicitWorkspaceSettings';
  const storedSettings = Promise.resolve().then(() => orca.storage?.get?.(settingsKey))
    .then(keys => new Set(Array.isArray(keys) ? keys : []), () => new Set());
  let settingsWrite = Promise.resolve();
  const dbPaths = createOrcaDbPaths();
  const store = new OrcaNativeStore(dbPaths, { pythonBin: PYTHON_BIN });

  let alarmTimer = null;
  let debounceTimer = null;
  let debounceDueAt = 0;
  let debounceStartedAt = 0;
  let queuedForcePost = false;
  let inFlight = null;
  const refreshContext = new AsyncLocalStorage();
  let pendingRefresh = false;
  let pendingForcePost = false;
  let lastSnapshot = null;
  let snapshotSeq = Date.now() * 1000;
  const readAgentIcons = createNativeAgentIconReader({ orcaBin: process.env.ORCA_BIN || ORCA_BIN });
  let agentIconPack = readAgentIcons();
  const waitBindCandidates = new Map();
  const wechatOperations = new Map();

  function queueWechatOperation(key, run) {
    const previous = wechatOperations.get(key);
    const pending = previous ? previous.then(run, run) : Promise.resolve().then(run);
    wechatOperations.set(key, pending);
    const release = () => { if (wechatOperations.get(key) === pending) wechatOperations.delete(key); };
    void pending.then(release, release);
    return pending;
  }

  function stopWechatWatch(key, nativeId, reason, { legacyResolve = false } = {}) {
    const gen = integrationGen;
    const isCurrent = () => legacyIsCurrent(gen);
    if (!isCurrent()) return false;
    const stoppable = wait => isWechatWait(wait) && wait.expired_reason !== 'timeout_24h';
    if (!key || (!wechatOperations.has(key) && !waitsForSession(paths, key, nativeId).some(stoppable))) return false;

    void queueWechatOperation(key, async () => {
      if (!isCurrent()) return;
      const waits = waitsForSession(paths, key, nativeId).filter(stoppable);
      if (!waits.length) return;
      // The tool accepts the bare and prefixed Orca ID. Pass the ledger ID as
      // well for waits registered under a different native session ID.
      const canonical = id => String(id).replace(/^orca_/, '');
      const sessions = new Set();
      for (const wait of waits) {
        const session = String(wait.session_id || wait.session_key);
        sessions.add(canonical(session) === canonical(key) ? key : session);
      }
      let failure = '';
      for (const session of sessions) {
        if (!isCurrent()) return;
        const tool = paths.replyWatchTool;
        if (!tool || !fs.existsSync(tool)) {
          failure = 'tool_missing';
          break;
        }
        const result = await execFileAsync(PYTHON_BIN, ['-B', tool, 'stop-session', '--session', session, '--reason', reason],
          { timeout: 20_000 });
        let rejected = false;
        try { rejected = JSON.parse(result.stdout)?.ok === false; } catch {}
        if (!result.ok || rejected) {
          failure = /invalid choice/.test(result.stderr) ? 'unsupported_command' : 'stop_failed';
          break;
        }
      }
      if (!isCurrent()) return;
      if (legacyResolve && ['tool_missing', 'unsupported_command'].includes(failure)) {
        await resolveWaits(paths, waits, isCurrent);
        if (!isCurrent()) return;
      }
      const waitId = wait => String(wait.wait_id || wait.id);
      const open = loadOpenWaits(paths.waitingLedgerPath).filter(isWechatWait);
      const openIds = new Set(open.map(waitId));
      const attemptedIds = new Set(waits.map(waitId));
      const remaining = [...attemptedIds].filter(id => openIds.has(id));
      if (remaining.length && !failure) failure = 'wait_still_open';
      const prior = readJson(paths.replyWatchStopPath, null)?.failedWaitIds;
      const failedWaitIds = (Array.isArray(prior) ? prior : [])
        .filter(id => openIds.has(id) && !attemptedIds.has(id));
      atomicWriteJson(paths.replyWatchStopPath, {
        at: Date.now() / 1000, session: key, reason, ok: !failure, failure,
        failedWaitIds: [...failedWaitIds, ...remaining],
      });
      if (failure) orca.log?.(`zhixu-order wechat stop: ${failure}`);
      scheduleDebouncedRefresh('wechat_stop', 0);
    }).catch(() => {
      if (isCurrent()) orca.log?.('zhixu-order wechat stop: status_write_failed');
    });
    return true;
  }
  let lastDisplaySnapshot = null;
  let lastSignature = '';
  let lastFocusedContext = null;
  const withWorkspaceSwitch = createWorkspaceSwitchGate();
  let focusRequestSeq = 0;
  let liveFocusHint = null;
  let liveFocusInputs = null;
  let liveAxState = null;
  let liveAxDirty = true;
  let liveAxEpoch = 0;
  let liveAxWorkspace = null;
  let livePollInFlight = false;
  let focusBusyCount = 0;
  const workspaceFocusObservers = new Set();
  let disposed = false;

  function integrationIsCurrent(gen) {
    return !disposed && gen === integrationGen;
  }

  function legacyIsCurrent(gen) {
    return integrationIsCurrent(gen) && integrationSettings.enableLegacyLocalIntegration;
  }

  function canReadHtmlHead(filePath) {
    return integrationSettings.enableLegacyLocalIntegration || !isLegacyHomePath(filePath);
  }

  function isLegacyHomePath(filePath) {
    const root = path.join(paths.homeDir, '.claude');
    const absolute = path.resolve(filePath);
    return absolute === root || absolute.startsWith(root + path.sep);
  }

  function setLiveFocusHint(target, wsId, profile, source) {
    liveFocusHint = { ...target, wsId, source, at: Date.now(), baseWsRev: profile?.wsRev, baseFocus: profile };
  }

  function beginFocus() {
    focusBusyCount += 1;
    return () => {
      focusBusyCount -= 1;
      if (!focusBusyCount && liveAxDirty) void pollLiveFocus();
    };
  }

  function alignLiveAxWorkspace(context, force = false) {
    if (!force && (!context?.workspaceId || sameWorkspace(context.workspaceId,
      liveAxWorkspace?.workspaceId, workspaceRegistry, context.path, liveAxWorkspace?.path))) return;
    liveAxWorkspace = context;
    liveAxDirty = true;
    liveAxState = null;
    liveAxEpoch += 1;
  }

  const readLiveTab = (refresh = false, cachedOnly = false) => {
    const flags = ['--only-frontmost', '--epoch', String(liveAxEpoch)];
    if (refresh) flags.push('--refresh-container');
    if (cachedOnly) flags.push('--cached-only');
    return runTabAx('active-tab', '', flags, { timeout: 600 });
  };

  async function pollLiveFocus() {
    if (disposed || focusBusyCount || livePollInFlight || !liveFocusInputs) return;
    livePollInFlight = true;
    const epoch = liveAxEpoch;
    const hintAtStart = liveFocusHint;
    const requestAtStart = focusRequestSeq;
    const profileFocus = liveFocusInputs.profileFocus;
    const flags = ['--only-frontmost', '--epoch', String(epoch)];
    if (liveAxDirty) flags.push('--refresh-container');
    try {
      const [ax, freshContext] = await Promise.all([
        livePollAx.run('active-tab', '', flags, { timeout: 600 }),
        liveAxDirty ? readWorkspaceContext(orca) : Promise.resolve(null),
      ]);
      if (disposed || focusBusyCount || epoch !== liveAxEpoch || requestAtStart !== focusRequestSeq || hintAtStart !== liveFocusHint) return;
      if (!ax?.ok || ax.skipped || ax.activeCount !== 1) return;
      if (freshContext?.workspaceId) lastFocusedContext = freshContext;
      const ctx = lastFocusedContext;
      if (epoch && !ctx?.workspaceId) return;
      liveAxDirty = false;
      const wsId = ctx?.workspaceId || profileFocus.activeWorktreeId;
      const signature = JSON.stringify([ax.activeIndex, ax.activeTitle, ax.count]);
      if (signature === liveAxState) return;
      const target = resolveActiveTabFromAx(ax, { activeWorktreeId: wsId, profileFocus,
        liveAgents: liveFocusInputs.liveAgents, workspaceRegistry });
      if (!target) return;
      if (target.kind === 'non_chat') {
        target.activeBrowserTab = await store.readBrowserTabById(
          profileFocus.openTabWorktreeByTabId?.[target.tabId] || wsId, target.tabId);
        if (disposed || focusBusyCount || epoch !== liveAxEpoch || requestAtStart !== focusRequestSeq || hintAtStart !== liveFocusHint) return;
      }
      liveAxState = signature;
      const current = applyLiveFocusOverride(profileFocus, liveFocusHint, { workspaceRegistry });
      if (sameWorkspace(current.activeWorktreeId, wsId, workspaceRegistry)
          && (target.sid ? lastSnapshot?.focusedSessionId === 'orca_' + target.sid || focusedOn(current, target.sid, target.tabId)
            : lastSnapshot?.focusedTabNonChat && current.activeTabId === target.tabId)) return;
      setLiveFocusHint(target, wsId, profileFocus, 'live_ax');
      scheduleDebouncedRefresh('live_ax_focus', 15, { priority: true });
    } finally {
      livePollInFlight = false;
      if (!disposed && epoch !== liveAxEpoch) void pollLiveFocus();
    }
  }
  let lastLiveIds = new Set();
  let prevOpenSnapBySid = new Map();
  // 保留已打开但侧栏未列出的会话，完结时仍要联动关页。
  let prevLiveChatBySid = new Map();
  let prevProfileOpenIds = new Set();
  let prevTabIdBySid = new Map();
  let hasHealthyOpenBaseline = false;
  const tabCloseAlign = { sid: '', sidStartedAt: 0, batchStartedAt: 0 };
  const recentlyClosedTabIds = new Map();
  const recentlyClosedSessionIds = new Map();
  const lastStatusBarPayloadById = new Map();
  const closeLinkedHtmlTabs = createHtmlTabAutoCloser({
    store, execFileAsync, orcaBin: ORCA_BIN,
    isSessionStillClosed: (sid, tabId) => confirmHtmlSessionClosed(store, (id) => lastLiveIds.has(id), sid, tabId),
    log: (line) => orca.log?.(line),
  });
  const ownClosedSids = new Map();
  const settlingReviewSids = new Map();
  let reviewFlow = createReviewFlowState();
  let reviewFoldOpen = false;
  const autoCloseWaitAttempts = new Map();
  let closeQueue = Promise.resolve();
  const closeCancelSeqByKey = new Map();
  let activeClose = null;

  let cachedSearchHits = [];
  let cachedSearchAt = 0;
  let lastMeetingsTriggerAt = 0;
  let lastReconcileAt = 0;
  let driverLogged = false;
  const notifiedMeetings = new Set();
  const notifyingIdeaKeys = new Set();
  const fsWatchers = [];
  const liveRegistry = createLiveStatusRegistry();
  const terminalByPane = liveRegistry.getTerminalByPane();
  let lastHydratedAt = 0;
  let hydrationFailedAt = 0;
  let hydrationRetry;
  let manualHydrationRequested = false;

  async function hydrateLiveRegistry(reason) {
    if (hydrationFailedAt) {
      const remaining = liveRetryMs - (Date.now() - hydrationFailedAt);
      if (remaining > 0) {
        if (reason === 'live.retry' && !disposed) {
          hydrationRetry = setTimeout(() => void requestRefresh('live.retry'), remaining);
        }
        return null;
      }
    }
    const token = liveRegistry.beginHydration();
    const res = await readWorktreePsViaCli();
    clearTimeout(hydrationRetry);
    if (!res.ok) {
      hydrationFailedAt = Date.now();
      orca.log?.(`zhixu-order worktree ps failed (${reason}), retry in ${liveRetryMs}ms`);
      if (!disposed) hydrationRetry = setTimeout(() => void requestRefresh('live.retry'), liveRetryMs);
      return null;
    }
    liveRegistry.applyWorktreePsSnapshot(res.worktrees, token);
    lastHydratedAt = Date.now();
    hydrationFailedAt = 0;
    orca.log?.(`zhixu-order live hydrated (${reason}) at ${lastHydratedAt}, chats=${liveRegistry.getChatStatusMap().size}`);
    return res.worktrees;
  }
  const trailFingerprints = new Map();

  function bumpCloseCancel(key) {
    closeCancelSeqByKey.set(key, (closeCancelSeqByKey.get(key) || 0) + 1);
  }

  function enqueueTabClose(key, taskFn) {
    const expectedSeq = closeCancelSeqByKey.get(key) || 0;
    const isCancelled = () => (closeCancelSeqByKey.get(key) || 0) !== expectedSeq;
    const result = closeQueue.then(async () => {
      if (isCancelled()) return false;
      activeClose = { key, result };
      try {
        return await taskFn(isCancelled);
      } finally {
        activeClose = null;
      }
    });
    closeQueue = result.catch(() => {});
    return result;
  }

  function userLockBusyResponse() {
    return { ok: false, reason: 'user_lock_busy', message: '后台正在写入，请稍后重试' };
  }

  function scheduleAlarm(delayMs) {
    // 快照已限制常规刷新间隔，灵感截止可能只剩几秒，不能再次延后。
    if (alarmTimer) clearTimeout(alarmTimer);
    alarmTimer = setTimeout(() => {
      alarmTimer = null;
      void requestRefresh('alarm');
    }, delayMs || 60_000);
  }

  function scheduleDebouncedRefresh(reason, delayMs = 140, { shorten = false, forcePost = false, priority = false } = {}) {
    if (forcePost) queuedForcePost = true;
    const now = Date.now();
    if (!debounceTimer) debounceStartedAt = now;
    const targetDue = Math.min(now + delayMs, debounceStartedAt + 500);
    if (debounceTimer) {
      // 双库关标签微屏障等待期：绝不让后到的 120ms/140ms 事件把 30ms 对齐探针往后推迟
      if ((tabCloseAlign.batchStartedAt > 0 || reviewFlow.state === 'ACTIVE') && targetDue > debounceDueAt && !forcePost) {
        return;
      }
      // 非高优事件不缩短已有合并防抖窗；高优 UI/焦点事件（priority/shorten/forcePost）可提前响应，不被 220ms 慢监控拖慢
      if (!shorten && !priority && !forcePost && targetDue < debounceDueAt) {
        return;
      }
      clearTimeout(debounceTimer);
    }
    debounceDueAt = targetDue;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      debounceDueAt = 0;
      const shouldForce = queuedForcePost;
      queuedForcePost = false;
      void requestRefresh(reason, shouldForce);
    }, Math.max(0, targetDue - Date.now()));
  }

  function queueRefreshAfterFlight(forcePost) {
    pendingRefresh = true;
    if (forcePost) pendingForcePost = true;
  }

  async function requestRefresh(reason = 'event', forcePost = false) {
    if (disposed) return null;
    if (reason === 'cmd.refresh') manualHydrationRequested = true;
    if (inFlight) {
      queueRefreshAfterFlight(forcePost);
      if (refreshContext.getStore() === inFlight) {
        orca.log?.(`zhixu-order: deferred reentrant refresh (${reason})`);
        return lastSnapshot;
      }
      return inFlight;
    }
    // Publish the promise before collection can call back into a refresh entry point.
    const flight = Promise.resolve().then(() =>
      refreshContext.run(flight, () => collectSnapshot(reason, forcePost))
    ).finally(() => {
      inFlight = null;
      if (pendingRefresh) {
        const nextForce = pendingForcePost;
        pendingRefresh = false;
        pendingForcePost = false;
        scheduleDebouncedRefresh('coalesced', reviewFlow.state === 'ACTIVE' ? 25 : (nextForce ? 60 : 140), { forcePost: nextForce, priority: nextForce });
      }
    });
    inFlight = flight;
    return flight;
  }

  async function collectSnapshot(reason = 'event', forcePost = false) {
    if ((!notifyModeKnown || !notifySoundKnown) && reason !== 'init') await reloadNotifyConfig();
    const gen = integrationGen;
    const flowAtRead = reviewFlow;
    const focusSeqAtRead = focusRequestSeq;
    const contextEpochAtRead = liveAxEpoch;
    const needHydration = !liveRegistry.isHydrated() || hydrationFailedAt || reason === 'init'
      || reason === 'cmd.refresh' || manualHydrationRequested;
    manualHydrationRequested = false;
    const [chatRes, closedRes, bgRes, profileRes, orchWorkersRes, wsRes, projRes, histRes, ctxRes, hostAgentsRes, hydratedWorktrees] = await Promise.all([
      store.readStructuredChats(),
      store.readRecentClosedChats(0, HISTORY_BROWSE_LIMIT),
      store.readBackgroundChats(ARCHIVE_WINDOW_SEC, 30),
      store.readProfileFocus(),
      store.readActiveOrchestrationWorkers(),
      orca.host.has('workspace.list')
        ? orca.host.call('workspace.list', { includeStatus: true }).catch(() => ({ workspaces: [] }))
        : Promise.resolve({ workspaces: [] }),
      orca.host.has('project.list')
        ? orca.host.call('project.list').catch(() => ({ projects: [] }))
        : Promise.resolve({ projects: [] }),
      orca.host.has('agent.listSessions')
        ? orca.host.call('agent.listSessions', { limit: 80 }).catch(() => ({ sessions: [] }))
        : Promise.resolve({ sessions: [] }),
      orca.host.has('workspace.readContext')
        ? orca.host.call('workspace.readContext').catch(() => lastFocusedContext)
        : Promise.resolve(lastFocusedContext),
      orca.host.has('agents.list')
        ? orca.host.call('agents.list').catch(() => ({ agents: [] }))
        : Promise.resolve({ agents: [] }),
      needHydration ? hydrateLiveRegistry(reason) : null,
    ]);

    if (!integrationIsCurrent(gen)) return null;
    if (chatRes.ok === false || profileRes.ok === false) hasHealthyOpenBaseline = false;

    if (!driverLogged && store.driver.kind) {
      driverLogged = true;
      orca.log?.(`zhixu-order native store ready: driver=${store.driver.kind}, chatOk=${chatRes.ok}, profileOk=${profileRes.ok}, ctxWs=${ctxRes?.workspaceId || ''}, profileWs=${profileRes.activeWorktreeId || ''}, focusTab=${profileRes.focusedSessionId || ''}`);
    }

    if (ctxRes && contextEpochAtRead === liveAxEpoch) lastFocusedContext = ctxRes;

    const workspaces = wsRes?.workspaces || [];
    if (workspaces.length) workspaceRegistry = createWorkspaceRegistry(workspaces);
    const focusedWsId = String(ctxRes?.workspaceId || '');
    const hostAgents = (hostAgentsRes?.agents || []).map((a) => ({ ...a, workspaceId: focusedWsId }));

    // 每次快照先按真实终端清单裁剪已关闭终端的旧事件缓存，避免关窗后仍留「AI 在做 / 待批权限」
    pruneClosedTerminals(terminalByPane, ctxRes, hostAgents);

    let liveAgents = [];
    let orphanedClosedChats = [];
    let activeWorktreeId = String(ctxRes?.workspaceId || profileRes.activeWorktreeId || '');
    let sourceHealth = { mode: 'native', degraded: false, reason: '', driver: store.driver.kind || 'unknown' };

    const nowMs = Date.now();
    const nowSecNow = nowMs / 1000;

    let worktrees = hydratedWorktrees;
    if (chatRes.ok) {
      const { openSessions, orphanedClosed } = partitionStructuredChatsByOpenTabs(
        chatRes.sessions,
        profileRes,
        nowSecNow,
        hasHealthyOpenBaseline ? prevProfileOpenIds : null,
      );
      orphanedClosedChats = orphanedClosed;
      liveAgents = mergeLiveAgents(openSessions, terminalByPane, hostAgents);
    } else {
      // 自动优雅降级：结构变化或库不可读时无缝退回公开 CLI，并在 UI 标明降级原因
      sourceHealth = {
        mode: 'degraded',
        degraded: true,
        reason: chatRes.reason || 'chat_db_unavailable',
        driver: store.driver.kind || 'unknown',
      };
      worktrees ??= await hydrateLiveRegistry('chat_db_unavailable');
      const fallback = (worktrees || []).flatMap(ws => (ws.agents || []).flatMap(ag => {
        const sid = ag?.orcaSessionId || extractStructuredSid(ag?.paneKey);
        return sid ? [{ ...ag, orcaSessionId: sid, kind: 'chat', source: 'cli_fallback',
          title: ag.conversationName || ag.displayName || ag.taskTitle, agent: ag.agentType,
          worktreeId: ws.worktreeId }] : [];
      }));
      liveAgents = mergeLiveAgents(fallback, terminalByPane, hostAgents);
      orca.log?.(`zhixu-order degraded to CLI fallback: ${sourceHealth.reason}`);
    }

    if (!activeWorktreeId && !profileRes.ok && !worktrees) worktrees = await hydrateLiveRegistry('profile_unavailable');
    if (!activeWorktreeId) activeWorktreeId = worktrees?.find(ws => ws.isActive)?.worktreeId || '';
    if (!profileRes.ok && !sourceHealth.degraded) {
      // profile-state.db 降级不影响聊天运行态，但补一次活跃工作区查询并记健康提示
      sourceHealth = {
        mode: 'partial',
        degraded: Boolean(profileRes.degraded),
        reason: profileRes.reason || '',
        driver: store.driver.kind || 'unknown',
      };
    }

    // 侦测是否有会话刚被直接关闭（live 集合缩小）
    const curLiveIds = new Set(liveAgents.map((a) => String(a?.orcaSessionId || '')).filter(Boolean));
    let liveShrunk = false;
    for (const prevId of lastLiveIds) {
      if (!curLiveIds.has(prevId)) {
        liveShrunk = true;
        break;
      }
    }

    // 双库关标签对齐微屏障：若 agent-session-domain.db 与 profile-state.db 处于半落盘撕裂期，
    // 按单标签 260ms、连按整批 520ms 上限暂不覆写基线、不推送撕裂中间帧，等另一库 WAL 到位后合并成唯一稳定快照
    const tear = !forcePost ? detectTabCloseTear({
      hasHealthyOpenBaseline,
      chatOk: chatRes.ok,
      profileRes,
      prevOpenSnapBySid,
      prevTabIdBySid,
      curLiveIds,
      orphanedClosedChats,
    }) : null;
    if (tear) {
      if (tabCloseAlign.batchStartedAt === 0) tabCloseAlign.batchStartedAt = nowMs;
      if (tabCloseAlign.sid !== tear.sid || tabCloseAlign.sidStartedAt === 0) {
        tabCloseAlign.sid = tear.sid;
        tabCloseAlign.sidStartedAt = nowMs;
      }
      const withinSidBudget = (nowMs - tabCloseAlign.sidStartedAt) < TAB_CLOSE_ALIGN_MAX_MS;
      const withinBatchBudget = (nowMs - tabCloseAlign.batchStartedAt) < TAB_CLOSE_ALIGN_BATCH_MAX_MS;
      if (withinSidBudget && withinBatchBudget) {
        const stepMs = TAB_CLOSE_ALIGN_STEP_MS;
        scheduleDebouncedRefresh('tab_close_align', stepMs, { shorten: true });
        return lastSnapshot;
      }
    }
    tabCloseAlign.sid = '';
    tabCloseAlign.sidStartedAt = 0;
    tabCloseAlign.batchStartedAt = 0;

    // 记录刚刚关闭的会话/标签 ID（2.5 秒短窗），防 profile-state.db 晚于屏障时把旧聊天 tabId 误判成非聊天页
    for (const [k, exp] of recentlyClosedTabIds.entries()) {
      if (exp <= nowMs) recentlyClosedTabIds.delete(k);
    }
    for (const [k, exp] of recentlyClosedSessionIds.entries()) {
      if (exp <= nowMs) recentlyClosedSessionIds.delete(k);
    }
    if (hasHealthyOpenBaseline && liveShrunk) {
      for (const prevSid of prevOpenSnapBySid.keys()) {
        if (!curLiveIds.has(prevSid)) {
          recentlyClosedSessionIds.set(prevSid, nowMs + RECENT_CLOSE_TTL_MS);
          const prevTid = prevTabIdBySid.get(prevSid);
          if (prevTid) recentlyClosedTabIds.set(prevTid, nowMs + RECENT_CLOSE_TTL_MS);
        }
      }
    }

    for (const sid of curLiveIds) {
      if (!lastLiveIds.has(sid) && ownClosedSids.has(sid)) {
        ownClosedSids.delete(sid);
      }
    }
    lastLiveIds = curLiveIds;

    // 清理过期的自关标签防误判标记
    for (const [k, exp] of ownClosedSids.entries()) {
      if (exp <= nowMs) ownClosedSids.delete(k);
    }

    // 顶栏直接点 × / Cmd+W 关闭普通标签页 → 自动补齐完结（2026-12-24 用户拍板）
    // 仅在前后两轮均健康读取到原生聊天库与焦点库时做差分，绝不把启动前历史已关会话误算完结
    if (postClearProtectedMe && (postClearProtectedMe.untilMs <= nowMs || ownClosedSids.has(postClearProtectedMe.sid))) {
      postClearProtectedMe = null;
    }
    if (hasHealthyOpenBaseline && chatRes.ok && profileRes.ok && liveShrunk) {
      const { candidates, protectedClose } = orchWorkersRes.ok ? manualCloseBatch({
        paths, protection: postClearProtectedMe, prevOpenSnapBySid, curLiveIds, ownClosedSids,
        user: readJson(paths.userFile, { version: 1 }), nowMs, activeWorkers: orchWorkersRes,
      }) : { candidates: [], protectedClose: null };
      if (protectedClose) {
        postClearProtectedMe = null;
        orca.panels.post('review.step', { mode: 'protected_me_closed', targetId: protectedClose.id,
          targetTitle: protectedClose.title, closedSnapshot: protectedClose });
      }
      const closedSessions = collectHtmlCloseEdges({
        hasHealthyOpenBaseline, chatOk: chatRes.ok, profileOk: profileRes.ok, liveShrunk,
        prevOpenSnapBySid: new Map([...prevOpenSnapBySid, ...prevLiveChatBySid]),
        prevTabIdBySid, curLiveIds, protectedClose,
      });
      if (closedSessions.length) {
        void closeLinkedHtmlTabs({ closedSessions, remainingOpenSessions: liveAgents, readHeadMeta: canReadHtmlHead })
          .catch(() => orca.log?.('zhixu-order html-tab-cleanup: skipped reason=lookup_failed'));
      }
      for (const item of candidates) {
        const tabState = await store.isSessionTabOpenState(item.sessionId);
        if (!integrationIsCurrent(gen)) return null;
        if (tabState === 'unknown') continue;
        const prevTid = prevTabIdBySid.get(item.sessionId) || '';
        if (tabState !== 'closed' && !isChatTabAbsentFromProfile(profileRes, item.sessionId, prevTid)) continue;
        mutateUserAction(paths, 'settle_archive', {
          ...item,
          closedTab: true,
          by: 'orca-tab-close',
        });
        stopWechatWatch(item.id, item.nativeId, 'completed', { legacyResolve: true });
        await resolveWaitsForSession(paths, item.id, item.nativeId, { excludeWechat: true, isCurrent: () => legacyIsCurrent(gen) });
        if (!integrationIsCurrent(gen)) return null;
        orca.log?.(`zhixu-order auto-settled manually closed tab: ${item.id} (${item.title})`);
      }
    }

    // 正常模式直接用 agent-session-domain.db 的 readRecentClosedChats（零子进程），并合入被 tabGroups 筛出的幽灵已关标签；
    // 仅在本地库降级不可读时回退 orca search 子进程
    const closedMap = new Map();
    for (const c of (closedRes?.ok ? closedRes.sessions : [])) {
      if (c?.sessionId) closedMap.set(String(c.sessionId), c);
    }
    for (const c of orphanedClosedChats) {
      if (c?.sessionId && !closedMap.has(String(c.sessionId))) closedMap.set(String(c.sessionId), c);
    }
    const recentClosedChats = Array.from(closedMap.values());
    if (!closedRes?.ok && (liveShrunk || reason === 'init' || reason === 'cmd.refresh' || (nowMs - cachedSearchAt) > 300_000)) {
      const hits = await readRecentClosedHits();
      if (!integrationIsCurrent(gen)) return null;
      cachedSearchHits = hits;
      cachedSearchAt = nowMs;
    }

    const missingTrackedSids = collectClosedTrackedOrcaSessionIds(paths, curLiveIds, orchWorkersRes);
    const deferredClosedRes = missingTrackedSids.length
      ? await store.readSessionsByIds(missingTrackedSids)
      : { ok: true, sessions: [] };
    if (!integrationIsCurrent(gen)) return null;
    const deferredClosedChats = deferredClosedRes?.ok ? deferredClosedRes.sessions : [];
    const backgroundChats = bgRes?.ok ? bgRes.sessions : [];

    const enrich = ag => ag.kind === 'chat' ? enrichChatWithLiveStatus(ag, liveRegistry) : ag;
    const staticAgents = liveAgents;
    liveAgents = staticAgents.map(enrich);
    liveFocusInputs = { profileFocus: profileRes, liveAgents };
    const hint = liveFocusHint;
    const profileFocus = applyLiveFocusOverride(profileRes, hint, { liveAgents, workspaceRegistry, nowMs });
    if (hint && profileFocus === profileRes && hint === liveFocusHint) liveFocusHint = null;
    if (profileFocus !== profileRes) activeWorktreeId = profileFocus.activeWorktreeId;
    const currentUser = readJson(paths.userFile, {});
    const htmlLinkedSession = await resolveHtmlLinkedSession(store, profileFocus, liveAgents, orchWorkersRes, currentUser, canReadHtmlHead);
    if (!integrationIsCurrent(gen)) return null;
    await updates.ready;
    const pluginSettings = await readWorkspaceSettings(orca, manifest, await storedSettings);
    if (!integrationIsCurrent(gen)) return null;
    profile = loadWorkspaceProfile(paths);
    const nextAgentIconPack = readAgentIcons();
    const snapInput = {
      agentDisplayNames: nextAgentIconPack.labels,
      workspaceProfile: profile,
      pluginSettings,
      liveAgents,
      liveStatusBySid: liveRegistry.getChatStatusMap(),
      htmlLinkedSession,
      workspaces,
      projects: Array.isArray(projRes?.projects) ? projRes.projects : [],
      historySessions: histRes?.sessions || [],
      recentClosedChats,
      deferredClosedChats,
      backgroundChats,
      recentSearchHits: closedRes?.ok ? [] : cachedSearchHits,
      focusedWorkspace: lastFocusedContext || {},
      profileFocus,
      activeWorkers: orchWorkersRes,
      activeWorktreeId,
      recentlyClosedTabIds: Array.from(recentlyClosedTabIds.keys()),
      recentlyClosedSessionIds: Array.from(recentlyClosedSessionIds.keys()),
      sourceHealth,
    };
    function currentSnapshot() {
      const health = hydrationFailedAt
        ? { ...sourceHealth, degraded: true, reason: sourceHealth.reason || 'worktree_ps_unavailable' }
        : sourceHealth;
      return buildSnapshot(paths, { ...snapInput, liveAgents, sourceHealth: health });
    }
    let snap = currentSnapshot();
    const mismatches = detectBidirectionalWorkspaceMismatches(workspaces, snap.tasks);
    if (mismatches.length && !hydrationFailedAt && Date.now() - lastReconcileAt >= 5000) {
      lastReconcileAt = Date.now();
      orca.log?.(`zhixu-order workspace mismatch: ${mismatches.map(m => m.direction).join(',')}`);
      await hydrateLiveRegistry('mismatch_reconcile');
      if (!integrationIsCurrent(gen)) return null;
      liveAgents = staticAgents.map(enrich);
      snap = currentSnapshot();
    }

    if (snap && snap.ok) {
      if (chatRes.ok && profileRes.ok && bgRes.ok && !sourceHealth.degraded && !hydrationFailedAt) {
        const curOpenChatSids = new Set(liveAgents.filter(ag => ag.kind === 'chat').map(ag => ag.orcaSessionId));
        const curBgChatSids = new Set(backgroundChats.map(ag => ag.sessionId));
        liveRegistry.gcClosedChats(curOpenChatSids, curBgChatSids);
      }
      if (waitBindCandidates.size) {
        const unboundTasks = new Map(snap.tasks.filter((t) => t.waitUnbound).map((t) => [t.id, t]));
        for (const [key, entry] of waitBindCandidates) {
          const task = unboundTasks.get(key);
          if (task) task.waitBindCandidates = entry.candidates;
          else waitBindCandidates.delete(key);
        }
      }
      snap.updateNotice = updates.notice;
      snap.notifyConfig = notifyConfig;
      snap.recentNotified = readyFlashSnapshot();
      agentIconPack = nextAgentIconPack;
      snap.agentIconsVersion = agentIconPack.version;
      snap.snapshotSeq = ++snapshotSeq;
      lastSnapshot = snap;
      readyTaskEdits.clear();
      let reviewPlan;
      let settlementPreview;
      if (chatRes.ok && profileRes.ok) {
        if (flowAtRead === reviewFlow && focusSeqAtRead === focusRequestSeq) {
          const settling = settlingReviewSids.get(reviewFlow.currentSid);
          if (settling?.seq === reviewFlow.switchSeq && !curLiveIds.has(reviewFlow.currentSid)) {
            // 完结请求仍负责续切。关页已生效时，面板先用同一计划显示下一条。
            settlementPreview = planReviewAdvance(reviewFlow, {
              nowMs, snap, curLiveIds, profileFocus, closedSnapshot: settling.closedSnapshot,
            });
          } else if (settling?.seq !== reviewFlow.switchSeq) {
            reviewPlan = reconcileReviewFlowOnSnapshot(reviewFlow, {
              nowMs, snap, curLiveIds, ownClosedSids, profileFocus, prevOpenSnapBySid,
            });
            reviewFlow = reviewPlan.flow;
          }
        }
        const liveBySid = new Map(liveAgents.map((agent) => [agent.orcaSessionId || agent.sessionId, agent]));
        const nextOpenMap = new Map();
        const nextTabIdMap = new Map();
        for (const t of snap.tasks || []) {
          if (!t.tabClosed && t.sessionId && !t.sessionId.startsWith('term-')) {
            const liveInfo = liveBySid.get(t.sessionId);
            nextOpenMap.set(t.sessionId, {
              paneKey: liveInfo?.paneKey,
              tabId: liveInfo?.tabId,
              lastDirectUserSubmitAtSec: liveInfo?.lastDirectUserSubmitAtSec,
              id: t.id,
              sessionId: t.sessionId,
              agent: t.agent,
              wsPath: t.wsPath,
              title: t.title,
              ws: t.ws,
              workspaceId: t.workspaceId,
              engine: t.engine,
              nativeId: t.nativeId,
              seg: t.seg,
              replyWithOpenWaits: Boolean(t.replyWithOpenWaits),
              isBlank: Boolean(t.isBlank),
              updatedAt: t.updatedAt,
              createdAtSec: t.createdAtSec || 0,
              watermark: t.watermark,
            });
            if (t.tabId) nextTabIdMap.set(t.sessionId, t.tabId);
          }
        }
        prevLiveChatBySid = new Map(liveAgents
          .filter((agent) => agent.orcaSessionId && agent.kind !== 'terminal')
          .map(({ orcaSessionId, nativeId, workspaceId, worktreeId, title, lastAssistantMessage, tabId }) => [
            orcaSessionId, { nativeId, workspaceId: workspaceId || worktreeId, title, lastAssistantMessage, tabId },
          ]));
        prevOpenSnapBySid = nextOpenMap;
        prevTabIdBySid = nextTabIdMap;
        prevProfileOpenIds = new Set([
          ...(Array.isArray(profileRes.openTabSessionIds) ? profileRes.openTabSessionIds : []),
          ...(Array.isArray(profileRes.openTabIds) ? profileRes.openTabIds : []),
        ]);
        hasHealthyOpenBaseline = true;
        // The background close may need to await a fresh snapshot of its own.
        refreshContext.exit(() => scheduleAutoCloseWaits(snap.tasks, nowMs));
      }
      recordDecisionTrail(paths.trailFile, trailFingerprints, snap.tasks, snap.generatedAt, mismatches);
      if (['cmd.refresh', 'cmd.openSchedule'].includes(reason) && snap.meetingsStale && (nowMs - lastMeetingsTriggerAt) > 120_000) {
        lastMeetingsTriggerAt = nowMs;
        maybeRefreshMeetingsAsync(paths);
      }
      const displaySnap = projectReviewAdvanceFocus(snap, reviewPlan || settlementPreview);
      lastDisplaySnapshot = displaySnap;
      const sig = snapshotSignature(displaySnap);
      if (forcePost || sig !== lastSignature) {
        lastSignature = sig;
        orca.panels.post('board.updated', displaySnap);
      }
      scheduleAlarm(snap.nextAlarmMs);
      if (['next', 'origin', 'top_me'].includes(reviewPlan?.action)) {
        // 聚焦在本轮采集退出后执行，避免占住 inFlight。
        refreshContext.exit(() => setImmediate(() => { void executeReviewAdvance(reviewPlan, focusSeqAtRead); }));
      } else if (reviewPlan?.action === 'cleared' || reviewPlan?.action === 'brake') {
        if (reviewFlow === reviewPlan.flow) {
          orca.panels.post('review.step', sanitizeJsonValue({
            mode: reviewPlan.action, remaining: 0,
            hiddenClosedCount: reviewPlan.hiddenClosedCount || 0,
            closedSnapshot: reviewPlan.closedSnapshot,
          }));
        }
      }
      await syncStatusBarAndNotify(snap, gen);
    }
    return snap;
  }

  let sbConfirmId = null;
  let sbConfirmTimer = null;
  let pendingCtxOpen = null;
  let ctxOpenSeq = 0;

  function clearSbConfirm() {
    sbConfirmId = null;
    if (sbConfirmTimer) {
      clearTimeout(sbConfirmTimer);
      sbConfirmTimer = null;
    }
  }

  function fmtMaxK(k) {
    return k >= 1000 ? `${(k / 1000).toFixed(k % 1000 === 0 ? 0 : 1)}M` : `${k}k`;
  }

  function computeSummaryUrgency(snap) {
    const tasks = snap?.tasks || [];
    const me = tasks.filter((t) => t.seg === 'me');
    const waits = tasks.filter((t) => t.seg === 'wait');
    const nowSec = Date.now() / 1000;
    const hasOverdue = me.some((t) => Number(t.dueTs) > 0 && Number(t.dueTs) <= nowSec);
    const hasHalted = me.some((t) => t.phase === 'halted');
    const hasOverLimitWait = waits.some((t) => t.waitOverLimit);
    if (hasOverdue || hasHalted || hasOverLimitWait || me.length >= 10) return 'danger';
    const hasZap = me.some((t) => t.zap);
    const hasDueSoon = me.some((t) => t.dueUrgent);
    const hasStaleUnsent = me.some((t) => t.waitUnsent && t.unsentStale24h);
    if (hasZap || hasDueSoon || hasStaleUnsent || me.length >= 6) return 'warning';
    return me.length > 0 ? 'success' : 'neutral';
  }

  async function updateStatusBarIfChanged(payload) {
    const id = String(payload?.id || '');
    if (!id) return;
    const serialized = JSON.stringify(payload);
    if (lastStatusBarPayloadById.get(id) === serialized) return;
    lastStatusBarPayloadById.set(id, serialized);
    await orca.host.call('statusBar.update', payload).catch(() => {
      if (lastStatusBarPayloadById.get(id) === serialized) lastStatusBarPayloadById.delete(id);
    });
  }

  function playStrongSound() {
    if (process.platform !== 'darwin') return;
    try {
      const child = spawn('/usr/bin/afplay', ['-v', '0.45', '/System/Library/Sounds/Glass.aiff'],
        { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    } catch {}
  }

  async function syncStatusBarAndNotify(snap, gen = integrationGen) {
    if (!integrationIsCurrent(gen)) return;
    if (notifyModeKnown && snap === lastSnapshot && !snap.sourceHealth?.degraded) {
      const notices = readyNotifyTracker.collect(snap, { mode: notifyConfig.mode });
      const deliveredNotices = new Set();
      try {
        for (const notice of notices) {
          const { taskId, level, body } = notice;
          const task = latestReadyTask(taskId);
          const effective = resolveTaskReadyNotify(task).mode;
          const strong = level !== 'normal' && effective === 'strong';
          if (!integrationIsCurrent(gen) || notifyConfig.mode === 'off' || !task || effective === 'mute'
            || (!strong && level === 'strong_followup')
            || (!strong && notifyConfig.mode === 'priority' && !isPriorityReadyTask(task))) {
            continue;
          }
          if (!strong) readyNotifyTracker.dropFollowup(notice);
          const title = level === 'strong' && !strong ? '待你处理' : notice.title;
          try {
            const result = await orca.host.call('notifications.show', { title, body });
            if (result?.delivered === false || result?.ok === false) continue;
            deliveredNotices.add(notice);
          } catch {
            continue;
          }
          if (!integrationIsCurrent(gen) || notifyConfig.mode === 'off') continue;
          if (strong && resolveTaskReadyNotify(latestReadyTask(taskId)).mode === 'strong') {
            if (level === 'strong') readyNotifyTracker.confirmDelivery(taskId);
            if (notifySoundKnown && notifyConfig.strongSound) playStrongSound();
          } else {
            readyNotifyTracker.dropFollowup(notice);
          }
          recentNotifiedByTaskId.set(taskId, Date.now());
          broadcastReadyFlash(gen);
        }
      } finally {
        for (const notice of notices) {
          if (!deliveredNotices.has(notice)) readyNotifyTracker.rollback(notice);
        }
        scheduleReadyFollowup(gen);
      }
    }
    const updateIfCurrent = payload => integrationIsCurrent(gen) && updateStatusBarIfChanged(payload);
    const tasks = snap.tasks || [];
    const me = tasks.filter((t) => t.seg === 'me');
    const zaps = me.filter((t) => t.zap).length;
    const summaryTone = computeSummaryUrgency(snap);
    await updateIfCurrent({
      id: 'zhixu-summary',
      text: `知序 · 待办 ${me.length}`,
      tone: summaryTone,
      tooltip: `知序：${me.length} 项待我处理${zaps ? `（${zaps} 项卡住等待审批或答题）` : ''}，点击打开右侧边栏`,
      visible: true,
    });

    if (zaps > 0) {
      await updateIfCurrent({
        id: 'zhixu-zap',
        text: `卡住 ${zaps}`,
        tone: 'warning',
        tooltip: `有 ${zaps} 个会话卡住等待审批或答题，点击打开侧边栏`,
        visible: true,
      });
    } else {
      await updateIfCurrent({
        id: 'zhixu-zap',
        visible: false,
      });
    }

    const urgentMeet = (snap.meetings || []).find((m) => !m.hidden && m.inMin >= 0 && m.inMin <= 5);
    if (urgentMeet) {
      await updateIfCurrent({
        id: 'zhixu-meeting',
        text: `${urgentMeet.inMin}分后 · ${urgentMeet.title}`.slice(0, 40),
        tone: 'warning',
        tooltip: `${urgentMeet.time} 即将开始，点击查看日程`,
        visible: true,
      });
      if (integrationIsCurrent(gen) && !notifiedMeetings.has(urgentMeet.id)) {
        notifiedMeetings.add(urgentMeet.id);
        await orca.host.call('notifications.show', {
          title: `${urgentMeet.inMin} 分钟后开会：${urgentMeet.title}`,
          body: `${urgentMeet.time}，可在右侧知序「日程」页一键进会。`,
        }).catch(() => {});
      }
    } else {
      await updateIfCurrent({
        id: 'zhixu-meeting',
        visible: false,
      });
    }

    if (!integrationIsCurrent(gen)) return;
    await deliverDueIdeaNotifications(snap);
    if (!integrationIsCurrent(gen)) return;

    // 右侧当前会话状态条（上下文用量与热窗 ＋ 完结当前）
    const target = resolveStatusBarTarget(snap);
    if (!target) {
      await hideCurrentStatusBar();
      return;
    }
    await updateIfCurrent(htmlSessionStatusItem(target));
    const cur = target.task;
    if (!cur) {
      clearSbConfirm();
      await updateIfCurrent({ id: 'zhixu-current-ctx', visible: false });
      await updateIfCurrent({ id: 'zhixu-current-done', visible: false });
      return;
    }
    const viaHtml = target.via === 'html';

    if (sbConfirmId && sbConfirmId !== cur.id) {
      clearSbConfirm();
    }

    const ctxK = Number(cur.ctxK) || 0;
    const ctxMax = Number(cur.ctxMax) || 1000;
    if (ctxK > 0) {
      const liveHeat = cur.cacheExpiresAt
        ? Math.max(0, Math.floor((cur.cacheExpiresAt - Date.now() / 1000) / 60))
        : (Number(cur.cacheLeftMin) || 0);
      let ctxStatus = liveHeat > 0 ? `热窗 ${liveHeat}分` : '已冷却';
      if (cur.seg === 'ai') ctxStatus = '运行中';
      else if (cur.compacted) ctxStatus = '已压缩';
      const ctxText = `上下文 ${ctxK}k/${fmtMaxK(ctxMax)} · ${ctxStatus}`.slice(0, 60);
      let ctxTone = 'neutral';
      if (cur.seg !== 'ai' && !cur.compacted && !cur.tabClosed) {
        if (ctxK >= 750) ctxTone = 'danger';
        else if ((ctxK >= 350 && liveHeat > 0) || ctxK >= 500) ctxTone = 'warning';
      }
      await updateIfCurrent({
        id: 'zhixu-current-ctx',
        text: ctxText,
        tone: ctxTone,
        tooltip: `${viaHtml ? '当前 HTML 对应会话' : '当前会话'}：${cur.title}\n上下文 ${ctxK}k / ${fmtMaxK(ctxMax)}（${ctxStatus}）· 点击打开侧栏查看详情与压缩`.slice(0, 240),
        visible: true,
      });
    } else {
      await updateIfCurrent({ id: 'zhixu-current-ctx', visible: false });
    }

    if (cur.seg === 'ai' || cur.isBlank) {
      clearSbConfirm();
      await updateIfCurrent({ id: 'zhixu-current-done', visible: false });
    } else {
      const isReview = cur.seg === 'closing';
      const isConfirm = !isReview && sbConfirmId === cur.id;
      const rawTitle = String(cur.title || '当前会话');
      const shortT = viaHtml ? Array.from(rawTitle).slice(0, 10).join('') : (rawTitle.length > 14 ? rawTitle.slice(0, 14) + '…' : rawTitle);
      const doneText = isReview
        ? '完结并关页'
        : (isConfirm ? `确认完结 · ${shortT}` : viaHtml ? '完结' : '完结 · ' + shortT).slice(0, 60);
      await updateIfCurrent({
        id: 'zhixu-current-done',
        text: doneText,
        tone: isConfirm ? 'warning' : (isReview ? 'success' : 'neutral'),
        tooltip: `${isReview ? '单点完结并关闭标签页' : (isConfirm ? '再次点击立即完结并关闭标签页' : '完结当前会话（点一次确认、再点生效）')}：${viaHtml ? shortenTitle(rawTitle, 160) + '\n不会误关当前 HTML 标签页' : rawTitle}`.slice(0, 240),
        visible: true,
      });
    }
  }

  async function deliverDueIdeaNotifications(snapshot) {
    const gen = integrationGen;
    return deliverDueIdeaNotificationsWithDeps(snapshot, {
      paths,
      showNotification: (payload) => orca.host.call('notifications.show', payload),
      memorySet: notifyingIdeaKeys,
      refreshFn: (reason, force) => {
        if (!integrationIsCurrent(gen)) return;
        if (inFlight) {
          queueRefreshAfterFlight(force);
          return;
        }
        scheduleDebouncedRefresh(reason, 0, { forcePost: Boolean(force), priority: true });
      },
    });
  }

  function setupFileWatchers() {
    const gen = integrationGen;
    if (!paths.legacyIntegrationEnabled) {
      try { fs.mkdirSync(paths.attDir, { recursive: true }); } catch {}
    }
    // 目录级监听（不直接盯 -wal 单文件，避免 SQLite checkpoint 删建 -wal 后监听失灵）
    const watchSpecs = [
      // 平面 1：Orca 原生结构化聊天与编排工作者 WAL 门铃
      {
        dir: dbPaths.supportDir,
        files: new Set(['agent-session-domain.db', 'agent-session-domain.db-wal', 'orchestration.db', 'orchestration.db-wal']),
        delayMs: 120,
      },
      // 平面 2：Orca 界面焦点与已读确认 WAL 门铃
      {
        dir: dbPaths.profileDir,
        files: new Set(['profile-state.db', 'profile-state.db-wal']),
        delayMs: 90,
      },
      // 平面 3：Orca 终端 Agent 钩子落库 WAL 门铃
      {
        dir: dbPaths.hooksDir,
        files: new Set(['last-status.db', 'last-status.db-wal']),
        delayMs: 120,
      },
      // 平面 4：个人意图、客户端生命周期信号、外部等待账、持久投递回执与待确认会议
      {
        dir: paths.attDir,
        files: new Set(['user.json', 'meetings.json', 'judgement.json', 'orca_seen.json', 'orca_compact.json', 'orca_orphans.json', 'orca_woken.json', 'workspace_profile.json', 'workspace-profile.json']),
        delayMs: 160,
      },
      {
        dir: paths.orcaDeliveryDir,
        matchAllJson: true,
        delayMs: 140,
      },
      {
        dir: paths.signalsDir,
        matchAllJson: true,
        delayMs: 140,
      },
      ...(paths.waitingLedgerPath ? [{
        dir: path.dirname(paths.waitingLedgerPath),
        files: new Set([path.basename(paths.waitingLedgerPath)]),
        delayMs: 180,
      }] : []),
      ...(paths.replyWatchStatePath ? [{
        dir: path.dirname(paths.replyWatchStatePath),
        files: new Set([path.basename(paths.replyWatchStatePath), path.basename(paths.replyWatchHealthPath), path.basename(paths.replyWatchStopPath)]),
        delayMs: 180,
      }] : []),
      ...(paths.candidateFile ? [{
        dir: path.dirname(paths.candidateFile),
        files: new Set([path.basename(paths.candidateFile)]),
        delayMs: 220,
      }] : []),
    ];
    for (const spec of watchSpecs) {
      try {
        if (!spec.dir || !fs.statSync(spec.dir).isDirectory()) continue;
        const watcher = fs.watch(spec.dir, { persistent: false }, (_evt, filename) => {
          if (!integrationIsCurrent(gen)) return;
          const name = String(filename || '');
          const isUiHot = spec.dir === dbPaths.profileDir;
          const reviewWatch = reviewFlow.state === 'ACTIVE' && (isUiHot || spec.dir === dbPaths.supportDir);
          if (!name) {
            // macOS FSEvents 合并事件时偶尔不带 filename，直接防抖刷新一次避免漏信号
            scheduleDebouncedRefresh(`fs:${path.basename(spec.dir)}`, reviewWatch ? 25 : (spec.delayMs || 150), { priority: reviewWatch });
            return;
          }
          if (name.startsWith('.tmp-') || name.endsWith('.lock')) return;
          if (spec.matchAllJson ? name.endsWith('.json') : spec.files?.has(name)) {
            if (spec.dir === paths.attDir && SELF_WRITTEN_ATT_FILES.has(name) && isSelfWriteEcho(path.join(spec.dir, name))) {
              return;
            }
            scheduleDebouncedRefresh(`fs:${name}`, reviewWatch ? 25 : (spec.delayMs || 150), { priority: isUiHot || reviewWatch });
          }
        });
        watcher.on('error', () => {});
        fsWatchers.push(watcher);
      } catch {}
    }
  }

  function findTaskWatermark(id) {
    const t = (lastSnapshot?.tasks || []).find((x) => x.id === id);
    return t?.watermark || null;
  }

  // 注册面板请求处理器
  handlePanel('zhixu.agent_icons', async () => agentIconPack);
  handlePanel('board.get', async ({ reason } = {}) => {
    // 同一轮采集也可能有面板主动拉取，避免用原始相邻页覆盖刚推送的首帧。
    const raw = (await requestRefresh('panel.get', reason !== 'visible')) || lastSnapshot;
    const snap = (raw === lastSnapshot && lastDisplaySnapshot) || raw
      || { ok: false, tasks: [], archivedSessions: [], meetings: [], candidates: [], notes: [], doneNotes: [],
        hasDueIdeas: false, dueIdeaCount: 0, deadlineSoonIdeaCount: 0, deadlineOverdueIdeaCount: 0,
        ideaLampState: '', ideaWorkspaces: [], orphanClosings: [] };
    if (pendingCtxOpen && (Date.now() - pendingCtxOpen.at) <= 15_000) {
      const pending = pendingCtxOpen;
      pendingCtxOpen = null;
      return { ...snap, pendingCtxOpen: { id: pending.id, nonce: pending.nonce } };
    }
    return snap;
  });

  async function readFreshProfileFocus() {
    if (store?.profileCache) store.profileCache.wsRev = -1;
    return store.readProfileFocus().catch(() => null);
  }

  async function isOrcaFrontmost() {
    const fm = await runTabAx('is-frontmost', '', [], { timeout: 1500 });
    return fm?.ok === true && fm.frontmost === true;
  }

  function confirmReviewFocus(sid, focusConfirmed) {
    ownClosedSids.delete(sid);
    if (!tabAx.child && !tabAx.closed) {
      try { tabAx.start(); } catch { /* 首次请求仍可走单次调用 */ }
    }
    reviewFlow = {
      ...reviewFlow, state: 'ACTIVE', currentSid: sid,
      focusedAtMs: Date.now(), focusConfirmed,
    };
  }

  const advanceReview = createReviewAdvanceExecutor({
    orca, store, runTabAx, readFreshProfileFocus, readLiveTab, syncAxWorkspace: alignLiveAxWorkspace,
    readContext: () => readWorkspaceContext(orca),
    publishFocus: (target, wsId, profile) => setLiveFocusHint(target, wsId, profile, 'focus_cmd'),
    getRegistry: () => workspaceRegistry,
    getFlow: () => reviewFlow, setFlow: flow => { reviewFlow = flow; },
    confirm: confirmReviewFocus, protect: landing => { postClearProtectedMe = landing; },
    refresh: () => scheduleDebouncedRefresh('review_advance', 25, { forcePost: true, priority: true }),
  });

  async function executeReviewAdvance(plan, reqSeq) {
    const endFocus = beginFocus();
    try {
      return await withWorkspaceSwitch(switchState => advanceReview(plan, {
        switchState, isRequestCurrent: () => reqSeq === focusRequestSeq,
        observe: fn => {
          workspaceFocusObservers.add(fn);
          return () => workspaceFocusObservers.delete(fn);
        },
      }));
    } catch (err) {
      if (err?.message !== 'workspace_changed') throw err;
      return { verified: false, reason: 'user_takeover' };
    } finally {
      endFocus();
    }
  }

  handlePanel('review.fold_state', async ({ open } = {}) => {
    reviewFoldOpen = Boolean(open);
    if (reviewFoldOpen && reviewFlow.state === 'IDLE') {
      const task = lastSnapshot?.tasks?.find(t => isOpenClosingTask(t) && !t.isBlank && t.isExactTab);
      if (task) {
        reviewFlow = beginReviewSwitch(reviewFlow, task.sessionId, Date.now());
        confirmReviewFocus(task.sessionId, true);
      }
    }
    return { ok: true };
  });

  async function focusChatTab({ workspaceId, id, title, sid, tabId = '', engine, allowIndexShortcut = true,
    allowWorkspaceSwitch = true, reviewGuard = null }, seq) {
    const task = lastSnapshot?.tasks?.find(t => (id && t.id === id) || (sid && t.sessionId === sid));
    const resolvedTabId = tabId || task?.tabId || '';
    const hostId = toHostWorkspaceId(workspaceId, task?.wsPath, workspaceRegistry);
    let origin;
    let switchedWs = false;
    let workspaceTakenOver = false;
    let targetConfirmed = false;
    let pendingPreviousTarget = null;
    let observedPreviousTarget = false;
    const trace = {};
    const same = (ws, wsPath) => !hostId || sameWorkspace(ws, hostId, workspaceRegistry, wsPath, task?.wsPath);
    const contextInTarget = ctx => same(ctx.workspaceId, ctx.path);
    const inTarget = p => p?.ok && same(p.activeWorktreeId);
    const isUnexpectedWorkspace = ctx => ctx?.workspaceId && !contextInTarget(ctx)
      && (targetConfirmed || !origin || !sameWorkspace(ctx.workspaceId, origin.workspaceId, workspaceRegistry, ctx.path, origin.path));
    const observeWorkspace = ctx => {
      // An event may expose a manual switch before it reaches persisted context.
      if (!ctx?.workspaceId) return;
      if (contextInTarget(ctx)) targetConfirmed = true;
      else if (!targetConfirmed && pendingPreviousTarget && sameWorkspace(ctx.workspaceId, pendingPreviousTarget, workspaceRegistry, ctx.path)) {
        observedPreviousTarget = true;
      } else if (isUnexpectedWorkspace(ctx)) workspaceTakenOver = true;
    };
    const check = async () => {
      if ((reviewGuard && !await reviewGuard()) || seq !== focusRequestSeq) throw new Error('superseded');
      if (workspaceTakenOver) throw new Error('workspace_changed');
    };
    const read = async () => {
      const profile = await readFreshProfileFocus();
      await check();
      if (!profile?.ok) throw new Error('profile_unavailable');
      return profile;
    };
    const readContext = () => readWorkspaceContext(orca);
    const guardedLiveTab = async (refresh = false) => {
      const cachedOnly = !refresh && (switchedWs || trace.method?.startsWith('ctrl_'));
      const ax = await readLiveTab(refresh, Boolean(cachedOnly));
      const ctx = await readContext();
      await check();
      if (ctx?.workspaceId && !contextInTarget(ctx)) throw new Error('workspace_changed');
      return ax;
    };
    const guardedAx = async (action, target, flags) => {
      const ctx = await readContext();
      await check();
      if (!(ctx?.workspaceId ? contextInTarget(ctx) : inTarget(await read()))) throw new Error('workspace_changed');
      await check();
      return runTabAx(action, target, flags, { beforeRetry: async () => {
        const latest = await readContext();
        await check();
        return latest?.workspaceId ? contextInTarget(latest) : inTarget(await read());
      } });
    };
    const endFocus = beginFocus();
    try {
      const { profile, context } = await withWorkspaceSwitch(async switchState => {
        await check();
        let [profile, context] = await Promise.all([read(), readContext()]);
        await check();
        const alreadyInTarget = context?.workspaceId ? contextInTarget(context) : inTarget(profile);
        pendingPreviousTarget = switchState.pendingTarget
          && !same(switchState.pendingTarget) ? switchState.pendingTarget : null;
        const needsCorrection = Boolean(pendingPreviousTarget && alreadyInTarget);
        if (!alreadyInTarget || needsCorrection) {
          if (!allowWorkspaceSwitch || reviewGuard || !orca.host.has('workspace.open')) throw new Error('workspace_changed');
          origin = context?.workspaceId ? context : { workspaceId: profile.activeWorktreeId };
          workspaceFocusObservers.add(observeWorkspace);
          let previousTargetPersisted = false;
          const isPrevious = ctx => pendingPreviousTarget && sameWorkspace(ctx?.workspaceId,
            pendingPreviousTarget, workspaceRegistry, ctx?.path);
          const openAndConfirm = async () => {
            const opened = await issueWorkspaceOpen(orca, switchState, hostId);
            if (opened?.ok === false || opened?.opened === false) throw new Error('workspace_open_failed');
            switchedWs = true;
            // Settle the issued open even if its click has since been superseded.
            return waitForWorkspace({
              read: readFreshProfileFocus, readContext, inTarget, contextInTarget, delay: sleep,
              targetReady: () => !needsCorrection || targetConfirmed || previousTargetPersisted
                || (!observedPreviousTarget && opened?.opened === true && (!opened.workspaceId || contextInTarget(opened))),
              onTarget: () => { targetConfirmed = true; },
              onOther: (current, ctx) => {
                const observed = ctx?.workspaceId ? ctx : { workspaceId: current?.activeWorktreeId };
                if (isPrevious(observed)) previousTargetPersisted = true;
                // Disk may still show the origin after the target event. A new
                // origin event, in contrast, is evidence of manual takeover.
                if (!contextInTarget(observed) && !sameWorkspace(observed.workspaceId,
                  origin.workspaceId, workspaceRegistry, observed.path, origin.path)) observeWorkspace(observed);
                if (workspaceTakenOver) throw new Error('workspace_changed');
              },
            });
          };
          try {
            ({ profile, context } = await openAndConfirm());
          } catch (err) {
            if (!needsCorrection || !previousTargetPersisted || err?.message !== 'workspace_switch_unconfirmed') throw err;
            await check();
            // The earlier open completed after the corrective open. Reissue
            // the current intent once, now that the old destination is known.
            ({ profile, context } = await openAndConfirm());
          }
        } else {
          workspaceFocusObservers.add(observeWorkspace);
        }
        targetConfirmed = true;
        if (workspaceTakenOver) throw new Error('workspace_changed');
        switchState.pendingTarget = null;
        alignLiveAxWorkspace(context?.workspaceId ? context : { workspaceId: profile?.activeWorktreeId });
        return { profile, context };
      });
      await check();
      await focusVerified({ sid, tabId: resolvedTabId, title, engine, read, runTabAx: guardedAx, trace,
        readLiveTab: guardedLiveTab, readLiveTabFresh: () => guardedLiveTab(true),
        targetWorkspace: hostId, delay: sleep, registry: workspaceRegistry,
        allowIndex: allowIndexShortcut, matches: p => inTarget(p) && focusedOn(p, sid, resolvedTabId) });
      await check();
      if (context?.workspaceId) lastFocusedContext = context;
      setLiveFocusHint({ sid, tabId: resolvedTabId }, hostId || context?.workspaceId || profile.activeWorktreeId,
        profile, 'focus_cmd');
      scheduleDebouncedRefresh('focus_cmd', 15, { priority: true });
      return sanitizeJsonValue({ switchedWs, focusedTab: true, method: String(trace.method || ''), reason: '' });
    } catch (err) {
      if (switchedWs && !workspaceTakenOver && seq === focusRequestSeq && err?.message === 'tab_not_found'
        && sid && await store.isSessionTabOpenState(sid) === 'closed' && seq === focusRequestSeq && !workspaceTakenOver) {
        await restoreWorkspace(origin, hostId, task?.wsPath, seq);
        switchedWs = false;
      }
      return sanitizeJsonValue({ switchedWs, focusedTab: false, method: String(trace.method || ''), reason: String(err?.message || '') });
    } finally {
      workspaceFocusObservers.delete(observeWorkspace);
      endFocus();
    }
  }

  async function openWorkspaceIfNeeded(workspaceId, wsPath, options) {
    try {
      return await withWorkspaceSwitch(state => openWorkspace(state, workspaceId, wsPath, options));
    } catch (err) {
      return { ok: false, reason: err?.message || 'workspace_open_failed' };
    }
  }

  async function openWorkspace(switchState, workspaceId, wsPath, { onlyFrom, reqSeq } = {}) {
    let hasHostContext = false;
    const readCurrent = async () => {
      let ctx = await readWorkspaceContext(orca);
      hasHostContext = Boolean(ctx?.workspaceId);
      if (!ctx?.workspaceId) {
        const profile = await readFreshProfileFocus().catch(() => null);
        if (!profile?.ok || !profile.activeWorktreeId) return null;
        ctx = { workspaceId: profile.activeWorktreeId };
      }
      lastFocusedContext = ctx;
      return ctx;
    };
    const origin = await readCurrent();
    const hostId = toHostWorkspaceId(workspaceId, wsPath, workspaceRegistry);
    const at = (ctx, id, path) => ctx && sameWorkspace(ctx.workspaceId, id, workspaceRegistry, ctx.path, path);
    if (reqSeq !== undefined && reqSeq !== focusRequestSeq) return { ok: false, reason: 'superseded' };
    if (!hostId) return { ok: false, reason: 'workspace_unknown' };
    if (at(origin, hostId, wsPath)) {
      if (!switchState.pendingTarget || at({ workspaceId: switchState.pendingTarget }, hostId, wsPath)) {
        switchState.pendingTarget = null;
        return { ok: true, switchedWs: false };
      }
      return { ok: false, reason: 'workspace_switch_unconfirmed' };
    }
    // 失败回退时若本人已切到第三处，保留本人选择。
    if (onlyFrom && !at(origin, onlyFrom.workspaceId, onlyFrom.path)) return { ok: false, reason: 'workspace_changed' };
    if (!orca.host.has('workspace.open')) return { ok: false, reason: 'workspace_open_unsupported' };
    try {
      const result = await issueWorkspaceOpen(orca, switchState, hostId);
      if (result?.ok === false || result?.opened === false) return { ok: false, reason: 'workspace_open_failed' };
      for (const ms of WS_DELAYS) {
        await sleep(ms);
        const current = await readCurrent();
        if (at(current, hostId, wsPath)) {
          switchState.pendingTarget = null;
          return { ok: true, switchedWs: true, origin };
        }
        if (current && (!origin || !at(current, origin.workspaceId, origin.path))) {
          return { ok: false, reason: 'workspace_changed' };
        }
        // 空视图也可能暂时沿用原标签的上下文，另核工作区记录。任何第三区证据都优先停手。
        if (hasHostContext) {
          const profile = await readFreshProfileFocus();
          const active = profile?.ok && profile.activeWorktreeId;
          if (active && sameWorkspace(active, hostId, workspaceRegistry, '', wsPath)) {
            switchState.pendingTarget = null;
            lastFocusedContext = { workspaceId: hostId, path: wsPath };
            return { ok: true, switchedWs: true, origin };
          }
          if (active && origin && !sameWorkspace(active, origin.workspaceId, workspaceRegistry, '', origin.path)) {
            return { ok: false, reason: 'workspace_changed' };
          }
        }
        // 普通 ok 不足以放行。宿主明确打开且没有新标签上下文，才可用回执代替。
        if (result?.opened === true && (!result.workspaceId || at(result, hostId, wsPath))
            && (!hasHostContext || ms === WS_DELAYS.at(-1))) {
          switchState.pendingTarget = null;
          lastFocusedContext = { workspaceId: hostId, path: wsPath };
          return { ok: true, switchedWs: true, origin };
        }
      }
    } catch {
      // 宿主可能已经切换但回执丢失，交给带现场保护的回退处理。
    }
    return { ok: false, origin, reason: 'workspace_switch_unconfirmed' };
  }

  async function restoreWorkspace(origin, workspaceId, path, reqSeq) {
    if (!origin?.workspaceId) return;
    const result = await openWorkspaceIfNeeded(origin.workspaceId, origin.path, { onlyFrom: { workspaceId, path }, reqSeq });
    if (!result.ok) orca.log?.(`zhixu-order restore workspace: ${result.reason}`);
  }

  handlePanel('session.focus', async (input = {}) => {
    const started = Date.now();
    const result = await focusSession(input);
    const sid = input.sessionId || input.id || '-';
    orca.log?.(`zhixu-order focus: sid=${sid} switchedWs=${Boolean(result.switchedWs)} focusedTab=${Boolean(result.focusedTab)} method=${result.method || ''} reason=${result.reason || ''} elapsedMs=${Date.now() - started}`);
    return result;
  });

  let focusInFlight = null;

  function focusSession(input) {
    const { workspaceId, id, title, sessionId, tabId, engine, agent, tabClosed } = input;
    const task = id ? (lastSnapshot?.tasks || []).find((x) => x.id === id) : null;
    const resolvedTitle = String(title || task?.title || '');
    const resolvedWsId = String(workspaceId || task?.workspaceId || '');
    const resolvedTabId = String(tabId || task?.tabId || '');
    const resolvedAgent = String(agent || task?.agent || engine || task?.engine || '');
    const sid = String(sessionId || task?.sessionId || (String(id || '').startsWith('orca_') ? String(id).slice(5) : ''))
      .trim().replace(/^orca_session_id:/i, '').replace(/^orca_/i, '');
    const wasClosed = tabClosed || task?.tabClosed;
    const key = sid ? 'sid:' + sid.toLowerCase() : id ? 'id:' + id : '';
    if (!wasClosed && key && focusInFlight?.key === key && focusInFlight.seq === focusRequestSeq
      && Date.now() - focusInFlight.at < 3500) {
      return focusInFlight.promise;
    }
    const seq = ++focusRequestSeq;
    const promise = performSessionFocus(input, { task, sid, resolvedTitle, resolvedWsId, resolvedTabId, resolvedAgent, wasClosed }, seq);
    if (!wasClosed && key) {
      const flight = { key, seq, at: Date.now(), promise: promise.finally(() => {
        if (focusInFlight === flight) focusInFlight = null;
      }) };
      focusInFlight = flight;
      return flight.promise;
    }
    return promise;
  }

  async function performSessionFocus(input, target, request) {
    const { id, tabClosed } = input;
    const { task, sid, resolvedTitle, resolvedWsId, resolvedTabId, resolvedAgent, wasClosed } = target;
    const returnClosedHint = async () => {
      if (!tabClosed && !task?.tabClosed) await requestRefresh('focus_closed', true);
      if (request !== focusRequestSeq) return { ok: false, reason: 'superseded' };
      return {
        ok: true,
        switchedWs: false,
        focusedTab: false,
        tabClosed: true,
        mode: 'closed_hint',
        title: resolvedTitle,
        ws: task?.ws || '',
      };
    };

    // 列表可能还没收到关页事件。跨区聚焦之前核实挂载，不为已收标签打开空工作区。
    if (sid && !sid.startsWith('term-')) {
      const state = await store.isSessionTabOpenState(sid);
      if (request !== focusRequestSeq) return { ok: false, reason: 'superseded' };
      const mounted = state === 'open' && wasClosed ? await profileHasChat(sid, resolvedTabId) : null;
      if (request !== focusRequestSeq) return { ok: false, reason: 'superseded' };
      if (state === 'closed' || (wasClosed && !mounted)) return returnClosedHint();
    } else if (wasClosed) return returnClosedHint();

    if (id && !task?.isBlank) {
      mutateUserAction(paths, 'mark_seen', { id, watermark: input.watermark || findTaskWatermark(id) });
    }

    const enteringReview = task?.seg === 'closing' && sid && !sid.startsWith('term-');
    const wasAlreadyExact = Boolean(task?.isExactTab && !task.tabClosed);
    const previousFlow = reviewFlow;
    if (enteringReview) {
      reviewFlow = beginReviewSwitch(reviewFlow, sid, Date.now());
    } else {
      reviewFlow = resetReviewFlow(reviewFlow);
    }
    const seq = reviewFlow.switchSeq;
    if (enteringReview && previousFlow.state === 'IDLE') {
      const snap = lastSnapshot;
      const rawProfile = await readFreshProfileFocus();
      const profile = applyLiveFocusOverride(rawProfile, liveFocusHint, { workspaceRegistry });
      if (request !== focusRequestSeq || seq !== reviewFlow.switchSeq) return { ok: false, reason: 'superseded' };
      reviewFlow = { ...reviewFlow, originAnchor: captureOriginAnchor(snap, profile, sid, workspaceRegistry) };
    }
    const finishReviewFocus = (success, alreadyExact = false) => {
      if (!enteringReview || seq !== reviewFlow.switchSeq) return;
      if (success) confirmReviewFocus(sid, alreadyExact);
      else reviewFlow = resetReviewFlow(reviewFlow);
    };

    if (request !== focusRequestSeq) return { ok: false, reason: 'superseded' };
    const r = await focusChatTab({ workspaceId: resolvedWsId, id, title: resolvedTitle, sid, tabId: resolvedTabId, engine: resolvedAgent }, request);
    if (request !== focusRequestSeq) return { ok: false, reason: 'superseded' };
    if (!r.focusedTab && r.reason === 'tab_not_found' && sid && !sid.startsWith('term-')) {
      const tabState = await store.isSessionTabOpenState(sid);
      if (request !== focusRequestSeq) return { ok: false, reason: 'superseded' };
      if (tabState === 'closed') {
        finishReviewFocus(false);
        return returnClosedHint();
      }
    }
    if (r.focusedTab || wasAlreadyExact) cancelReadyFollowup(id || task?.id || `orca_${sid}`);
    finishReviewFocus(r.focusedTab || wasAlreadyExact, wasAlreadyExact);
    scheduleDebouncedRefresh('focus', 0, { forcePost: true, priority: true });
    return { ok: true, switchedWs: r.switchedWs, focusedTab: r.focusedTab, method: String(r.method || ''), reason: String(r.reason || '') };
  }

  handlePanel('zhixu.compact', async (input = {}) => {
    const sid = String(input.sessionId || (String(input.id || '').startsWith('orca_') ? String(input.id).slice(5) : ''));
    if (!sid) return { ok: false, error: 'missing sessionId' };
    const key = `orca_${sid}`;
    const res = await execFileAsync(ORCA_BIN, ['agent', 'send', `orca_session_id:${sid}`, '/compact', '--json'], { timeout: 25000 });
    if (res.ok) {
      mutateUserAction(paths, 'mark_compacted', { id: key, engine: input.engine, watermark: input.watermark || findTaskWatermark(key) });
      await requestRefresh('compact', true);
    }
    return { ok: res.ok };
  });

  function extractSendRequestId(stdoutText) {
    try {
      const parsed = JSON.parse(String(stdoutText || '{}'));
      const res = parsed?.result || parsed;
      return String(res?.orchestrationRequestId || res?.requestId || res?.receipt?.requestId || '').trim();
    } catch {
      return '';
    }
  }

  function canAutoCloseWatchedWait(task) {
    return Boolean(task?.sessionId && !task.sessionId.startsWith('term-')
      && !task.unverifiedWait && (Array.isArray(profile.autoWaitChannels) ? profile.autoWaitChannels : ['协作消息', '飞书']).includes(task.waitChannel)
      && isAutoCloseWaitCandidate(task));
  }

  function scheduleAutoCloseWaits(tasks, nowMs) {
    const cooldownMs = 150_000;
    for (const [key, at] of autoCloseWaitAttempts) {
      if (nowMs - at >= cooldownMs) autoCloseWaitAttempts.delete(key);
    }
    for (const task of selectAutoCloseWaitCandidates(tasks, autoCloseWaitAttempts, nowMs, cooldownMs)) {
      if (!canAutoCloseWatchedWait(task)) continue;
      const { id: key, sessionId: sid, title, workspaceId, tabId, engine } = task;
      autoCloseWaitAttempts.set(key, nowMs);
      const expectedSeq = closeCancelSeqByKey.get(key) || 0;
      const stillEligible = () => hasHealthyOpenBaseline
        && (closeCancelSeqByKey.get(key) || 0) === expectedSeq
        && canAutoCloseWatchedWait(lastSnapshot?.tasks.find((item) => item.id === key));
      const close = () => enqueueTabClose(key, (isCancelled) => {
        if (!stillEligible()) return false;
        return closeTabForSession(title, workspaceId, {
          sid, tabId, engine, onlyIfUnfocused: true, isCancelled,
        });
      });

      void (async () => {
        if (task.ctxK >= 300 && !task.compacted && task.cacheLeftMin > 0) {
          if (!stillEligible()) return;
          const cmd = await execFileAsync(ORCA_BIN, ['agent', 'send', `orca_session_id:${sid}`, '/compact', '--json'], { timeout: 25000 });
          if (cmd.ok) {
            const requestId = extractSendRequestId(cmd.stdout);
            if (requestId) scheduleCloseAfterCompact({
              sid, title, requestId,
              autoClose: () => {
                const fresh = lastSnapshot?.tasks.find((item) => item.id === key);
                if (fresh && !fresh.compacted) {
                  mutateUserAction(paths, 'mark_compacted', { id: key, engine, watermark: fresh.watermark });
                }
                return close();
              },
            });
            return;
          }
        }
        if (await close()) await requestRefresh('auto_wait_close', true);
      })().catch(() => {});
    }
  }

  /**
   * 趁热压缩后后台等压缩完成再自动收起标签页（不阻塞界面点击、不提前打断 /compact）。
   * 压缩会产生一次新的系统提交；关标签前必须确认原意图未被改写且无额外用户发言，
   * 再用本次压缩后的最新水位刷新意图记录，避免已收页列表把该会话误判失效而丢弃。
   */
  function scheduleCloseAfterCompact({ key, sid, title, workspaceId, requestId, fieldName, markedAt = 0, autoClose, reqSeq }) {
    if (!sid || !title || !requestId) return;
    const expectedSeq = closeCancelSeqByKey.get(key) || 0;
    void (async () => {
      try {
        const w = await execFileAsync(ORCA_BIN, ['agent', 'wait', requestId, '--timeout', '95', '--json'], { timeout: 100_000 });
        if (!w.ok) return;
        if (autoClose) {
          await refreshFreshSnapshot('auto_wait_compacted');
          if (await autoClose()) await requestRefresh('auto_wait_close', true);
          return;
        }
        const compactDoneSec = Date.now() / 1000;
        const curUser = readJson(paths.userFile, {});
        const curRec = curUser?.[fieldName]?.[key];
        if (!curRec || typeof curRec !== 'object') return;
        if (markedAt > 0 && Number(curRec.at) !== markedAt) return;
        if ((await store.isSessionTabOpenState(sid)) !== 'open') return;
        const freshRes = await store.readSessionsByIds([sid]).catch(() => null);
        const fresh = freshRes?.ok && Array.isArray(freshRes.sessions) ? freshRes.sessions[0] : null;
        if (fresh && Number(fresh.lastSubmitAtSec) > compactDoneSec + 5) return;

        if ((closeCancelSeqByKey.get(key) || 0) !== expectedSeq) return;
        let kept = false;
        withUserLock(paths, (u) => {
          const rec = u?.[fieldName]?.[key];
          if (!rec || typeof rec !== 'object') return;
          if (markedAt > 0 && Number(rec.at) !== markedAt) return;
          if (fresh) {
            rec.seq = Math.max(Number(rec.seq) || 0, Number(fresh.effectiveSequence ?? fresh.lastSequence) || 0);
            rec.submitAt = Math.max(Number(rec.submitAt) || 0, Number(fresh.lastSubmitAtSec) || 0);
            rec.turnAt = Math.max(Number(rec.turnAt) || 0, Number(fresh.lastTurnAtSec) || Number(fresh.lastActivityAtSec) || 0);
          }
          kept = true;
        });
        if (!kept) return;

        const closed = await enqueueTabClose(key, (isCancelled) => closeTabForSession(title, workspaceId, { sid, isCancelled, reqSeq }));
        if (closed) {
          mutateUserAction(paths, 'mark_closed_tab', { id: key, field: fieldName, at: markedAt });
          await sleep(90);
          cachedSearchAt = 0;
          await requestRefresh('compact_auto_close', true);
        }
      } catch {}
    })();
  }

  /**
   * 「推迟 / 有空再说」与「移入等别人回」共用的单一管道（底座加固 12-24）：
   * 1. 先拒：正在执行的前台或后台任务、真实待答卡片各按实际原因提示。未来的定时唤醒不拦移动；
   * 2. 先记账：互斥写入个人意图（同把跨语言锁），再安全关标签，关标签窗口期不丢态；
   * 3. 关成后补记 closedTab（按本次写入时间戳核对，不覆盖更新的操作）；
   * 4. 读回本轮快照核对真落进目标分组才报成功，没落进就如实返回失败。
   */
  async function moveIntentAndClose(input, { action, field, target, refreshReason, reqSeq }) {
    const gen = integrationGen;
    const key = String(input.id || '');
    if (!key) return { ok: false, reason: 'missing_id', message: '缺少会话编号' };
    const task = (lastSnapshot?.tasks || []).find((x) => x.id === key);
    if (task?.phase === LIVE_PHASE.ASK || task?.pendingCardCount > 0) {
      return { ok: false, reason: 'blocked_card', message: '有待答的卡片，先处理卡片再挪' };
    }
    if (task?.phase === LIVE_PHASE.RUNNING
        || (task?.phase === LIVE_PHASE.HELD && task.hasWorkingBackground !== false)) {
      return { ok: false, reason: 'blocked_running', message: 'AI 正在跑，跑完再挪' };
    }
    const sid = String(input.sessionId || task?.sessionId || (key.startsWith('orca_') ? key.slice(5) : ''));
    const title = String(input.title || task?.title || '');
    const ws = String(input.ws || task?.ws || '');
    const workspaceId = String(input.workspaceId || task?.workspaceId || '');
    const engine = String(input.engine || task?.engine || '');
    const nativeId = String(input.nativeId || task?.nativeId || '');
    const wm = input.watermark || findTaskWatermark(key);
    const alreadyClosed = Boolean(input.tabClosed || task?.tabClosed);

    let compacted = false;
    let compactReqId = '';
    if (input.autoCompact && sid && !sid.startsWith('term-') && !alreadyClosed) {
      const expectedSeq = closeCancelSeqByKey.get(key) || 0;
      const c = await execFileAsync(ORCA_BIN, ['agent', 'send', `orca_session_id:${sid}`, '/compact', '--json'], { timeout: 25000 });
      if ((closeCancelSeqByKey.get(key) || 0) !== expectedSeq) {
        return { ok: false, reason: 'cancelled', message: '已撤销移动' };
      }
      if (!integrationIsCurrent(gen)) return integrationChanged();
      if (c.ok) {
        compacted = true;
        compactReqId = extractSendRequestId(c.stdout);
        mutateUserAction(paths, 'mark_compacted', { id: `orca_${sid}`, engine, watermark: wm });
      }
    }

    // 先记账（closedTab 只写已知事实），再关标签
    const markedAt = Date.now() / 1000;
    if (!integrationIsCurrent(gen)) return integrationChanged();
    const r = mutateUserAction(paths, action, {
      ...input,
      title,
      ws,
      workspaceId,
      engine,
      nativeId,
      closedTab: alreadyClosed,
      watermark: wm,
    }, markedAt);

    if (r.ok) cancelReadyFollowup(key);
    if (action === 'defer' && r.ok) stopWechatWatch(key, nativeId, 'removed_from_wait');

    const canAutoClose = Boolean(title && !compacted && !alreadyClosed && sid && !sid.startsWith('term-'));
    let closedTab = alreadyClosed;
    if (canAutoClose) {
      closedTab = await enqueueTabClose(key, (isCancelled) => closeTabForSession(title, workspaceId, { sid, tabId: task?.tabId || '', engine, isCancelled, reqSeq }));
      if (!integrationIsCurrent(gen)) return integrationChanged();
      if (closedTab) {
        mutateUserAction(paths, 'mark_closed_tab', { id: key, field, at: markedAt });
        await sleep(90);
        cachedSearchAt = 0;
      }
    }
    if (compacted && compactReqId && !alreadyClosed) {
      scheduleCloseAfterCompact({ key, sid, title, workspaceId, requestId: compactReqId, fieldName: field, markedAt, reqSeq });
    }

    let landedTask;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // 进行中的刷新可能返回写入意图前的旧快照。
      if (attempt > 0) await sleep(120);
      const snap = (await requestRefresh(refreshReason, true)) || lastSnapshot;
      landedTask = (snap?.tasks || []).find((x) => x.id === key);
      if (landedTask?.seg === target) break;
    }
    const landed = Boolean(landedTask && landedTask.seg === target);
    if (!landed) {
      orca.log?.(`zhixu-order ${action} not landed: id=${key} seg=${landedTask?.seg || '-'} phase=${landedTask?.phase || '-'}`);
      return {
        ...r,
        ok: false,
        landed: false,
        reason: 'not_landed',
        message: landedTask ? `已记下但仍停在「${landedTask.seg}」` : '已记下但侧栏暂未找到该会话',
        compacted,
        closedTab,
        closeAttempted: canAutoClose,
      };
    }
    let waitBind;
    if (action === 'move_wait' && legacyIsCurrent(gen) && paths.replyWatchTool) {
      waitBind = await queueWechatOperation(key, () => {
        if (!legacyIsCurrent(gen)) return null;
        const current = readJson(paths.userFile, null)?.['转等别人回']?.[key];
        if (current?.at !== markedAt) return null;
        return startWatchingMovedWait(paths, key, nativeId, { title, ws });
      });
      if (!legacyIsCurrent(gen)) return integrationChanged();
      if (waitBind?.ok) waitBindCandidates.delete(key);
      if (waitBind?.action === 'pick_required' && waitBind.candidates.length && findUnboundWait(key)) {
        waitBindCandidates.set(key, {
          at: Date.now(), reason: waitBind.reason, candidates: waitBind.candidates,
        });
      }
      await requestRefresh('move_wait_watch', true);
    }
    return { ...r, landed: true, compacted, closedTab, closeAttempted: canAutoClose, ...(waitBind ? { waitBind } : {}) };
  }

  async function safeMoveIntent(input, opts) {
    try {
      return await moveIntentAndClose(input, opts);
    } catch (err) {
      if (err?.code === 'user_lock_busy') return userLockBusyResponse();
      return { ok: false, reason: `error:${err?.message || err}`, message: '操作失败' };
    }
  }

  handlePanel('zhixu.defer', (input = {}) => safeMoveIntent(input, {
    action: 'defer', field: '放一放', target: 'defer', refreshReason: 'defer', reqSeq: ++focusRequestSeq,
  }));

  handlePanel('zhixu.move_wait', (input = {}) => safeMoveIntent(input, {
    action: 'move_wait', field: '转等别人回', target: 'wait', refreshReason: 'move_wait', reqSeq: ++focusRequestSeq,
  }));

  function findUnboundWait(key) {
    return lastSnapshot?.tasks?.find((task) => task.id === key && task.waitUnbound);
  }

  handlePanel('zhixu.bind_wait_chat', async (input = {}) => {
    const gen = integrationGen;
    if (!legacyIsCurrent(gen)) return integrationChanged();
    const id = String(input.id || '');
    const chatId = String(input.chatId || '').trim();
    const task = findUnboundWait(id);
    if (!task || !chatId) return { ok: false, message: '该会话当前没有可补绑的等待' };
    const result = await queueWechatOperation(id, () => legacyIsCurrent(gen) && startWatchingMovedWait(paths, id, task.nativeId || input.nativeId, {
      title: task.title || input.title, ws: task.ws || input.ws, chatId,
    }));
    if (!legacyIsCurrent(gen)) return integrationChanged();
    if (!result?.ok) return { ...result, ok: false, message: '未能绑定监听，请重试' };
    waitBindCandidates.delete(id);
    await requestRefresh('bind_wait_chat', true);
    const { action, chat, delivered, repliedCount } = result;
    const message = action === 'already_replied'
      ? `对方已回复（${chat}），${delivered ? '已交回会话处理' : '已入队交回会话处理'}`
      : (chat ? `正在盯 ${chat}` : '已绑定监听');
    return { ok: true, action, chat, delivered, repliedCount, message };
  });

  handlePanel('zhixu.load_wait_candidates', async (input = {}) => {
    const gen = integrationGen;
    if (!legacyIsCurrent(gen)) return integrationChanged();
    const id = String(input.id || '');
    const task = findUnboundWait(id);
    if (!task) return { ok: false, message: '该会话当前没有可补绑的等待' };
    const result = await readReplyWatchResult(paths, ['recent-chats', '--limit', '3', '--hours', '6']);
    if (!legacyIsCurrent(gen)) return integrationChanged();
    if (result?.ok !== true) return { ok: false, message: '最近聊天暂不可读，请重试' };
    if (!findUnboundWait(id)) return { ok: false, message: '该会话当前没有可补绑的等待' };
    const candidates = normalizeWaitCandidates(result.chats);
    waitBindCandidates.set(id, { at: Date.now(), reason: '', candidates });
    await requestRefresh('load_wait_candidates', true);
    return { ok: true, accessible: result.accessible === true, candidates };
  });

  handlePanel('zhixu.mark_wait_sent', async (input = {}) => {
    const gen = integrationGen;
    if (!legacyIsCurrent(gen)) return integrationChanged();
    const key = String(input.id || '');
    if (!key) return { ok: false, marked: false, landed: false, seg: '', reason: '', message: '缺少会话编号' };
    const task = lastSnapshot?.tasks?.find((item) => item.id === key);
    const nativeId = task?.nativeId || input.nativeId;
    const aliases = new Set([...waitSessionAliases(key), ...waitSessionAliases(nativeId)]);
    const matchingWaits = () => loadOpenWaits(paths.waitingLedgerPath).filter((row) =>
      waitSessionAliases(row.session_id || row.session_key).some((alias) => aliases.has(alias)));
    const waits = matchingWaits();
    const sessions = new Set(waits.filter(isUnsentWait).map((row) => row.session_id || row.session_key));
    const tool = paths.replyWatchTool;
    if (sessions.size && tool && fs.existsSync(tool)) {
      for (const session of sessions) {
        const args = ['-B', tool, 'sent', '--session', String(session)];
        const res = await execFileAsync(PYTHON_BIN, args);
        if (!legacyIsCurrent(gen)) return integrationChanged();
        if (!res.ok && PYTHON_BIN !== '/usr/bin/python3') await execFileAsync('/usr/bin/python3', args);
      }
    }
    // 以账本读回为准。命令成功返回也可能没有写入任何一笔。
    if (!legacyIsCurrent(gen)) return integrationChanged();
    const recorded = sessions.size ? matchingWaits() : waits;
    const marked = recorded.length > 0 && !recorded.some(isUnsentWait);

    let landedTask;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await sleep(120);
      const snap = (await requestRefresh('mark_wait_sent', true)) || lastSnapshot;
      landedTask = snap?.tasks?.find((item) => item.id === key);
      if (landedTask && (landedTask.seg === 'wait' || !landedTask.waitUnsent)) break;
    }
    const seg = landedTask?.seg || '';
    const reason = landedTask?.phaseReason || '';
    const landed = marked && seg === 'wait';
    const group = { me: '等我', ai: 'AI 处理中', defer: '放一放', closing: '看后可关' }[seg];
    const position = group ? `当前在「${group}」` : '侧栏暂未确认归组';
    const message = marked
      ? (landed ? '已记为发出，移入「等别人」继续盯回复' : `已记为发出，${position}${reason ? `（${reason}）` : ''}`)
      : '未确认全部话术已记为发出，请重试';
    return { ok: marked, marked, landed, seg, reason, message };
  });

  async function closeTabForSession(title, targetWorkspaceId, {
    sid = '', tabId = '', engine = '', reqSeq, isCancelled = () => false, onlyIfUnfocused = false, allowCloseFocused = true, onExactClose = null, reviewClose = false,
  } = {}) {
    const shouldStop = () => isCancelled() || (reqSeq !== undefined && reqSeq !== focusRequestSeq);
    if (!sid || sid.startsWith('term-') || shouldStop()) return false;
    const readState = () => store.isSessionTabOpenState(sid);
    const state = await readState();
    if (state === 'closed') return true;
    if (state !== 'open' || shouldStop()) return false;

    const readFocus = async () => applyLiveFocusOverride(
      await readFreshProfileFocus(), liveFocusHint, { workspaceRegistry });
    const matchesFocus = (pf) => Boolean(
      pf?.ok && pf.activeTabType === 'agent-session'
      && (pf.focusedSessionId ? pf.focusedSessionId === sid : tabId && pf.activeTabId === tabId),
    );
    const closeAndVerify = async (action, axTitle) => {
      if ((reviewClose && !await isOrcaFrontmost()) || shouldStop()) return 'unknown';
      let flags = [];
      if (action === 'close-focused') {
        const live = await readExactActiveTab({ sid, tabId, workspaceId: targetWorkspaceId });
        if (!live || shouldStop()) return 'unknown';
        axTitle = JSON.stringify([live.activeIndex, live.count, live.activeTitle]);
        flags = ['--require-frontmost'];
        if (Number.isInteger(live.epoch)) {
          if (live.epoch !== liveAxEpoch) return 'unknown';
          flags.push('--epoch', String(live.epoch));
        }
        onExactClose?.();
      }
      const ownUntil = Date.now() + 30_000;
      ownClosedSids.set(sid, ownUntil);
      const axResult = await runTabAx(action, axTitle, flags);
      let result = 'unknown';
      for (const delay of [60, 100, 140, 220]) {
        if (shouldStop()) return 'unknown';
        await sleep(delay);
        result = await readState();
        if (result === 'closed') break;
      }
      if ((result === 'open' || !axResult?.ok) && ownClosedSids.get(sid) === ownUntil) {
        ownClosedSids.delete(sid);
      }
      return result;
    };

    const initialFocus = await readFocus();
    const ctx = (typeof orca !== 'undefined' && orca?.host?.has?.('workspace.readContext'))
      ? await orca.host.call('workspace.readContext').catch(() => null)
      : null;
    const prevWsId = String(
      ctx?.workspaceId
      || initialFocus?.activeWorktreeId
      || (typeof lastFocusedContext !== 'undefined' ? lastFocusedContext?.workspaceId : '')
      || '',
    );
    const needSwitch = Boolean(targetWorkspaceId && !sameWorkspace(targetWorkspaceId, prevWsId, workspaceRegistry));
    if (needSwitch || shouldStop()) return false;
    if (targetWorkspaceId && initialFocus?.activeWorktreeId
      && !sameWorkspace(initialFocus.activeWorktreeId, targetWorkspaceId, workspaceRegistry)) return false;

    if (matchesFocus(initialFocus)) {
      if (onlyIfUnfocused) return false;
      if (allowCloseFocused) {
        return (await closeAndVerify('close-focused')) === 'closed';
      }
    }

    try {
      const currentFocus = await readFocus();
      if (shouldStop()) return false;
      const currentState = await readState();
      if (currentState !== 'open') return currentState === 'closed';
      if (onlyIfUnfocused && matchesFocus(currentFocus)) return false;
      const currentWs = String(currentFocus?.activeWorktreeId || '');
      if (targetWorkspaceId && currentWs && !sameWorkspace(currentWs, targetWorkspaceId, workspaceRegistry)) return false;
      if (title && (!targetWorkspaceId || sameWorkspace(currentWs, targetWorkspaceId, workspaceRegistry))) {
        // 原地按标题关页时，避开同名或显示成相同前缀的浏览器标签。
        const browserTitle = currentFocus?.activeBrowserTab?.title?.trim();
        const browserPrefix = browserTitle?.replace(/(?:…|\.\.\.)$/, '').trimEnd();
        if (browserTitle && (browserTitle === title
          || (browserTitle !== browserPrefix && browserPrefix.length >= 4 && title.startsWith(browserPrefix)))) return false;
        const visibleState = await closeAndVerify('close-visible', title);
        if (visibleState === 'closed') return true;
        if (visibleState === 'unknown' || shouldStop()) return false;
      }

      // 从 HTML 完结只按标题关闭。远程完结待过目也不能为了关页改变焦点。
      if (!allowCloseFocused || reviewClose || reqSeq === undefined || shouldStop()) return false;
      const focus = await focusChatTab({
        workspaceId: targetWorkspaceId, id: `orca_${sid}`, title, sid, tabId, engine, allowWorkspaceSwitch: false,
      }, reqSeq);
      if (focus.reason === 'superseded') return false;
      for (const delay of [0, 75, 125]) {
        if (delay) await sleep(delay);
        if (shouldStop()) return false;
        if (matchesFocus(await readFocus())) {
          return (await closeAndVerify('close-focused')) === 'closed';
        }
      }
      return (await readState()) === 'closed';
    } catch {
      return false;
    }
  }

  handlePanel('zhixu.pull_back', async (input = {}) => {
    const gen = integrationGen;
    const key = String(input.id || '');
    bumpCloseCancel(key);
    try {
      if (activeClose?.key === key) await activeClose.result.catch(() => {});
      const wm = input.watermark || findTaskWatermark(key);
      const task = (lastSnapshot?.tasks || []).find((x) => x.id === key);
      const sid = String(input.sessionId || task?.sessionId || (key.startsWith('orca_') ? key.slice(5) : ''));
      let tabStillClosed = Boolean(input.tabClosed || task?.tabClosed);
      if (sid && !sid.startsWith('term-')) {
        const tabState = await store.isSessionTabOpenState(sid);
        if (tabState === 'closed') tabStillClosed = true;
        else if (tabState === 'open') tabStillClosed = false;
      }

      if (!integrationIsCurrent(gen)) return integrationChanged();
      const r = mutateUserAction(paths, 'pull_back', wm ? { ...input, watermark: wm } : input);
      if (r?.ok && sid) ownClosedSids.delete(sid);
      const nativeId = String(input.nativeId || task?.nativeId || '');
      const waitStopRequested = r.ok && stopWechatWatch(key, nativeId, 'removed_from_wait', { legacyResolve: input.clearWait });
      const clearedWaits = input.clearWait && key
        ? await resolveWaitsForSession(paths, key, nativeId, { excludeWechat: true, isCurrent: () => legacyIsCurrent(gen) })
        : 0;
      if (!integrationIsCurrent(gen)) return integrationChanged();
      await requestRefresh('pull_back', true);
      return { ...r, reopened: false, tabStillClosed, clearedWaits, ...(waitStopRequested ? { waitStopRequested } : {}) };
    } catch (err) {
      if (err?.code === 'user_lock_busy') return userLockBusyResponse();
      throw err;
    }
  });

  async function performSettleArchive(input = {}, { allowCloseFocused = true, reqSeq = ++focusRequestSeq } = {}) {
    const gen = integrationGen;
    const key = String(input.id || '');
    if (!key) return { ok: false, reason: 'missing_id', message: '缺少会话编号' };
    const task = (lastSnapshot?.tasks || []).find((x) => x.id === key);
    if (task?.isBlank) {
      return { ok: false, closedTab: false, reason: 'blank_session', message: '空白未发言标签可直接关闭' };
    }
    const title = String(input.title || task?.title || '');
    const workspaceId = String(input.workspaceId || task?.workspaceId || '');
    const sid = String(input.sessionId || task?.sessionId || (key.startsWith('orca_') ? key.slice(5) : ''));
    const nativeId = String(input.nativeId || task?.nativeId || '');
    const wm = input.watermark || findTaskWatermark(key);
    const isTerminal = sid.startsWith('term-');
    const alreadyClosed = Boolean(input.tabClosed || task?.tabClosed);
    const wasClosing = task?.seg === 'closing';
    const wasExactFocused = Boolean(task?.isExactTab);
    const wasInReviewFlow = reviewFlow.state === 'ACTIVE' && reviewFlow.currentSid === sid;
    const shouldAdvance = !isTerminal && wasClosing && wasExactFocused && allowCloseFocused && wasInReviewFlow;
    if (wasClosing && reviewFlow.currentSid === sid && !shouldAdvance) {
      reviewFlow = resetReviewFlow(reviewFlow);
    }
    const { switchSeq: seq, originAnchor: savedOrigin } = reviewFlow;
    const prevQueueSids = [...reviewFlow.queueSids];
    const closedSnapshot = task ? { ...task } : null;
    let verifiedExactClose = false;
    if (shouldAdvance) settlingReviewSids.set(sid, { seq, closedSnapshot });
    try {
      const expectedSeq = closeCancelSeqByKey.get(key) || 0;
      let activeWs = '';
      if (!isTerminal && !alreadyClosed && allowCloseFocused && !wasClosing && workspaceId) {
        const activeCtx = (typeof orca !== 'undefined' && orca?.host?.has?.('workspace.readContext'))
          ? await orca.host.call('workspace.readContext').catch(() => null)
          : null;
        const fallbackProfile = (!activeCtx?.workspaceId && typeof readFreshProfileFocus === 'function')
          ? await readFreshProfileFocus()
          : null;
        activeWs = String(
          activeCtx?.workspaceId
          || fallbackProfile?.activeWorktreeId
          || (typeof lastFocusedContext !== 'undefined' ? lastFocusedContext?.workspaceId : '')
          || '',
        );
      }
      const crossWorkspaceSkipped = Boolean(
        !isTerminal && !alreadyClosed && allowCloseFocused && !wasClosing
        && workspaceId && activeWs && !sameWorkspace(workspaceId, activeWs, workspaceRegistry),
      );
      const closedTab = (isTerminal || crossWorkspaceSkipped)
        ? alreadyClosed
        : (alreadyClosed || await enqueueTabClose(key, (isCancelled) => closeTabForSession(title, workspaceId, {
          sid, tabId: task?.tabId || '', engine: input.engine || task?.engine || '', isCancelled, allowCloseFocused, reqSeq,
          onExactClose: () => { verifiedExactClose = true; },
          reviewClose: wasClosing && allowCloseFocused,
        })));
      if ((closeCancelSeqByKey.get(key) || 0) !== expectedSeq) {
        return { ok: false, reason: 'cancelled', message: '关页已取消，请刷新确认会话状态' };
      }
      if (!isTerminal && !crossWorkspaceSkipped && closedTab !== true) {
        return {
          ok: false, closedTab: false, reason: 'close_tab_failed',
          message: allowCloseFocused
            ? '标签页没关掉，会话已保留，请重试或手动关闭'
            : '会话标签页没关掉，会话已保留，请切回会话后重试',
        };
      }
      if (!integrationIsCurrent(gen)) return integrationChanged();
      try {
        mutateUserAction(paths, 'settle_archive', {
          ...input, title, workspaceId, nativeId, closedTab: Boolean(closedTab), watermark: wm,
        });
      } catch (err) {
        if (err?.code === 'user_lock_busy') return userLockBusyResponse();
        throw err;
      }
      cancelReadyFollowup(key);
      stopWechatWatch(key, nativeId, 'completed', { legacyResolve: true });
      const clearedWaits = await resolveWaitsForSession(paths, key, nativeId, { excludeWechat: true, isCurrent: () => legacyIsCurrent(gen) });
      if (!integrationIsCurrent(gen)) return integrationChanged();
      cachedSearchAt = 0;
      if (shouldAdvance && verifiedExactClose && !alreadyClosed && closedTab) {
        await refreshFreshSnapshot('settle_archive');
        const profileFocus = await readFreshProfileFocus();
        if (reqSeq === focusRequestSeq && seq === reviewFlow.switchSeq && lastSnapshot) {
          const curLiveIds = new Set(lastLiveIds);
          curLiveIds.delete(sid);
          const plan = planReviewAdvance({ ...reviewFlow, queueSids: prevQueueSids, originAnchor: savedOrigin }, {
            nowMs: Date.now(), snap: lastSnapshot, curLiveIds, profileFocus, closedSnapshot,
          });
          reviewFlow = plan.flow;
          const reviewAdvance = plan.action === 'cleared'
            ? { mode: 'cleared', remaining: 0, hiddenClosedCount: plan.hiddenClosedCount }
            : await executeReviewAdvance({ ...plan, emitStep: false }, reqSeq);
          return { ok: true, closedTab, alreadyClosed, clearedWaits, ...(reviewAdvance ? { reviewAdvance } : {}) };
        }
      } else {
        if (shouldAdvance && seq === reviewFlow.switchSeq) reviewFlow = resetReviewFlow(reviewFlow);
        await requestRefresh('settle_archive', true);
      }
      return {
        ok: true,
        closedTab: Boolean(closedTab),
        alreadyClosed,
        ...(crossWorkspaceSkipped ? { crossWorkspaceSkipped: true } : {}),
        clearedWaits,
      };
    } finally {
      if (shouldAdvance && settlingReviewSids.get(sid)?.seq === seq) {
        settlingReviewSids.delete(sid);
        scheduleDebouncedRefresh('review_settle', 60, { priority: true });
      }
    }
  }

  handlePanel('zhixu.settle_archive', async (input = {}) => performSettleArchive(input));

  handlePanel('zhixu.batch_settle', async (input = {}) => {
    const reqSeq = ++focusRequestSeq;
    const items = Array.isArray(input.items) ? input.items : [];
    let closedCount = 0;
    let message = '';
    for (const item of items) {
      if (reqSeq !== focusRequestSeq) break;
      const result = await performSettleArchive(item, { reqSeq });
      if (result.ok) closedCount += 1;
      else message ||= result.message;
    }
    return { ok: closedCount === items.length, total: items.length, closedCount, message };
  });

  let reopenInFlight = false;

  /**
   * 借 Orca 原生「智能体会话历史」面板触发原生 agentSession.reveal 重开已关闭的聊天标签页，
   * 并轮询只读 agent_session_tabs 闭环核实目标 structuredSessionId 确实已重新打开。
   */
  async function reopenClosedChatSession(input, reqSeq = ++focusRequestSeq) {
    const trace = { switchedWs: false, btn: '', scope: '', stage: 'lookup' };
    let result;
    try {
      result = await performReopen(input, trace, reqSeq);
    } catch (err) {
      const reason = ['superseded', 'workspace_changed'].includes(err?.message) ? err.message : trace.stage + '_failed';
      result = { ok: false, verified: false, mode: 'closed_unresumable', reason };
    }
    const output = { ...result, switchedWs: trace.switchedWs, btn: trace.btn, scope: trace.scope };
    logReopen('reopen-closed', input?.structuredSessionId, output);
    return output;
  }

  function logReopen(action, sid, result) {
    orca.log?.(`zhixu-order ${action}: sid=${sid || '-'} ok=${Boolean(result.ok)} mode=${result.mode || '-'} reason=${result.reason || '-'} switchedWs=${Boolean(result.switchedWs)} btn=${result.btn || '-'} scope=${result.scope || '-'}`);
  }

  // 标签表在关掉最后一页时可能晚于工作区。只有完整的界面清单能证明标签已不在。
  async function profileHasChat(sid, tabId = '') {
    const profile = await readFreshProfileFocus();
    if (!profile?.ok) return null;
    if (profile.focusedSessionId === sid || profile.openTabSessionIds?.includes(sid)
        || (tabId && profile.openTabIds?.includes(tabId))) return true;
    if (Array.isArray(profile.openTabSessionIds) && (profile.hasTabGroupsData
        || (!profile.activeTabId && !profile.openTabIds?.length))) return false;
    return null;
  }

  async function reopenContext() {
    const current = await readWorkspaceContext(orca);
    if (current?.workspaceId) return current;
    const profile = await readFreshProfileFocus();
    return profile?.ok && profile.activeWorktreeId ? { workspaceId: profile.activeWorktreeId } : null;
  }

  // 只读完整清单。禁用、权限不足或截断一律视为不可核对，不能当作「原来没有终端」。
  async function performReopen({ id, workspaceId, wsPath = '', structuredSessionId = '', agent = '', title = '', providerTitle = '' }, trace, reqSeq) {
    const check = () => { if (reqSeq !== focusRequestSeq) throw new Error('superseded'); };
    check();
    if (reopenInFlight) return { ok: false, verified: false, mode: 'reopen_busy', reason: 'reopen_in_flight' };
    const structSid = String(structuredSessionId || '').trim();
    if (!structSid || structSid.startsWith('term-') || (id && id !== 'orca_' + structSid)) {
      return { ok: false, verified: false, mode: 'closed_unresumable', reason: 'invalid_chat_session' };
    }
    reopenInFlight = true;
    let origin;
    let verified = false;
    try {
      // 旧抽屉、撤销快照和 HTML 返回入口也按原编号刷新两个标题，不能拿原生编号当结构化编号。
      const record = await store.findSessionByAnyId(structSid);
      check();
      if (record?.sessionId !== structSid) {
        return { ok: false, verified: false, mode: 'closed_unresumable', reason: 'session_unconfirmed' };
      }
      const cleanTitle = String(record.title || title).trim();
      const alternate = String(record.providerTitle || providerTitle).trim();
      agent = record.agent || agent;
      workspaceId = record.workspaceId || workspaceId;
      const mappedId = toHostWorkspaceId(workspaceId, record.wsPath || wsPath, workspaceRegistry);
      wsPath = normalizeWorkspacePath(workspaceId, record.wsPath || wsPath || workspaceRegistry.byId.get(mappedId)?.path);
      if (!mappedId) return { ok: false, verified, mode: 'closed_unresumable', reason: 'workspace_unknown' };
      const inTarget = ctx => sameWorkspace(ctx?.workspaceId, mappedId, workspaceRegistry, ctx?.path, wsPath);
      let current = await reopenContext();
      check();
      trace.stage = 'tab_check';
      const state = await store.isSessionTabOpenState(structSid);
      check();
      const listed = state === 'open' ? await profileHasChat(structSid) : null;
      check();
      if (state === 'open' && listed !== false) {
        trace.stage = 'focus';
        const f = await focusChatTab({ workspaceId: mappedId, id, title: cleanTitle, sid: structSid, engine: agent }, reqSeq);
        check();
        trace.switchedWs = Boolean(f.switchedWs);
        if (f.switchedWs) origin = current;
        if (f.focusedTab) {
          verified = true;
          ownClosedSids.delete(structSid);
          return { ok: true, verified, method: f.method || 'already_open_focus', mode: 'focused' };
        }
        if (f.reason !== 'tab_not_found') return { ok: false, verified, mode: 'reopen_unconfirmed',
          reason: f.reason || 'focus_unverified' };
        current = await reopenContext();
        check();
      }
      if (!['closed', 'open'].includes(state) || !cleanTitle) {
        return { ok: false, verified: false, mode: 'closed_unresumable', reason: cleanTitle ? 'tab_check_failed' : 'empty_title' };
      }
      trace.stage = 'vault';
      const axArgs = ['--restore-sidebar'];
      if (agent) axArgs.push('--agent', String(agent));
      if (wsPath) axArgs.push('--ws-path', wsPath);
      if (alternate && alternate !== cleanTitle) axArgs.push('--fallback-title', alternate);
      const cross = !inTarget(current);
      const direct = cross && Boolean(wsPath);
      const reveal = args => withWorkspaceSwitch(() => {
        check();
        return runTabAx('reopen-closed', cleanTitle, args, { timeout: 12500, beforeRetry: () => reqSeq === focusRequestSeq });
      });
      // 先在原区查找，原生工作树恢复会同时挂载聊天。提前打开空工作区会生成默认终端。
      let axRes;
      if (direct) {
        axRes = await reveal([...axArgs, '--all-first', '--worktree-only']);
        check();
        if (axRes?.ok) {
          origin = current;
          const landed = await reopenContext();
          check();
          trace.switchedWs = inTarget(landed);
          if (trace.switchedWs) lastFocusedContext = landed;
        }
      }
      if (!direct || axRes?.reason === 'worktree_btn_unavailable') {
        trace.stage = 'workspace_open';
        const move = await openWorkspaceIfNeeded(workspaceId, wsPath, { onlyFrom: current, reqSeq });
        check();
        trace.switchedWs ||= Boolean(move.switchedWs);
        origin ||= move.origin;
        if (!move.ok) return { ok: false, verified, mode: 'closed_unresumable', reason: move.reason };
        trace.stage = 'vault';
        axRes = await reveal(axArgs);
        check();
      }
      trace.btn = axRes?.button || '';
      trace.scope = axRes?.scope || '';
      if (!axRes?.ok) {
        const reason = String(axRes?.reason || 'ax_unavailable').split(':')[0];
        if (reason === 'ambiguous_match') return { ok: false, verified: false, mode: 'vault_ambiguous',
          reason, matchCount: Number(axRes.matchCount) || 2 };
        return { ok: false, verified: false, reason,
          mode: reason === 'session_not_found' ? 'vault_not_found' : 'closed_unresumable' };
      }
      trace.stage = 'tab_check';
      for (let i = 0; i < 24; i += 1) {
        // 旧挂载行不能拿来给本次恢复验真，必须看到界面重新列出原编号。
        const mounted = await store.isSessionTabOpen(structSid);
        check();
        if (mounted) {
          if (state === 'open') {
            const profile = await readFreshProfileFocus();
            check();
            const restored = profile?.ok && (profile.focusedSessionId === structSid
              || (!listed && profile.openTabSessionIds?.includes(structSid)));
            if (!restored) {
              await sleep(100);
            check();
              continue;
            }
          }
          verified = true;
          ownClosedSids.delete(structSid);
          break;
        }
        await sleep(100);
        check();
      }
      if (verified && cross) {
        if (!trace.switchedWs) {
          const landed = await reopenContext();
          check();
          trace.switchedWs = inTarget(landed);
          if (trace.switchedWs) lastFocusedContext = landed;
        }
      }
      return { ok: verified, verified, method: 'vault_native_reopen',
        mode: verified ? 'reopened' : 'reopen_unconfirmed', reason: verified ? '' : 'tab_not_confirmed' };
    } finally {
      try {
        if (!verified && origin && reqSeq === focusRequestSeq) await restoreWorkspace(origin, workspaceId, wsPath, reqSeq);
      } finally {
        reopenInFlight = false;
      }
    }
  }

  handlePanel('zhixu.reopen_tab', async (input = {}) => {
    const reqSeq = ++focusRequestSeq;
    const rawId = String(input?.id || '');
    const idSid = rawId.startsWith('orca_') ? rawId.slice(5) : '';
    const sid = String(idSid || input?.structuredSessionId || input?.sessionId || '');
    let result;
    try {
      result = await reopenClosedChatSession({ ...input, structuredSessionId: sid }, reqSeq);
      if (result.ok) cachedSearchAt = 0;
      await requestRefresh('reopen_tab', true);
      if (reqSeq !== focusRequestSeq) return { ok: false, reason: 'superseded' };
    } catch {
      // 刷新失败不能推翻已经核实的打开结果。
      result = { ...result, ok: Boolean(result?.ok), mode: result?.mode || 'closed_unresumable',
        reason: result?.reason || 'refresh_failed' };
    }
    logReopen('zhixu.reopen_tab', sid, result);
    return result;
  });

  const historySearchPages = new Map();
  async function historySearchOptions() {
    const workers = await store.readActiveOrchestrationWorkers();
    const excluded = orchestrationWorkerFilter(workers, readJson(paths.userFile, {}));
    const profile = loadWorkspaceProfile(paths);
    const activeTaskKeys = new Set();
    const activeNativeIds = new Map();
    for (const task of lastSnapshot?.tasks || []) {
      activeTaskKeys.add(task.id);
      for (const native of [task.sessionId, task.nativeId, ...(task.nativeIds || [])]) {
        if (native) activeNativeIds.set(native, task.id);
      }
    }
    return {
      store, activeTaskKeys, activeNativeIds, agentDisplayNames: agentIconPack.labels, workspaces: [...workspaceRegistry.byId.values()], registry: workspaceRegistry,
      extraIgnorePatterns: searchIgnorePatterns(profile),
      excludeWorkerBySid: (sid, item) => !activeTaskKeys.has('orca_' + sid) &&
        excluded({ ...item, sessionId: sid, nativeId: item.nativeId || item.sessionId }),
    };
  }

  handlePanel('zhixu.search_history', async (input = {}) => {
    const query = String(input.query || '').trim();
    if (!query) return { ok: true, items: [], activeSnippets: {}, hasMore: false, nextCursor: '', cliDegraded: false, durationMs: 0 };
    const wsFilter = String(input.wsFilter || '__all__');
    const wsPath = String(input.wsPath || '');
    const key = JSON.stringify([query, input.sort || 'relevance', wsFilter, wsPath]);
    const prior = historySearchPages.get(input.cursor);
    if (input.cursor && prior?.key !== key) {
      return { ok: false, message: '搜索已过期，请重新搜索。' };
    }
    const options = await historySearchOptions();
    const { next, ...result } = await searchHistoryPage(input, { ...options, wsFilter, wsPath }, prior?.page);
    const nextCursor = result.hasMore ? randomUUID() : '';
    if (nextCursor) {
      if (historySearchPages.size >= 24) historySearchPages.delete(historySearchPages.keys().next().value);
      historySearchPages.set(nextCursor, { key, page: next });
    }
    return { ...result, nextCursor };
  });

  handlePanel('zhixu.load_more_history', async (input = {}) => {
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(input.limit) || 50)));
    const offset = Math.max(0, Math.trunc(Number(input.offset) || 0));
    const beforeMs = Number(input.beforeMs) > 0 ? Number(input.beforeMs) : Infinity;
    const options = await historySearchOptions();
    const firstPage = new Set((lastSnapshot?.archivedSessions || []).map(item => item.id));
    const read = await store.readRecentClosedChats(0, HISTORY_BROWSE_LIMIT + limit + 1, offset, beforeMs);
    if (!read.ok) return { ok: false, message: '暂时无法加载已关会话。' };
    const records = read.sessions.filter(record => !isBlankUntitledSession({
      ...record, lastSubmitAtSec: record.lastDirectUserSubmitAtSec || record.lastTurnAtSec,
    }));
    const { items } = mergeAndRankSearchResults({ ...options, records, sort: 'newest' });
    const visible = new Map(items.filter(item => !firstPage.has(item.id)).map(item => [item.id, item]));
    const page = [];
    let consumed = 0;
    for (const record of read.sessions) {
      const item = visible.get('orca_' + record.sessionId);
      if (item && page.length >= limit) break;
      consumed++;
      if (item) page.push(item);
    }
    return { ok: true, items: page, nextOffset: offset + consumed,
      hasMore: consumed < read.sessions.length || read.sessions.length === HISTORY_BROWSE_LIMIT + limit + 1 };
  });

  handlePanel('zhixu.resume_archived', async (input = {}) => {
    const reqSeq = ++focusRequestSeq;
    const {
      id, sessionId, structuredSessionId, workspaceId, wsPath, agent, stillOpen, title,
      canPullBack, pullBack, keepClosing, allowAutoReopen = false,
    } = input;
    // 方案 B：仅显式点击「重新打开」（allowAutoReopen === true）才切右侧栏历史自动重开；
    // 历史行单击查看与完结「撤销」（allowAutoReopen !== true）绝不调用 reopenClosedChatSession。
    const wantRestore = pullBack !== false;
    const structSid = String(structuredSessionId ?? (String(id || '').startsWith('orca_') ? String(id).slice(5) : ''));

    const restore = { id, keepClosing: Boolean(keepClosing) };
    const reenterReview = wantRestore && restore.keepClosing && structSid && !structSid.startsWith('term-');
    const seq = reviewFlow.switchSeq;
    function resumeReviewFlow() {
      if (!reenterReview || seq !== reviewFlow.switchSeq) return;
      reviewFlow = beginReviewSwitch(reviewFlow, structSid, Date.now());
      confirmReviewFocus(structSid, false);
    }

    const chat = structSid && !structSid.startsWith('term-');
    // 显式重开统一走带回退和日志的路径。仅查看与撤销要先核实，不主动打开历史。
    let canFocus = allowAutoReopen !== true && !chat && stillOpen && !input.tabClosed;
    if (allowAutoReopen !== true && chat && (stillOpen || !wantRestore)) {
      const state = await store.isSessionTabOpenState(structSid);
      if (reqSeq !== focusRequestSeq) return { ok: false, reason: 'superseded' };
      canFocus = state === 'open' && await profileHasChat(structSid) === true;
      if (reqSeq !== focusRequestSeq) return { ok: false, reason: 'superseded' };
    }
    if (canFocus) {
      const r = await focusChatTab({ workspaceId, id, title, sid: structSid || sessionId, engine: agent }, reqSeq);
      if (reqSeq !== focusRequestSeq) return { ok: false, reason: 'superseded' };
      if (r.focusedTab) {
        if (structSid || sessionId) ownClosedSids.delete(structSid || sessionId);
        if (wantRestore && canPullBack && id) {
          mutateUserAction(paths, 'pull_back', restore);
        }
        resumeReviewFlow();
        await requestRefresh(wantRestore ? 'resume_open' : 'view_archived', true);
        if (reqSeq !== focusRequestSeq) return { ok: false, reason: 'superseded' };
        return { ok: true, mode: wantRestore ? 'focused' : 'viewed' };
      }
      if (r.reason !== 'tab_not_found') {
        if (wantRestore && canPullBack && id) {
          mutateUserAction(paths, 'pull_back', restore);
        }
        if (structSid || sessionId) ownClosedSids.delete(structSid || sessionId);
        await requestRefresh(wantRestore ? 'resume_open' : 'view_archived', true);
        if (reqSeq !== focusRequestSeq) return { ok: false, reason: 'superseded' };
        return wantRestore ? { ok: true, mode: 'pulled_back_no_focus' } : { ok: false, reason: r.reason || 'focus_failed' };
      }
    }

    if (allowAutoReopen !== true) {
      if (wantRestore) {
        if (id) mutateUserAction(paths, 'pull_back', restore);
        if (structSid || sessionId) ownClosedSids.delete(structSid || sessionId);
        await requestRefresh('pull_back_closed', true);
        if (reqSeq !== focusRequestSeq) return { ok: false, reason: 'superseded' };
        return { ok: true, mode: 'pulled_back_closed', tabStillClosed: true };
      }
      if (stillOpen) await requestRefresh('view_archived_closed', true);
      if (reqSeq !== focusRequestSeq) return { ok: false, reason: 'superseded' };
      return { ok: true, switchedWs: false, mode: 'closed_hint', tabStillClosed: true };
    }

    const reopened = await reopenClosedChatSession({
      id,
      workspaceId,
      wsPath,
      structuredSessionId: structSid,
      sessionId,
      agent,
      title,
      providerTitle: input.providerTitle,
    }, reqSeq);
    if (reqSeq !== focusRequestSeq) return { ok: false, reason: 'superseded' };
    if (reopened.ok) {
      if (structSid || sessionId) ownClosedSids.delete(structSid || sessionId);
      if (wantRestore && id) {
        mutateUserAction(paths, 'pull_back', restore);
      }
      resumeReviewFlow();
      cachedSearchAt = 0;
      await requestRefresh(wantRestore ? 'reopen_restore' : 'reopen_view', true);
      if (reqSeq !== focusRequestSeq) return { ok: false, reason: 'superseded' };
      return {
        ok: true,
        mode: wantRestore ? 'reopened_restored' : 'reopened_view',
        method: reopened.method,
      };
    }

    // 仅纯终端可走 agent.resume。结构化聊天失败后不能另开终端冒充恢复。
    if (
      wantRestore
      && (!structSid || structSid.startsWith('term-'))
      && workspaceId
      && sessionId
      && (agent === 'codex' || agent === 'claude')
      && orca.host.has('agent.resume')
    ) {
      try {
        const target = toHostWorkspaceId(workspaceId, wsPath, workspaceRegistry);
        const resumed = await orca.host.call('agent.resume', { workspaceId: target, agent, sessionId });
        if (reqSeq !== focusRequestSeq) return { ok: false, reason: 'superseded' };
        if (resumed?.ok === false || (!resumed?.terminalId && !resumed?.ok)) return { ok: false, reason: 'resume_failed' };
        if (id) mutateUserAction(paths, 'pull_back', restore);
        if (resumed?.ok === true) await openWorkspaceIfNeeded(workspaceId, wsPath);
        if (structSid || sessionId) ownClosedSids.delete(structSid || sessionId);
        await requestRefresh('resume_agent', true);
        return { ok: true, mode: 'resumed', terminalId: resumed?.terminalId || '' };
      } catch (err) {
        return { ok: false, error: err?.message || 'resume_failed' };
      }
    }

    await requestRefresh('reopen_fallback', true);
    return {
      ok: false,
      mode: reopened.mode || 'closed_unresumable',
      reason: reopened.reason || 'reopen_failed',
      matchCount: reopened.matchCount || 0,
    };
  });

  handlePanel('zhixu.add_idea', async (input = {}) => {
    try {
      const r = mutateUserAction(paths, 'add_idea', { ...input, ideaWorkspaces: lastSnapshot?.ideaWorkspaces });
      if (r?.ok) await requestRefresh('add_idea', true);
      return r;
    } catch (err) {
      if (err?.code === 'user_lock_busy') return userLockBusyResponse();
      throw err;
    }
  });

  for (const act of ['update_idea', 'complete_idea', 'restore_idea', 'ack_due_ideas']) {
    handlePanel(`zhixu.${act}`, async (input = {}) => {
      try {
        const data = act === 'update_idea' ? { ...input, ideaWorkspaces: lastSnapshot?.ideaWorkspaces } : input;
        const r = mutateUserAction(paths, act, data);
        if (r?.ok) await requestRefresh(act, true);
        return r;
      } catch (err) {
        if (err?.code === 'user_lock_busy') return userLockBusyResponse();
        throw err;
      }
    });
  }

  handlePanel('zhixu.promote_idea', async (input = {}) => {
    const tasks = lastSnapshot?.tasks || [];
    const focused = tasks.find(task => task.id === lastSnapshot?.focusedSessionId && !task.tabClosed);
    const activeWs = workspaceRegistry.byId.get(toHostWorkspaceId(lastFocusedContext?.workspaceId, '', workspaceRegistry));
    const opened = tasks.filter(task => !task.tabClosed && !task.sessionId?.startsWith('term-'));
    return executePromoteIdea({
      paths, input,
      ideaWorkspaces: lastSnapshot?.ideaWorkspaces,
      currentWorkspace: activeWs?.path || focused?.wsPath,
      currentAgent: focused?.launchAgent || opened.find(task => task.launchAgent)?.launchAgent,
      refreshFn: (reason, force) => requestRefresh(reason, force),
    });
  });

  handlePanel('zhixu.decide_candidate', async (input = {}) => {
    const gen = integrationGen;
    if (!legacyIsCurrent(gen)) return integrationChanged();
    const cid = String(input.id || '');
    const decision = String(input.decision || '');
    if (!['go', 'skip'].includes(decision) || !paths.calLanding || !fs.existsSync(paths.calLanding)) {
      return { ok: false, error: 'invalid decision or landing tool missing' };
    }
    const res = await execFileAsync(PYTHON_BIN, [paths.calLanding, 'candidate', decision, cid], { timeout: 30000 });
    if (!legacyIsCurrent(gen)) return integrationChanged();
    await requestRefresh('candidate', true);
    return { ok: res.ok };
  });

  handlePanel('zhixu.set_global_notify', async ({ mode } = {}) => {
    if (!['all', 'priority', 'off'].includes(mode)) return { ok: false };
    await saveNotifySetting('readyNotifyMode', mode, { mode });
    await refreshFreshSnapshot('set_global_notify');
    return { ok: true };
  });

  handlePanel('zhixu.set_strong_sound', async ({ enabled } = {}) => {
    const strongSound = Boolean(enabled);
    await saveNotifySetting('readyNotifyStrongSound', strongSound, { strongSound });
    if (strongSound) playStrongSound(); // 勾上时试响一声
    await refreshFreshSnapshot('set_strong_sound');
    return { ok: true };
  });

  const directActions = ['toggle_star', 'toggle_pin', 'toggle_ready_notify', 'set_ready_notify', 'set_due', 'mark_seen', 'unmark_seen', 'delete_idea', 'hide_meeting', 'unhide_meeting', 'restore_meetings'];
  for (const act of directActions) {
    handlePanel(`zhixu.${act}`, async (input = {}) => {
      const wm = input.id ? (input.watermark || findTaskWatermark(input.id)) : null;
      const changesReadyNotify = act === 'set_ready_notify' || act === 'toggle_ready_notify';
      const data = wm ? { ...input, watermark: wm } : { ...input };
      const changesFocus = act === 'toggle_pin' || act === 'toggle_star' || act === 'set_due';
      const currentTask = (changesFocus || changesReadyNotify) && latestReadyTask(input.id);
      if (changesReadyNotify) data.autoStrong = isAutoStrongReadyTask(currentTask);
      if (act === 'toggle_pin') data.stillStarred = Boolean(currentTask?.star);
      if (act === 'set_due' && currentTask) {
        data.title = currentTask.title;
        data.updatedAt = currentTask.updatedAt;
      }
      try {
        const r = mutateUserAction(paths, act, data);
        if (r.ok && currentTask) {
          const { pinned = currentTask.pinned, star = currentTask.star } = r;
          const readyNotifyPref = userReadyNotifyPref(readJson(paths.userFile, {}), input.id);
          const edit = { pinned, star, readyNotifyPref };
          readyTaskEdits.set(input.id, edit);
          if (resolveTaskReadyNotify(edit).mode !== 'strong') cancelReadyFollowup(input.id);
        }
        if (r.ok && changesReadyNotify) {
          await refreshFreshSnapshot(act);
        } else {
          await requestRefresh(act, true);
        }
        return r;
      } catch (err) {
        if (err?.code === 'user_lock_busy') return userLockBusyResponse();
        throw err;
      }
    });
  }

  // 命令面板与底部状态栏点击
  orca.commands.register('zhixu.openPanel', async () => {
    await execFileAsync(ORCA_BIN, ['plugin', 'open', await resolveOwnPluginKey(orca)], { timeout: 6000 });
    await requestRefresh('cmd.openPanel', true);
  });
  orca.commands.register('zhixu.openSchedule', async () => {
    await execFileAsync(ORCA_BIN, ['plugin', 'open', await resolveOwnPluginKey(orca)], { timeout: 6000 });
    orca.panels.post('tab.switch', { tab: 'schedule' });
    await requestRefresh('cmd.openSchedule', true);
  });
  orca.commands.register('zhixu.refresh', async () => {
    cachedSearchAt = 0;
    store.sessionCache.clear();
    store.profileCache.wsRev = -1;
    await requestRefresh('cmd.refresh', true);
  });
  async function hideCurrentStatusBar() {
    clearSbConfirm();
    for (const id of ['zhixu-current-session', 'zhixu-current-ctx', 'zhixu-current-done']) {
      await updateStatusBarIfChanged({ id, visible: false });
    }
  }

  async function refreshFreshSnapshot(reason) {
    while (inFlight) {
      if (refreshContext.getStore() === inFlight) {
        store.profileCache.wsRev = -1;
        return requestRefresh(reason, true);
      }
      await inFlight.catch(() => {});
    }
    store.profileCache.wsRev = -1;
    return (await requestRefresh(reason, true)) || lastSnapshot;
  }

  async function readExactActiveTab({ sid, tabId, workspaceId, wsPath }) {
    const startEpoch = liveAxEpoch;
    const hint = liveFocusHint;
    const ctx = await readWorkspaceContext(orca);
    if (startEpoch !== liveAxEpoch || !ctx?.workspaceId || (workspaceId && !sameWorkspace(ctx.workspaceId, workspaceId,
      workspaceRegistry, ctx.path, wsPath))) return null;
    if (hint && (hint.sid !== sid || !sameWorkspace(ctx.workspaceId, hint.wsId, workspaceRegistry, ctx.path))) return null;
    alignLiveAxWorkspace(ctx);
    const epoch = liveAxEpoch;
    const profileFocus = await readFreshProfileFocus();
    if (!profileFocus?.ok || epoch !== liveAxEpoch) return null;
    const ax = await readLiveTab();
    const latest = await readWorkspaceContext(orca);
    if (hint !== liveFocusHint || epoch !== liveAxEpoch || !sameWorkspace(latest?.workspaceId,
      ctx.workspaceId, workspaceRegistry, latest?.path, ctx.path)) return null;
    const target = resolveActiveTabFromAx(ax, { activeWorktreeId: ctx.workspaceId, profileFocus,
      liveAgents: liveFocusInputs?.liveAgents, workspaceRegistry });
    return target?.sid === sid && (!tabId || target.tabId === tabId)
      && (!hint?.tabId || target.tabId === hint.tabId) ? { ...ax, epoch } : null;
  }

  async function verifyExactActiveTask(cur) {
    if (!cur || !cur.isExactTab || !cur.sessionId) return false;
    if (liveFocusHint) return Boolean(await readExactActiveTab({ ...cur, sid: cur.sessionId }));
    const ctxRes = await readWorkspaceContext(orca);
    const freshProfile = await readFreshProfileFocus();
    if (!freshProfile?.ok) return false;
    const ctxWsId = String(ctxRes?.workspaceId || '').trim();
    const profileWsId = String(freshProfile.activeWorktreeId || '').trim();
    const ctxPath = normalizeWorkspacePath(ctxWsId, ctxRes?.path || ctxRes?.cwd || '');
    const profilePath = normalizeWorkspacePath(profileWsId);
    const sameWs = !ctxWsId || !profileWsId || sameWorkspace(ctxWsId, profileWsId, workspaceRegistry, ctxPath, profilePath);

    let liveTabId = '';
    let liveSid = '';
    if (sameWs) {
      if (freshProfile.activeTabType && freshProfile.activeTabType !== 'agent-session') return false;
      liveTabId = String(freshProfile.activeTabId || '').trim();
      liveSid = String(freshProfile.focusedSessionId || extractStructuredSid(liveTabId) || '').trim();
    } else if (ctxWsId && freshProfile.activeTabByWorktree) {
      liveTabId = String(freshProfile.activeTabByWorktree[ctxWsId] || '').trim();
      if (!liveTabId && ctxPath) {
        for (const [k, v] of Object.entries(freshProfile.activeTabByWorktree)) {
          if (sameWorkspace(k, ctxWsId, workspaceRegistry, '', ctxPath)) {
            liveTabId = String(v || '').trim();
            break;
          }
        }
      }
      liveSid = String(extractStructuredSid(liveTabId) || '').trim();
    }

    if (liveSid) {
      if (liveSid !== String(cur.sessionId)) return false;
    } else if (liveTabId && cur.tabId) {
      if (liveTabId !== String(cur.tabId)) return false;
    } else {
      return false;
    }

    if (ctxWsId && cur.workspaceId && !sameWorkspace(ctxWsId, cur.workspaceId, workspaceRegistry, ctxPath, cur.wsPath)) return false;
    return true;
  }

  async function verifyActiveStatusTarget(target, snap) {
    if (target?.via === 'chat') return verifyExactActiveTask(target.task);
    if (!target?.url) return false;
    store.profileCache.wsRev = -1;
    return verifyHtmlStatusTarget(store, target, snap.htmlBrowserWorktreeId, workspaceRegistry, readJson(paths.userFile, {}), canReadHtmlHead).catch(() => false);
  }

  async function refreshedStatusTarget(command, { htmlOnly = false, needsTask = false, idleOnly = false } = {}) {
    const previous = resolveStatusBarTarget(lastSnapshot);
    const snap = await refreshFreshSnapshot(command);
    const target = resolveStatusBarTarget(snap);
    if (!target || !(await verifyActiveStatusTarget(target, snap))) {
      await hideCurrentStatusBar();
      return null;
    }
    if (command === 'cmd.currentSettle' && (
      previous?.via !== target.via || previous.meta.sessionId !== target.meta.sessionId || previous.url !== target.url
    )) {
      clearSbConfirm();
      return null;
    }
    if ((htmlOnly && target.via === 'chat') || (needsTask && !target.task) || (idleOnly && target.task?.seg === 'ai')) {
      return null;
    }
    return { target, snap };
  }

  orca.commands.register('zhixu.currentReturn', async () => {
    const reqSeq = ++focusRequestSeq;
    const result = await refreshedStatusTarget('cmd.currentReturn', { htmlOnly: true });
    if (!result || reqSeq !== focusRequestSeq) return;
    const { meta, task } = result.target;
    const sid = meta.sessionId;
    let reopen = meta.tabClosed;
    if (!reopen) {
      const focused = await focusChatTab({
        workspaceId: meta.workspaceId, id: meta.id, title: meta.title, sid,
        tabId: meta.tabId, engine: task?.engine || meta.agent,
      }, reqSeq);
      if (reqSeq !== focusRequestSeq) return;
      if (!focused.focusedTab && focused.reason === 'tab_not_found') {
        const record = await store.findSessionByAnyId(sid);
        if (reqSeq !== focusRequestSeq) return;
        reopen = Boolean(record && !record.isOpen);
      }
    }
    if (reopen) {
      await reopenClosedChatSession({
        id: meta.id, workspaceId: meta.workspaceId, wsPath: meta.wsPath,
        structuredSessionId: sid, sessionId: sid, agent: meta.agent, title: meta.title,
      }, reqSeq);
    }
    await requestRefresh('cmd.currentReturn.complete', true);
  });

  orca.commands.register('zhixu.currentContext', async () => {
    const result = await refreshedStatusTarget('cmd.currentContext', { needsTask: true });
    if (!result) return;
    const cur = result.target.task;
    const nonce = ++ctxOpenSeq;
    pendingCtxOpen = { id: cur.id, nonce, at: Date.now() };
    await execFileAsync(ORCA_BIN, ['plugin', 'open', await resolveOwnPluginKey(orca)], { timeout: 6000 });
    orca.panels.post('ctx.open', { id: cur.id, nonce });
  });
  orca.commands.register('zhixu.currentSettle', async () => {
    const reqSeq = ++focusRequestSeq;
    // 每次执行前强制等完旧刷新并重新读取宿主当前激活标签，写入前再二次核验会话 ID 精确一致；失败或不匹配立即藏按钮并停止
    const result = await refreshedStatusTarget('cmd.currentSettle', { needsTask: true, idleOnly: true });
    if (!result || reqSeq !== focusRequestSeq) return;
    const { target, snap } = result;
    const cur = target.task;
    if (cur.isBlank) {
      clearSbConfirm();
      return;
    }
    const isReview = cur.seg === 'closing';
    if (!isReview && sbConfirmId !== cur.id) {
      clearSbConfirm();
      sbConfirmId = cur.id;
      sbConfirmTimer = setTimeout(() => {
        clearSbConfirm();
        if (lastSnapshot) void syncStatusBarAndNotify(lastSnapshot);
      }, 5000);
      await syncStatusBarAndNotify(snap);
      return;
    }
    clearSbConfirm();
    const snapshot = { ...cur };
    const res = await performSettleArchive({
      id: cur.id,
      sessionId: cur.sessionId || '',
      nativeId: cur.nativeId || '',
      title: cur.title || '',
      ws: cur.ws || '',
      workspaceId: cur.workspaceId || '',
      engine: cur.engine || '',
      tabClosed: Boolean(cur.tabClosed),
      watermark: cur.watermark || null,
    }, { allowCloseFocused: target.via === 'chat', reqSeq });
    orca.panels.post('settle.done', { snapshot, res });
  });

  // 四路原生事件订阅：Orca 官方事件 + 本机 SQLite WAL 目录级门铃 + 个人意图文件监听
  function refreshClearedUpdateNotice() {
    if (lastSnapshot) lastSnapshot.updateNotice = null;
    if (lastDisplaySnapshot) lastDisplaySnapshot.updateNotice = null;
    scheduleDebouncedRefresh('update.dismissed', 0, { forcePost: true, priority: true });
  }

  handlePanel('zhixu.dismiss_update_notice', async (input = {}) => ({
    ok: await updates.dismiss(input.version),
  }));

  function stopFocusBridge() {
    focusBridgeHandle?.dispose();
    focusBridgeHandle = undefined;
    // Invalidate only a sidebar reopen started by the bridge.
    if (bridgeReopenSeq === focusRequestSeq) focusRequestSeq += 1;
  }

  let bridgeReopenSeq;
  function setupFocusBridge() {
    if (!integrationSettings.enableLocalFocusBridge) return;
    const socketPath = defaultFocusSocketPath(paths.homeDir, paths.attDir);
    if (!paths.legacyIntegrationEnabled
      && isLegacyHomePath(socketPath)) {
      orca.log?.('zhixu-order focus bridge disabled: socket override requires legacy local integration');
      return;
    }
    focusBridgeHandle = startFocusBridge({
      async reopenClosedChatSession(input) {
        const seq = ++focusRequestSeq;
        bridgeReopenSeq = seq;
        try { return await reopenClosedChatSession(input, seq); }
        finally { if (bridgeReopenSeq === seq) bridgeReopenSeq = undefined; }
      },
      orca, store, runTabAx, pickTabIndexShortcut, execFileAsync, socketPath,
    });
  }

  function stopFileWatchers() {
    for (const watcher of fsWatchers.splice(0)) {
      try { watcher.close(); } catch {}
    }
  }

  const integrationChanged = () => ({
    ok: false, reason: 'integration_changed', message: '本机协作设置已切换，请刷新后查看结果',
  });

  let wechatShadowTimer;
  let shadowInFlight;
  let replyWatchInitTimer;
  let replyWatchInterval;
  let replyWatchInFlight;
  let wechatRetryInFlight;

  function triggerReplyWatch(gen) {
    if (!legacyIsCurrent(gen) || replyWatchInFlight || wechatRetryInFlight) return;
    const tool = paths.replyWatchTool;
    if (!tool || !fs.existsSync(tool)) return;
    replyWatchInFlight = execFileAsync(PYTHON_BIN, ['-B', tool, 'run', '--if-due'], { timeout: 90_000 })
      .catch(() => {})
      .finally(() => { replyWatchInFlight = undefined; });
  }

  async function retryWechatWatch(gen) {
    const tool = paths.replyWatchTool;
    const canRun = () => legacyIsCurrent(gen) && tool && fs.existsSync(tool);
    let retried = false;
    let ok = true;
    if (canRun()) {
      await Promise.all([replyWatchInFlight, shadowInFlight]);
      if (canRun()) {
        retried = true;
        const run = (args, timeout) => execFileAsync(PYTHON_BIN, ['-B', tool, ...args], { timeout })
          .catch(() => ({ ok: false }));
        let main = await run(['run', '--channel', 'wechat'], 30_000);
        if (canRun() && !main.ok && Number.isInteger(main.code)) {
          main = await run(['run'], 45_000);
        }
        const shadow = canRun() ? await run(['shadow-run'], 20_000) : null;
        ok = main.ok && shadow?.ok === true;
      }
    }
    const raw = await refreshFreshSnapshot('wechat.retry');
    const board = (raw === lastSnapshot && lastDisplaySnapshot) || raw;
    const message = ok ? '' : '仍未读通微信，请稍后再试';
    return { ok, retried, board, message };
  }

  handlePanel('wechat.retry_watch', async () => {
    if (!wechatRetryInFlight) {
      wechatRetryInFlight = retryWechatWatch(integrationGen)
        .finally(() => { wechatRetryInFlight = undefined; });
    }
    return wechatRetryInFlight;
  });

  function startWechatShadow() {
    const gen = integrationGen;
    if (!legacyIsCurrent(gen)) return;
    const tick = (runShadow = true) => {
      if (!legacyIsCurrent(gen)) return;
      const openWechatWaits = loadOpenWaits(paths.waitingLedgerPath).filter(isOpenWechatWait).length;
      try {
        atomicWriteJson(paths.replyWatchHeartbeatPath, { at: Date.now() / 1000, pid: process.pid, openWechatWaits });
      } catch {
        orca.log?.('zhixu-order wechat heartbeat: write_failed');
      }
      const tool = paths.replyWatchTool;
      if (!runShadow || !openWechatWaits || shadowInFlight || wechatRetryInFlight || !tool || !fs.existsSync(tool)) return;
      shadowInFlight = execFileAsync(PYTHON_BIN, ['-B', tool, 'shadow-run', '--if-due'], { timeout: 20_000 })
        .catch(() => {})
        .finally(() => { shadowInFlight = undefined; });
    };
    tick(false);
    wechatShadowTimer = setInterval(tick, 15_000);
    replyWatchInitTimer = setTimeout(() => triggerReplyWatch(gen), 1_500);
    replyWatchInterval = setInterval(() => triggerReplyWatch(gen), 60_000);
  }

  function stopWechatShadow() {
    clearInterval(wechatShadowTimer);
    clearTimeout(replyWatchInitTimer);
    clearInterval(replyWatchInterval);
    wechatShadowTimer = undefined;
    replyWatchInitTimer = undefined;
    replyWatchInterval = undefined;
  }

  async function applyIntegrationSettings() {
    const next = await readIntegrationSettings(orca);
    if (disposed) return;
    const legacyChanged = next.enableLegacyLocalIntegration !== integrationSettings.enableLegacyLocalIntegration;
    const focusChanged = next.enableLocalFocusBridge !== integrationSettings.enableLocalFocusBridge;
    if (!legacyChanged && !focusChanged) return;
    integrationSettings = next;
    stopFocusBridge();
    if (legacyChanged) {
      integrationGen += 1;
      readyNotifyTracker.reset();
      clearReadyFollowups();
      clearTimeout(readyFlashTimer);
      recentNotifiedByTaskId.clear();
      stopWechatShadow();
      stopFileWatchers();
      paths = createPaths(os.homedir(), process.env, next);
      profile = loadWorkspaceProfile(paths);
      updates = createUpdates();
      waitBindCandidates.clear();
      autoCloseWaitAttempts.clear();
      trailFingerprints.clear();
      notifiedMeetings.clear();
      lastMeetingsTriggerAt = 0;
      lastSnapshot = null;
      readyTaskEdits.clear();
      lastDisplaySnapshot = null;
      hasHealthyOpenBaseline = false;
      historySearchPages.clear();
    }
    setupFocusBridge();
    if (legacyChanged) {
      startWechatShadow();
      setupFileWatchers();
    }
  }

  const disposables = [
    orca.storage?.onDidChange?.(change => { void updates.syncSeen(change); }),
    orca.settings?.onDidChange?.(({ key } = {}) => {
      settingsWrite = settingsWrite.then(async () => {
        if (!key || key === 'readyNotifyMode' || key === 'readyNotifyStrongSound') {
          await reloadNotifyConfig();
        }
        if (!key || key === 'enableLocalFocusBridge' || key === 'enableLegacyLocalIntegration') {
          await applyIntegrationSettings();
        }
        if (disposed) return;
        const keys = await storedSettings;
        if (key !== 'readyNotifyMode' && (manifest.contributes?.settings || []).some(setting => setting.type === 'string' && setting.key === key)) {
          keys.add(key);
          try { await orca.storage?.set?.(settingsKey, [...keys]); } catch {}
        }
        scheduleDebouncedRefresh('settings.changed', 0, { forcePost: true, priority: true });
      });
      return settingsWrite;
    }),
    orca.events.on('agent.status.changed', (ev) => {
      liveRegistry.ingestStatusChanged(ev);
      scheduleDebouncedRefresh('agent.status', 40, { priority: true });
    }),
    orca.events.on('workspace.changed', (payload) => {
      lastFocusedContext = payload?.context || null;
      alignLiveAxWorkspace(lastFocusedContext, true);
      for (const observe of workspaceFocusObservers) observe(lastFocusedContext);
      if (!focusBusyCount) void pollLiveFocus();
      scheduleDebouncedRefresh('workspace.changed', 15, { priority: true });
    }),
    orca.events.on('workspace.created', () => scheduleDebouncedRefresh('workspace.created', 180)),
    orca.events.on('workspace.removed', () => {
      cachedSearchAt = 0;
      scheduleDebouncedRefresh('workspace.removed', 180);
    }),
  ];

  startWechatShadow();
  setupFileWatchers();
  setupFocusBridge();
  void requestRefresh('init', true);
  const liveFocusTimer = setInterval(() => void pollLiveFocus(), LIVE_FOCUS_POLL_MS);

  const worker = {
    dispose() {
      if (disposed) return;
      disposed = true;
      if (activeWorker === worker) activeWorker = undefined;
      clearTimeout(hydrationRetry);
      readyNotifyTracker.reset();
      clearReadyFollowups();
      clearTimeout(readyFlashTimer);
      recentNotifiedByTaskId.clear();
      clearInterval(liveFocusTimer);
      reviewFlow = resetReviewFlow(reviewFlow);
      tabAx.close();
      livePollAx.close();
      clearSbConfirm();
      if (alarmTimer) clearTimeout(alarmTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      stopFocusBridge();
      stopWechatShadow();
      stopFileWatchers();
      for (const d of disposables) d?.dispose?.();
      store.close();
    },
  };
  activeWorker = worker;
  return worker;
}
