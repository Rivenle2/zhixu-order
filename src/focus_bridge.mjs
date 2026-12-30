import { createWorkspaceRegistry, normalizeWorkspacePath, sameWorkspace, toHostWorkspaceId } from './workspace_id.mjs';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LINE_BYTES = 4096;

export function defaultFocusSocketPath(homeDir = os.homedir(), attDir = '') {
  if (process.env.ZHIXU_FOCUS_SOCK) return process.env.ZHIXU_FOCUS_SOCK;
  return path.join(attDir || path.join(homeDir, '.zhixu'), 'runtime', 'focus.sock');
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeSid(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return UUID_RE.test(s) ? s : '';
}

function isFocusedOnTarget(profileFocus, sid, targetWsId, tabIds = [], registry = null, wsPath = '') {
  if (!profileFocus || !profileFocus.ok) return false;
  if (targetWsId && !sameWorkspace(profileFocus.activeWorktreeId, targetWsId, registry, '', wsPath)) {
    return false;
  }
  const activeType = String(profileFocus.activeTabType || '').toLowerCase();
  if (activeType && activeType !== 'agent-session') {
    return false;
  }
  const focusedSid = String(profileFocus.focusedSessionId || '').toLowerCase();
  if (focusedSid) return focusedSid === sid;
  const activeTabId = String(profileFocus.activeTabId || '').trim();
  if (activeTabId && Array.isArray(tabIds) && tabIds.includes(activeTabId)) return true;
  return false;
}

async function readFreshProfileFocus(store) {
  if (store?.profileCache) {
    store.profileCache.wsRev = -1;
  }
  return store.readProfileFocus();
}

async function readTabOpenState(store, sid) {
  if (!store) return { state: 'error', tabIds: [], reason: 'store_missing' };
  try {
    if (typeof store.getSessionTabOpenState === 'function') {
      return await store.getSessionTabOpenState(sid);
    }
    const schema = await store.ensureChatSchema();
    if (!schema?.ok) {
      return { state: 'error', tabIds: [], reason: schema?.reason || 'chat_db_unavailable' };
    }
    const rows = await store.driver.all(
      store.paths.chatDb,
      'SELECT tab_id FROM agent_session_tabs WHERE session_id = ? ORDER BY position ASC',
      [sid],
    );
    if (!Array.isArray(rows)) {
      return { state: 'error', tabIds: [], reason: 'tab_query_invalid' };
    }
    const tabIds = rows.map((r) => String(r?.tab_id || '').trim()).filter(Boolean);
    return { state: tabIds.length > 0 ? 'open' : 'closed', tabIds, reason: '' };
  } catch (err) {
    return { state: 'error', tabIds: [], reason: `tab_query_error:${err?.message || err}` };
  }
}

export function createFocusBridgeController({
  orca,
  store,
  runTabAx,
  reopenClosedChatSession,
  pickTabIndexShortcut,
  registry: injectedRegistry,
  activateOrcaApp,
  sleep = defaultSleep,
  log = () => {},
  isClosed = () => false,
} = {}) {
  let latestSeq = 0;
  let queue = Promise.resolve();
  let latestSid = '';
  let latestPromise = null;

  async function resolveSession(rawSid) {
    const sid = normalizeSid(rawSid);
    if (!sid) {
      return { ok: false, exists: false, reason: 'invalid_sid', message: '会话编号格式无效' };
    }
    const [sessRes, tabState, profileFocus] = await Promise.all([
      store.readSessionsByIds([sid]).catch(() => ({ ok: false, sessions: [] })),
      readTabOpenState(store, sid),
      readFreshProfileFocus(store).catch(() => ({ ok: false })),
    ]);
    if (!sessRes?.ok) {
      return { ok: false, exists: false, reason: 'chat_db_error', message: '读取 Orca 会话库失败' };
    }
    if (tabState.state === 'error') {
      return { ok: false, exists: false, reason: tabState.reason || 'tab_state_error', message: '核对会话标签状态失败' };
    }
    const sess = (sessRes.sessions || []).find((x) => String(x?.sessionId || '').toLowerCase() === sid);
    if (!sess) {
      return { ok: false, exists: false, reason: 'session_not_found', message: '找不到该会话（可能已被删除）' };
    }
    let workspaceId = String(sess.workspaceId || '').trim();
    if (!workspaceId && profileFocus?.ok) {
      workspaceId = String(profileFocus.openTabWorktreeBySessionId?.[sid] || '').trim();
      if (!workspaceId) {
        for (const tid of tabState.tabIds) {
          const ws = String(profileFocus.openTabWorktreeByTabId?.[tid] || '').trim();
          if (ws) {
            workspaceId = ws;
            break;
          }
        }
      }
    }
    const wsPath = normalizeWorkspacePath(workspaceId, sess.wsPath);
    return {
      ok: true,
      exists: true,
      sid,
      title: String(sess.title || '').trim(),
      providerTitle: String(sess.providerTitle || '').trim(),
      agent: String(sess.agent || '').trim(),
      workspaceId,
      wsPath,
      tabState: tabState.state,
      tabIds: tabState.tabIds,
    };
  }

  async function ensureOrcaFrontmost(isSuperseded) {
    const fm = await runTabAx('is-frontmost', '', [], { timeout: 1500 });
    if (fm?.ok && fm.frontmost) return { ok: true, activated: false };
    if (fm?.reason === 'ax_untrusted' || fm?.reason === 'not_macos' || fm?.reason === 'orca_not_running') {
      return { ok: false, reason: fm.reason };
    }
    if (isSuperseded()) return { ok: false, reason: 'superseded' };
    if (typeof activateOrcaApp === 'function') {
      await activateOrcaApp();
    }
    for (let i = 0; i < 15; i += 1) {
      if (isSuperseded()) return { ok: false, reason: 'superseded' };
      await sleep(100);
      const check = await runTabAx('is-frontmost', '', [], { timeout: 1500 });
      if (check?.ok && check.frontmost) return { ok: true, activated: true };
      if (check?.reason === 'ax_untrusted' || check?.reason === 'orca_not_running') {
        return { ok: false, reason: check.reason };
      }
    }
    return { ok: false, reason: 'orca_not_frontmost' };
  }

  async function waitForWorkspace({ workspaceId: targetWsId, wsPath, registry }, isSuperseded) {
    if (!targetWsId) return { ok: true, profileFocus: await readFreshProfileFocus(store).catch(() => null) };
    for (let i = 0; i < 22; i += 1) {
      if (isSuperseded()) return { ok: false, reason: 'superseded' };
      const pf = await readFreshProfileFocus(store).catch(() => null);
      if (pf?.ok && sameWorkspace(pf.activeWorktreeId, targetWsId, registry, '', wsPath)) {
        return { ok: true, profileFocus: pf };
      }
      await sleep(100);
    }
    return { ok: false, reason: 'workspace_switch_unconfirmed' };
  }

  async function waitForVerifiedFocus(sid, { workspaceId: targetWsId, wsPath, registry }, tabIds, isSuperseded, rounds = 12) {
    for (let i = 0; i < rounds; i += 1) {
      if (isSuperseded()) return { ok: false, reason: 'superseded' };
      const [pf, fm] = await Promise.all([
        readFreshProfileFocus(store).catch(() => null),
        runTabAx('is-frontmost', '', [], { timeout: 1500 }),
      ]);
      if (isFocusedOnTarget(pf, sid, targetWsId, tabIds, registry, wsPath) && (!fm || !fm.ok || fm.frontmost)) {
        return { ok: true, profileFocus: pf };
      }
      await sleep(100);
    }
    return { ok: false, reason: 'focus_unverified' };
  }

  async function executeFocus(sid, reqId, mySeq) {
    const isSuperseded = () => isClosed() || mySeq !== latestSeq;
    if (isSuperseded()) return { ok: false, verified: false, reason: 'superseded', message: '已被更新的跳转请求替代' };

    const info = await resolveSession(sid);
    if (!info.ok || !info.exists) {
      return { ok: false, verified: false, reason: info.reason, message: info.message || '找不到目标会话' };
    }
    if (isSuperseded()) return { ok: false, verified: false, reason: 'superseded', message: '已被更新的跳转请求替代' };

    const frontRes = await ensureOrcaFrontmost(isSuperseded);
    if (!frontRes.ok) {
      return { ok: false, verified: false, reason: frontRes.reason, message: '无法将 Orca 切到前台或缺少辅助功能权限' };
    }
    if (isSuperseded()) return { ok: false, verified: false, reason: 'superseded', message: '已被更新的跳转请求替代' };

    let pf = await readFreshProfileFocus(store).catch(() => null);
    let registry = injectedRegistry;
    if (!registry && info.workspaceId && !sameWorkspace(pf?.activeWorktreeId, info.workspaceId)
      && orca?.host?.has?.('workspace.list')) {
      const list = await orca.host.call('workspace.list').catch(() => null);
      if (list?.workspaces) registry = createWorkspaceRegistry(list.workspaces);
      pf = await readFreshProfileFocus(store).catch(() => null);
    }
    if (isSuperseded()) return { ok: false, verified: false, reason: 'superseded' };
    const workspace = { workspaceId: info.workspaceId, wsPath: info.wsPath, registry };
    if (info.tabState === 'open' && isFocusedOnTarget(pf, sid, info.workspaceId, info.tabIds, registry, info.wsPath)) {
      return { ok: true, verified: true, sid, title: info.title, method: 'already_focused', reason: '' };
    }

    const originId = pf?.ok ? pf.activeWorktreeId : '';
    let switched = false;
    // 仅已打开标签需要事先切区。跨区关页交给侧栏同一恢复入口，避免激活空区。
    const cross = info.workspaceId && (!pf?.ok || !sameWorkspace(pf.activeWorktreeId, info.workspaceId, registry, '', info.wsPath));
    const orphan = pf?.ok && pf.hasTabGroupsData && Array.isArray(pf.openTabSessionIds)
      && !pf.openTabSessionIds.includes(sid) && !info.tabIds.some(id => pf.openTabIds?.includes(id));
    let currentTabState = orphan ? 'closed' : info.tabState;
    const direct = Boolean(cross && currentTabState === 'closed' && (info.wsPath || reopenClosedChatSession));
    if (cross && !direct) {
      if (!orca?.host?.has?.('workspace.open')) {
        return { ok: false, verified: false, reason: 'workspace_open_unsupported', message: '当前宿主不支持切换工作区' };
      }
      try {
        await orca.host.call('workspace.open', { workspaceId: toHostWorkspaceId(info.workspaceId, info.wsPath, registry) });
      } catch (err) {
        return { ok: false, verified: false, reason: `workspace_open_failed:${err?.message || err}`, message: '切换工作区失败' };
      }
      const wsConfirm = await waitForWorkspace(workspace, isSuperseded);
      if (!wsConfirm.ok) {
        return { ok: false, verified: false, reason: wsConfirm.reason, message: '切换目标工作区未确认生效' };
      }
      switched = true;
      pf = wsConfirm.profileFocus;
      await sleep(80);
    }
    if (isSuperseded()) return { ok: false, verified: false, reason: 'superseded', message: '已被更新的跳转请求替代' };

    // 2. 已打开标签：先看是否已聚焦；再尝试唯一单组 Ctrl+1..9；否则严格标题匹配（禁子串/禁重名猜）
    let currentTabIds = info.tabIds;
    if (currentTabState === 'open') {
      if (isFocusedOnTarget(pf, sid, info.workspaceId, currentTabIds, registry, info.wsPath)) {
        return { ok: true, verified: true, sid, title: info.title, method: 'workspace_active_tab', reason: '' };
      }

      const primaryTabId = currentTabIds[0] || '';
      const digit = typeof pickTabIndexShortcut === 'function' ? pickTabIndexShortcut(pf, sid, primaryTabId) : 0;
      if (digit >= 1 && digit <= 9) {
        const keyRes = await runTabAx('select-index', String(digit), ['--require-frontmost'], { timeout: 2500 });
        if (keyRes?.ok) {
          const verified = await waitForVerifiedFocus(sid, workspace, currentTabIds, isSuperseded, 8);
          if (verified.ok) {
            return { ok: true, verified: true, sid, title: info.title, method: `ctrl_${digit}`, reason: '' };
          }
          if (verified.reason === 'superseded') {
            return { ok: false, verified: false, reason: 'superseded', message: '已被更新的跳转请求替代' };
          }
        }
      }

      if (isSuperseded()) return { ok: false, verified: false, reason: 'superseded' };
      if (!info.title) {
        return { ok: false, verified: false, reason: 'empty_title', message: '目标会话缺少标题，无法严格匹配标签页' };
      }
      const focusRes = await runTabAx('focus', info.title, ['--no-pointer', '--strict', '--require-frontmost'], { timeout: 3000 });
      if (focusRes?.reason === 'ambiguous_match') {
        return { ok: false, verified: false, reason: 'ambiguous_match', matchCount: focusRes.matchCount || 2, message: '检测到多个同名标签页，为避免误点已停止跳转' };
      }
      if (focusRes?.ok) {
        const verified = await waitForVerifiedFocus(sid, workspace, currentTabIds, isSuperseded, 12);
        if (verified.ok) {
          return { ok: true, verified: true, sid, title: info.title, method: focusRes.method || 'strict_ax_focus', reason: '' };
        }
        return { ok: false, verified: false, reason: verified.reason, message: '已尝试点击标签但未核实焦点切入目标会话' };
      }

      // 再次核对是否其实刚刚被关闭了
      const recheck = await readTabOpenState(store, sid);
      if (recheck.state === 'error') {
        return { ok: false, verified: false, reason: recheck.reason, message: '复核会话打开状态失败' };
      }
      if (recheck.state !== 'closed') {
        return { ok: false, verified: false, reason: focusRes?.reason || 'tab_not_found', message: '未能定位到目标聊天标签页' };
      }
      currentTabState = 'closed';
      currentTabIds = [];
    }

    // 3. 已关闭标签：通过原生会话历史重开（自动恢复右侧栏状态），再核实已打开且焦点真正切到目标会话
    if (currentTabState === 'closed') {
      let result;
      try {
        result = await reopenAndVerify();
        return result;
      } finally {
        if (switched && originId && !result?.ok && !isSuperseded()) {
          const current = await readFreshProfileFocus(store).catch(() => null);
          if (!isSuperseded() && current?.ok && sameWorkspace(current.activeWorktreeId, info.workspaceId, registry, '', info.wsPath)) {
            await orca.host.call('workspace.open', { workspaceId: toHostWorkspaceId(originId, '', registry) }).catch(() => {});
          }
        }
      }
    }

    async function reopenAndVerify() {
      if (isSuperseded()) return { ok: false, verified: false, reason: 'superseded' };
      if (!info.title) {
        return { ok: false, verified: false, reason: 'empty_title', message: '已关闭会话缺少标题，无法原生重开' };
      }
      const axArgs = ['--restore-sidebar'];
      if (info.agent) axArgs.push('--agent', info.agent);
      if (info.wsPath) axArgs.push('--ws-path', info.wsPath);
      if (info.providerTitle && info.providerTitle !== info.title) axArgs.push('--fallback-title', info.providerTitle);
      if (direct) axArgs.push('--all-first', '--worktree-only');
      const reopenRes = direct && reopenClosedChatSession
        ? await reopenClosedChatSession({ ...info, id: 'orca_' + sid, structuredSessionId: sid })
        : await runTabAx('reopen-closed', info.title, axArgs, { timeout: 12500 });
      if (!reopenRes?.ok) {
        const reason = String(reopenRes?.reason || 'reopen_failed');
        const msg = reason === 'ambiguous_match'
          ? '历史会话存在重名条目，为避免误开已停止'
          : '未能原生重开该已关闭会话';
        return { ok: false, verified: false, reason, message: msg };
      }

      // 等待 agent_session_tabs 确认已挂载
      let reopenedTabs = [];
      for (let i = 0; i < 24; i += 1) {
        if (isSuperseded()) return { ok: false, verified: false, reason: 'superseded', message: '已被更新的跳转请求替代' };
        const st = await readTabOpenState(store, sid);
        if (st.state === 'open') {
          reopenedTabs = st.tabIds;
          break;
        }
        await sleep(100);
      }
      if (!reopenedTabs.length) {
        return { ok: false, verified: false, reason: 'reopen_tab_unconfirmed', message: '已触发重开但未确认标签挂载' };
      }

      // 继续核实焦点是否已切到目标会话；若重开但未激活则严格聚焦一次
      const focusedAfterReopen = await waitForVerifiedFocus(sid, workspace, reopenedTabs, isSuperseded, 10);
      if (focusedAfterReopen.ok) {
        return { ok: true, verified: true, reopened: true, sid, title: info.title, method: 'vault_native_reopen', reason: '' };
      }
      if (focusedAfterReopen.reason === 'superseded') {
        return { ok: false, verified: false, reason: 'superseded', message: '已被更新的跳转请求替代' };
      }
      const current = await readFreshProfileFocus(store).catch(() => null);
      if (isSuperseded() || !current?.ok || !sameWorkspace(current.activeWorktreeId, info.workspaceId, registry, '', info.wsPath)) {
        return { ok: false, verified: false, reopened: true, reason: 'workspace_changed', message: '工作区已改变，已停止定位' };
      }
      const focusAfter = await runTabAx('focus', info.title, ['--no-pointer', '--strict', '--require-frontmost'], { timeout: 3000 });
      if (focusAfter?.ok) {
        const verified = await waitForVerifiedFocus(sid, workspace, reopenedTabs, isSuperseded, 12);
        if (verified.ok) {
          return { ok: true, verified: true, reopened: true, sid, title: info.title, method: 'vault_reopen_then_focus', reason: '' };
        }
      }
      return { ok: false, verified: false, reopened: true, reason: 'reopen_focus_unverified', message: '会话已重开但未能核实焦点切入' };
    }

    return { ok: false, verified: false, reason: 'unexpected_tab_state', message: '未知的会话标签状态' };
  }

  function handleFocusRequest(rawSid, reqId = '') {
    const sid = normalizeSid(rawSid);
    if (!sid) {
      return Promise.resolve({ ok: false, verified: false, reason: 'invalid_sid', message: '会话编号格式无效' });
    }
    if (latestPromise && latestSid === sid) {
      return latestPromise;
    }
    const mySeq = ++latestSeq;
    latestSid = sid;
    const run = queue.then(async () => {
      try {
        const res = await executeFocus(sid, String(reqId || ''), mySeq);
        log(`zhixu-order focus_bridge: sid=${sid} req=${reqId || '-'} ok=${Boolean(res.ok)} verified=${Boolean(res.verified)} method=${res.method || '-'} reason=${res.reason || '-'}`);
        return res;
      } catch (err) {
        return { ok: false, verified: false, reason: `bridge_error:${err?.message || err}`, message: '跳转执行异常' };
      }
    });
    latestPromise = run;
    queue = run.catch(() => {});
    run.finally(() => {
      if (latestPromise === run) {
        latestPromise = null;
        latestSid = '';
      }
    });
    return run;
  }

  async function handleCommand(msg) {
    if (!msg || typeof msg !== 'object') {
      return { ok: false, reason: 'invalid_payload' };
    }
    const op = String(msg.op || '').trim();
    if (op === 'ping') {
      return { ok: true, pong: true };
    }
    if (op === 'resolve_session') {
      return resolveSession(msg.sid);
    }
    if (op === 'focus_session') {
      return handleFocusRequest(msg.sid, msg.reqId);
    }
    return { ok: false, reason: 'unsupported_op' };
  }

  return { handleCommand, resolveSession, handleFocusRequest };
}

export function startFocusBridge({
  orca,
  store,
  runTabAx,
  reopenClosedChatSession,
  pickTabIndexShortcut,
  execFileAsync,
  socketPath = defaultFocusSocketPath(),
  sleep = defaultSleep,
} = {}) {
  const log = (msg) => orca?.log?.(msg);
  const inactive = { active: false, dispose() {} };
  if (Buffer.byteLength(socketPath, 'utf8') > 100) {
    log('zhixu-order focus bridge disabled: socket path exceeds 100 UTF-8 bytes');
    return inactive;
  }
  let closed = false;
  let ownedInode;
  const activeConnections = new Set();
  const activateOrcaApp = async () => {
    if (!closed && typeof execFileAsync === 'function') {
      await execFileAsync('/usr/bin/open', ['-a', 'Orca'], { timeout: 3000 });
    }
  };
  const controller = createFocusBridgeController({
    reopenClosedChatSession,
    orca,
    store,
    runTabAx: (action, title, args, opts) => closed
      ? Promise.resolve({ ok: false, reason: 'bridge_closed' })
      : runTabAx(action, title, args, { ...opts, beforeRetry: () => !closed && (opts?.beforeRetry?.() ?? true) }),
    pickTabIndexShortcut,
    activateOrcaApp,
    sleep,
    log,
    isClosed: () => closed,
  });

  const sockDir = path.dirname(socketPath);
  // Node unlinks its bind path on close. Publish a separate hard link so
  // closing this listener cannot unlink a replacement at the public path.
  const bindPath = path.join(sockDir, randomBytes(4).toString('hex'));
  if (Buffer.byteLength(bindPath, 'utf8') > 100) {
    log('zhixu-order focus bridge disabled: socket directory path is too long');
    return inactive;
  }
  try {
    fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    const dir = fs.lstatSync(sockDir);
    if (!dir.isDirectory() || (dir.mode & 0o077) || (process.getuid && dir.uid !== process.getuid())) {
      log('zhixu-order focus bridge disabled: runtime directory must be private and owned by the current user');
      return inactive;
    }
  } catch (err) {
    log(`zhixu-order focus bridge directory unavailable: ${err.message}`);
    return inactive;
  }

  const server = net.createServer((conn) => {
    if (closed) { conn.destroy(); return; }
    activeConnections.add(conn);
    conn.once('close', () => activeConnections.delete(conn));
    let buf = '';
    let settled = false;
    const replyAndEnd = (obj) => {
      if (closed || settled) return;
      settled = true;
      conn.end(`${JSON.stringify(obj)}\n`);
    };
    conn.setTimeout(15000, () => replyAndEnd({ ok: false, reason: 'socket_timeout' }));
    conn.on('error', () => {});
    conn.on('data', async (chunk) => {
      if (closed || settled) return;
      buf += chunk.toString('utf8');
      if (Buffer.byteLength(buf, 'utf8') > MAX_LINE_BYTES) {
        replyAndEnd({ ok: false, reason: 'payload_too_large' });
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      conn.pause();
      let parsed;
      try {
        parsed = JSON.parse(buf.slice(0, nl));
      } catch {
        replyAndEnd({ ok: false, reason: 'invalid_json' });
        return;
      }
      try {
        if (closed) return;
        const result = await controller.handleCommand(parsed);
        if (closed) return;
        replyAndEnd(result);
      } catch (err) {
        replyAndEnd({ ok: false, reason: `handler_error:${err?.message || err}` });
      }
    });
  });

  function dispose() {
    if (closed) return;
    closed = true;
    server.close();
    for (const conn of activeConnections) conn.destroy();
    try {
      if (ownedInode !== undefined && fs.lstatSync(socketPath).ino === ownedInode) {
        fs.unlinkSync(socketPath);
      }
    } catch {}
  }

  server.on('error', (err) => {
    log(`zhixu-order focus bridge socket error: ${err.message}`);
    dispose();
  });

  function publishSocket() {
    const inode = fs.lstatSync(bindPath).ino;
    fs.linkSync(bindPath, socketPath);
    if (fs.lstatSync(socketPath).ino !== inode) throw new Error('public socket changed during startup');
    ownedInode = inode;
    log(`zhixu-order focus bridge listening on ${socketPath}`);
  }

  function socketPublishFailed(err) {
    log(`zhixu-order focus bridge could not publish socket: ${err.message}`);
    dispose();
  }

  // A prior worker can leave a socket behind after an abrupt exit. Only
  // replace a socket that refused a connection and still has the same inode.
  function checkExistingSocket() {
    const previous = fs.lstatSync(socketPath);
    if (!previous.isSocket() || (process.getuid && previous.uid !== process.getuid())) {
      socketPublishFailed(new Error('public path is not an owned socket'));
      return;
    }
    const probe = net.createConnection(socketPath);
    activeConnections.add(probe);
    probe.once('close', () => activeConnections.delete(probe));
    probe.setTimeout(500, () => {
      probe.destroy();
      if (!closed) socketPublishFailed(new Error('existing public socket did not respond'));
    });
    probe.once('connect', () => {
      probe.destroy();
      if (!closed) socketPublishFailed(new Error('existing public socket is already listening'));
    });
    probe.once('error', err => {
      if (closed) return;
      try {
        if (err.code === 'ECONNREFUSED') {
          if (fs.lstatSync(socketPath).ino !== previous.ino) throw new Error('existing public socket changed');
          fs.unlinkSync(socketPath);
        } else if (err.code !== 'ENOENT') {
          throw err;
        }
        publishSocket();
      } catch (error) {
        socketPublishFailed(error);
      }
    });
  }

  server.listen(bindPath, () => {
    if (closed) return;
    try {
      fs.chmodSync(bindPath, 0o600);
      try { publishSocket(); }
      catch (err) {
        if (err.code !== 'EEXIST') throw err;
        checkExistingSocket();
      }
    } catch (err) {
      socketPublishFailed(err);
    }
  });

  return {
    get active() { return !closed && ownedInode !== undefined; },
    socketPath,
    server,
    controller,
    dispose,
  };
}
