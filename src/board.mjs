import { engineLabels as labelsForAgent, normalizeAgentId } from './agent_identity.mjs';
import { normalizeStoredReadyNotify, resolveTaskReadyNotify } from './ready_notify.mjs';
import { isOrcaBotSession as isBotSession, isSearchNoiseSession, resolveWorkspaceForCwd, searchIgnorePatterns } from './search.mjs';
import { normalizeWorkspacePath, sameWorkspace } from './workspace_id.mjs';
/**
 * 知序 Orca 插件常驻状态引擎（纯标准库，热路径零子进程）。
 *
 * 职责：
 * 1. 读取并原子锁写当前数据目录的 user.json 及辅助状态文件（与既有知序格式完全互通）；
 * 2. 融合 Orca 原生只读状态库（结构化聊天 + 焦点标签 + 已读确认）、终端实时事件与近 7 天归档历史；
 * 3. 调用 state_machine.mjs 单一「现场 × 接手」状态机与因果水位规则，输出精确分组、排序与差异留痕；
 * 4. 计算下一次精准闹钟时刻（会前 5 分 / 会议起止 / 推迟到期 / 热窗过点 / 日历同步），支撑全事件驱动。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractSessionHintsFromHtmlUrl } from './orca_store.mjs';
import {
  classifyWorkspace,
  parseWorkspaceRules,
  dayStart,
  EVENING_HOUR,
  focusOverride,
  isTodayMorningPatrol,
  isWorkTime,
  parseEtaMinutes,
  RETURN_HOUR,
  sortTasksBySegment,
  todayLead,
} from './order_policy.mjs';
import {
  cleanMd,
  hasWorkingBackground,
  isNoNextStep,
  isUserIntentValid,
  LIVE_PHASE,
  parseLastMessage,
  resolveHandoff,
  resolveLivePhase,
  resolveSessionDecision,
} from './state_machine.mjs';

export {
  cleanMd,
  isNoNextStep,
  isUserIntentValid,
  LIVE_PHASE,
  parseLastMessage,
  resolveHandoff,
  resolveLivePhase,
  resolveSessionDecision,
};

export const HEAT_WINDOW_SEC = { antigravity: 300, codex: 1800, claude: 3600 };
export const COMPACT_THRESHOLD_TOKENS = 300_000;
export const CONTEXT_MAX_TOKENS = 500_000;
export const TWO_WORKDAYS_SEC = 2 * 86400;
export const WAIT_FOLD_DAYS = 7;
export const WAIT_LISTEN_MAX_DAYS = 30;
export const UNSENT_REMIND_HOURS = 24;
export const UNSENT_DEFER_DAYS = 7;
export const ARCHIVE_WINDOW_SEC = 7 * 86400;
export const HISTORY_BROWSE_LIMIT = 100;
export const ARCHIVE_LIMIT = 40;

/**
 * 等待账 2 个工作日口径：按本地自然日跳过周六周日判定是否已满 N 个工作日。
 */
export function hasElapsedWorkdays(sinceSec, nowSec, workdays = 2) {
  const s = Number(sinceSec) || 0;
  const n = Number(nowSec) || 0;
  if (!s || n <= s) return false;
  if (workdays <= 0) return true;
  const d = new Date(s * 1000);
  let left = workdays;
  while (left > 0) {
    d.setDate(d.getDate() + 1);
    const wd = d.getDay();
    if (wd !== 0 && wd !== 6) left -= 1;
  }
  return n * 1000 >= d.getTime();
}

function cardNextDisplay(seg, nextDisplay, summary) {
  if (seg === 'closing' || !isNoNextStep(nextDisplay)) return nextDisplay;
  return (summary && !isNoNextStep(summary) && summary)
    || (seg === 'wait' ? '等待对方回复' : '点开查看会话进展');
}

export function isUnsentWait(w) {
  if (!w || typeof w !== 'object') return false;
  if (w.sent_ts || w.sent_at) return false;
  return Boolean(w.await_mine) || String(w.status || '').toLowerCase() === 'unsent' || w.sent === false;
}

const DEFAULT_COLLAB_CHANNEL = 'collaboration';
const WAIT_CHANNEL_LABELS = new Map([
  [DEFAULT_COLLAB_CHANNEL, '协作消息'],
  ['lark', '飞书'], ['飞书', '飞书'],
  ['wechat', '微信'], ['微信', '微信'],
  ['email', '邮件'], ['mail', '邮件'], ['邮件', '邮件'],
]);

export function normalizeWaitChannel(raw, profile) {
  const channel = String(raw || '').trim().toLowerCase() || DEFAULT_COLLAB_CHANNEL;
  const labels = profile?.channelLabels;
  const configured = Object.hasOwn(labels || {}, channel) && typeof labels[channel] === 'string' ? labels[channel] : '';
  return configured || WAIT_CHANNEL_LABELS.get(channel) || String(raw);
}

export { normalizeWaitChannel as formatWaitChannel };

const NOISE_TITLE_RE = /^(早间打招呼|午间打招呼|晚间打招呼|【定时巡检】)/;

function compilePattern(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) return null;
  try { return new RegExp(pattern, 'i'); } catch { return null; }
}

const TRAIL_MAX_LINES = 2000;

export function createPaths(homeDir = os.homedir(), env = process.env, options = {}) {
  const enableLegacy = options?.enableLegacyLocalIntegration === true;
  const attDir = enableLegacy ? path.join(homeDir, '.claude', 'attention') : path.join(homeDir, '.zhixu');
  const workspaceProfileFile = path.join(attDir, 'workspace_profile.json');
  const profile = enableLegacy ? loadWorkspaceProfile({ workspaceProfileFile }) : null;
  const localTool = (key, envKey) => {
    if (!enableLegacy) return '';
    const value = env[envKey] ?? profile.localTools?.[key];
    return typeof value === 'string' && value.trim() ? path.resolve(homeDir, value.trim()) : '';
  };
  const replyWatchDir = enableLegacy ? (env.REPLY_WATCH_STATE || path.join(homeDir, '.claude', 'state', 'reply_watch')) : '';
  return {
    homeDir,
    attDir,
    legacyIntegrationEnabled: enableLegacy,
    signalsDir: path.join(attDir, 'signals'),
    cacheDir: path.join(attDir, 'cache'),
    trailFile: path.join(attDir, 'cache', 'orca-decision-trail.jsonl'),
    workspaceProfileFile,
    userFile: path.join(attDir, 'user.json'),
    userLock: path.join(attDir, 'user.node.lock'),
    meetingsFile: path.join(attDir, 'meetings.json'),
    seenFile: path.join(attDir, 'orca_seen.json'),
    compactFile: path.join(attDir, 'orca_compact.json'),
    orphanFile: path.join(attDir, 'orca_orphans.json'),
    wokenFile: path.join(attDir, 'orca_woken.json'),
    judgementFile: path.join(attDir, 'judgement.json'),
    orcaDeliveryDir: enableLegacy ? path.join(env.WAITING_DELIVERY_DIR || path.join(homeDir, '.claude', 'state', 'waiting_delivery'), 'orca') : '',
    candidateFile: localTool('candidateFile', 'ZHIXU_CANDIDATE_FILE'),
    calLanding: localTool('calLanding', 'ZHIXU_CAL_LANDING'),
    waitingLedgerPath: enableLegacy ? (env.WAITING_LEDGER_PATH || path.join(homeDir, '.claude', 'state', 'waiting_ledger.jsonl')) : '',
    waitingLedgerTool: localTool('waitingLedgerTool', 'ZHIXU_WAITING_LEDGER_TOOL'),
    replyWatchStatePath: replyWatchDir ? path.join(replyWatchDir, 'waits.json') : '',
    replyWatchHealthPath: replyWatchDir ? path.join(replyWatchDir, 'shadow_health.json') : '',
    replyWatchHeartbeatPath: replyWatchDir ? path.join(replyWatchDir, 'plugin_heartbeat.json') : '',
    replyWatchStopPath: replyWatchDir ? path.join(replyWatchDir, 'plugin_stop_status.json') : '',
    replyWatchTool: localTool('replyWatchTool', 'ZHIXU_REPLY_WATCH_TOOL'),
    devDir: path.join(homeDir, 'dev'),
    meetingsEntry: localTool('meetingsEntry', 'ZHIXU_MEETINGS_ENTRY'),
  };
}

export function readJson(filePath, fallback) {
  if (!filePath) return fallback;
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {}
  return fallback;
}

function loadWaitWatchState(filePath) {
  return readJson(filePath, {}) || {};
}

const WECHAT_STALE_SEC = 180;

const realReadTime = (value, now) => Number.isFinite(value) && value > 0 && value <= now ? value : 0;

export function isWechatWait(wait) {
  return ['wechat', '微信'].includes(String(wait?.channel || '').trim().toLowerCase());
}

export function isOpenWechatWait(wait) {
  return isWechatWait(wait) && (!wait.status || String(wait.status).toLowerCase() === 'open');
}

function readWechatHealth(openWaits, watchState, health, now) {
  const waits = openWaits.filter(isOpenWechatWait);
  const shadowOkAt = realReadTime(health?.last_real_ok_at, now);
  const globalOkAt = shadowOkAt
    || realReadTime(watchState.last_real_ok_at ?? watchState._last_real_ok_at, now);
  const checkedAt = wait => realReadTime(watchState[wait?.wait_id || wait?.id]?.last_real_ok_at, now) || globalOkAt;
  const times = waits.map(checkedAt);
  const oldestWaitOkAt = times.length ? times.reduce((oldest, at) => Math.min(oldest, at)) : 0;
  const oldestOkAt = shadowOkAt ? Math.min(oldestWaitOkAt, shadowOkAt) : oldestWaitOkAt;
  const latestOkAt = times.reduce((latest, at) => Math.max(latest, at), globalOkAt);
  let issue = '';
  let alertLastOkAt = latestOkAt;
  if (waits.length) {
    if (Number(health?.gap_count) > 0) issue = '微信监听异常：检测到消息缺口';
    else if (health?.last_error) issue = '微信监听异常：最近一次核查失败';
    else if (oldestOkAt && now - oldestOkAt > WECHAT_STALE_SEC) {
      issue = '微信监听异常：已超 3 分钟未读通';
      alertLastOkAt = oldestOkAt;
    } else if (!oldestOkAt) {
      issue = '微信监听异常：尚无成功核查记录';
      alertLastOkAt = 0;
    }
  }
  return { checkedAt, alertLastOkAt, issue, nextStaleAt: !issue && oldestOkAt ? oldestOkAt + WECHAT_STALE_SEC : 0 };
}

function waitWatchFields(wait, watchState, wechatHealth, waitUnbound = false) {
  const wechat = isWechatWait(wait);
  const checked = wechat ? wechatHealth.checkedAt(wait) : watchState[wait?.wait_id]?.checked;
  return {
    waitChat: typeof wait?.chat === 'string' ? wait.chat.trim() : '',
    waitCheckedAt: Number.isFinite(checked) && checked > 0 ? checked : 0,
    ...(wechat && wechatHealth.issue ? { waitWatchIssue: wechatHealth.issue } : {}),
    waitUnbound,
  };
}

const UNBOUND_WAIT_NEXT = '未绑定自动监听 · 展开选择最近聊过的群或联系人';

function hasWaitingSummary(parsed) {
  return parsed.headFamily === 'ext' || parsed.tailKind === 'waiting';
}

function workspaceProfileWithSettings(localProfile, pluginSettings) {
  const profile = localProfile && typeof localProfile === 'object' && !Array.isArray(localProfile)
    ? { ...localProfile }
    : {};
  for (const [setting, key] of Object.entries({
    clientWorkspacePrefixes: 'clientPrefixes',
    toolWorkspaceNames: 'toolSubs',
    lifeWorkspaceNames: 'lifeSubs',
  })) {
    const value = pluginSettings?.[setting];
    if (typeof value === 'string') {
      profile[key] = value;
      delete profile[setting];
    }
  }
  return profile;
}

export function loadWorkspaceProfile(paths, pluginSettings = null) {
  const file = paths?.workspaceProfileFile;
  const legacy = readJson(file, {});
  if (paths?.legacyIntegrationEnabled === false && legacy) delete legacy.localTools;
  const searchProfile = file ? readJson(path.join(path.dirname(file), 'workspace-profile.json'), {}) : {};
  return workspaceProfileWithSettings({
    ...legacy, ...Object.fromEntries(['searchIgnorePatterns', 'ignoreTitlePatterns']
      .filter(key => Array.isArray(searchProfile?.[key])).map(key => [key, searchProfile[key]])),
  }, pluginSettings);
}

const selfWriteFingerprints = new Map();

export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
    try {
      const st = fs.statSync(filePath);
      selfWriteFingerprints.set(path.resolve(filePath), {
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        at: Date.now(),
      });
    } catch {}
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
  }
}

/**
 * 判断 fs.watch 收到的变更是否正是本进程刚刚 atomicWriteJson 写出的自激回声：
 * - ino + size + mtimeMs 三者完全一致且在窗口内才判定为回声；
 * - 只要外部进程随后改写了该文件，任一元数据变化即刻失效指纹并放行刷新。
 */
export function isSelfWriteEcho(filePath, maxAgeMs = 3000) {
  const abs = path.resolve(filePath);
  const rec = selfWriteFingerprints.get(abs);
  if (!rec) return false;
  if ((Date.now() - rec.at) > maxAgeMs) {
    selfWriteFingerprints.delete(abs);
    return false;
  }
  try {
    const st = fs.statSync(abs);
    if (st.ino === rec.ino && st.size === rec.size && st.mtimeMs === rec.mtimeMs) {
      return true;
    }
    selfWriteFingerprints.delete(abs);
    return false;
  } catch {
    selfWriteFingerprints.delete(abs);
    return false;
  }
}

export class UserLockBusyError extends Error {
  constructor() {
    super('user_lock_busy');
    this.code = 'user_lock_busy';
  }
}

/**
 * 个人意图文件的跨语言写锁：侧栏（Node）与后台（Python save_user）共用同一把排他锁文件 user.node.lock。
 * 拿不到锁只在锁文件超过 15 秒（持有方已崩）时接管；5 秒内仍被占用就报错交回界面，绝不无锁硬写冲掉对方。
 */
export function withUserLock(paths, mutator, { timeoutMs = 5000 } = {}) {
  fs.mkdirSync(paths.attDir, { recursive: true });
  let fd = null;
  const deadline = Date.now() + timeoutMs;
  while (fd === null) {
    try {
      fd = fs.openSync(paths.userLock, 'wx');
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(paths.userLock);
        if (Date.now() - st.mtimeMs > 15_000) {
          fs.unlinkSync(paths.userLock);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) throw new UserLockBusyError();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    const raw = readJson(paths.userFile, { version: 1 });
    const u = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { version: 1 };
    const result = mutator(u);
    atomicWriteJson(paths.userFile, u);
    return result;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(paths.userLock); } catch {}
    }
  }
}

/**
 * 焦点兜底只认精确标题，或顶栏被视觉截断（以 … / ... 结尾、有效前缀≥ 6 字）且目标标题以该前缀开头；
 * 绝不做子串包含，避免「知序」这类短标题被同区长标题误标已读、误退桌。
 */
export function titleMatchesActiveTab(title, activeTabTitle) {
  const t = String(title || '').trim();
  const a = String(activeTabTitle || '').trim();
  if (!t || !a) return false;
  if (t === a) return true;
  if (a.endsWith('…') || a.endsWith('...')) {
    const trimmed = a.replace(/(…|\.\.\.)\s*$/, '').trim();
    return trimmed.length >= 6 && t.startsWith(trimmed);
  }
  return false;
}

export function waitSessionAliases(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return [];
  const out = new Set([s]);
  const bare = s.replace(/^(orca_|local_|agy:|agy_|codex:|codex_|wb:|claude_)/i, '');
  if (bare) {
    out.add(bare);
    out.add(`orca_${bare}`);
    out.add(`local_${bare}`);
  }
  return Array.from(out);
}

export function loadOrcaDeliveryAcks(paths, nowSec = Date.now() / 1000) {
  const dir = paths?.orcaDeliveryDir;
  const out = {};
  if (!dir || !fs.existsSync(dir)) return out;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.ack.json')) continue;
    const ack = readJson(path.join(dir, name), null);
    if (!ack || ack.success !== true) continue;
    const key = String(ack.session_id || '');
    if (!key.startsWith('orca_')) continue;
    const at = normalizeTs(ack.delivered_at || ack.at, 0);
    if (!at || (nowSec - at) > ARCHIVE_WINDOW_SEC) continue;
    const rid = name.slice(0, -'.ack.json'.length);
    const req = readJson(path.join(dir, `${rid}.request.json`), null);
    if (req && req.action && req.action !== 'deliver') continue;
    const msg = req?.message && typeof req.message === 'object' ? req.message : {};
    const prev = out[key];
    if (!prev || at > prev.at) {
      out[key] = {
        at,
        channel: String(msg.channel || DEFAULT_COLLAB_CHANNEL),
        from: String(msg.sender || msg.from || msg.who || ''),
        requestId: rid,
        source: 'delivery_ack',
      };
    }
  }
  return out;
}

export function loadReplyCheckState(paths, profile = loadWorkspaceProfile(paths)) {
  const dir = paths?.orcaDeliveryDir;
  const unverified = new Set();
  const dueByKey = {};
  if (!dir || !fs.existsSync(dir)) return { unverified, dueByKey };
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { unverified, dueByKey };
  }
  const RULE_SINCE = 1797050048;
  const VALID_CHANNELS = new Set([DEFAULT_COLLAB_CHANNEL, 'lark', 'wechat', 'email', ...Object.keys(profile?.channelLabels || {})]);
  for (const name of names) {
    if (!name.endsWith('.request.json')) continue;
    const rid = name.slice(0, -'.request.json'.length);
    const req = readJson(path.join(dir, name), null);
    if (!req || typeof req !== 'object') continue;
    if (req.action !== 'deliver' && req.action !== 'start') continue;
    const checkAt = Number(req.deadline_check_at) || 0;
    if (!checkAt || checkAt < RULE_SINCE) continue;
    const msg = req.message && typeof req.message === 'object' ? req.message : {};
    if (msg.history_only) continue;
    const ch = String(msg.channel || DEFAULT_COLLAB_CHANNEL);
    if (!VALID_CHANNELS.has(ch)) continue;
    const ack = readJson(path.join(dir, `${rid}.ack.json`), null);
    if (!ack || ack.success !== true) continue;
    const key = String(ack.session_id || req.session_id || '');
    if (!key.startsWith('orca_')) continue;
    const checked = readJson(path.join(dir, `${rid}.deadline.json`), null);
    const validChecked = Boolean(
      checked
      && checked.id === rid
      && (!checked.owner || checked.owner === key)
      && (checked.result === 'none' || (checked.result === 'due' && Number(checked.due) > 0)),
    );
    if (validChecked) {
      if (checked.result === 'due' && Number(checked.due) > 0) {
        if (!dueByKey[key]) dueByKey[key] = [];
        dueByKey[key].push({
          ts: Number(checked.due),
          at: Number(checked.checked_at) || checkAt,
        });
      }
      continue;
    }
    unverified.add(key);
  }
  return { unverified, dueByKey };
}

export function loadUnverifiedReplies(paths) {
  return loadReplyCheckState(paths).unverified;
}

export function loadModelDueMap(paths) {
  const raw = readJson(paths?.judgementFile, null);
  const items = raw?.items && typeof raw.items === 'object' ? raw.items : {};
  const out = {};
  for (const [k, v] of Object.entries(items)) {
    if (!v || typeof v !== 'object') continue;
    const due = v['时限'];
    if (typeof due === 'string' && due.trim()) {
      out[k] = { text: due.trim(), at: Number(v.judgedAt) || 0 };
    }
  }
  return out;
}

export function formatStaticStartClock(tsSec) {
  const sec = Number(tsSec) || 0;
  if (!sec) return '进行中';
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return '进行中';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())} 起`;
}

/**
 * 截止前 24 小时自动把「等别人回 / 稍后再说」拉回「等我」：
 * - 若放进去时距离截止 > 24 小时：进入 24 小时窗时拉回；
 * - 若放进去时已经处于 24 小时内（12-16 用户拍板）：放行到截止那一刻再拉回，不把刚手动移走的立刻拽回。
 */
export function shouldPullForDeadline24h(dueTs, movedAtSec, nowSec) {
  if (typeof dueTs !== 'number' || !Number.isFinite(dueTs) || dueTs <= 0) return false;
  const wakeAt = (movedAtSec > 0 && (dueTs - movedAtSec) <= 24 * 3600)
    ? dueTs
    : (dueTs - 24 * 3600);
  return nowSec >= wakeAt;
}

/**
 * 顶栏直接点 × / Cmd+W 关闭普通标签页时的智能完结联动（2026-12-24 用户拍板）：
 * - 普通会话：认作主动完结，自动补齐完结记录（清置顶/重点/截止、计入今日完成数、零额度）；
 * - 等别人回、稍后再说、知序自关，以及系统或新建标签保留原状态。
 */
function ignoredTitleSet(profile) {
  return new Set(Array.isArray(profile?.ignoredTitles) ? profile.ignoredTitles : []);
}

export function computeManualCloseSettlements(prevOpenBySid, currentLiveIds, user, ownClosedSids, nowSec, profile = {}) {
  const ignoredTitles = ignoredTitleSet(profile);
  if (!prevOpenBySid || prevOpenBySid.size === 0) return [];
  const doneMap = user?.['完成'] && typeof user['完成'] === 'object' ? user['完成'] : {};
  const out = [];
  for (const [sid, prev] of prevOpenBySid.entries()) {
    if (!sid || sid.startsWith('term-') || currentLiveIds.has(sid)) continue;
    const key = `orca_${sid}`;
    const ownExp = ownClosedSids?.get?.(sid) || ownClosedSids?.get?.(key) || 0;
    if (ownExp > nowSec * 1000) continue;
    if (!prev || !prev.title || prev.title === '未命名会话' || ignoredTitles.has(prev.title) || prev.title === 'Home') continue;
    if (prev.isBlank) continue;
    if (prev.createdAtSec && (nowSec - prev.createdAtSec) < 20) continue;
    // 收到过回信但仍有等待没结：关标签只收起，不能连没答的一起结清。
    if (prev.seg === 'wait' || prev.seg === 'defer' || prev.replyWithOpenWaits) continue;
    const doneRec = doneMap[key];
    if (doneRec && (Number(doneRec.at) || 0) >= (prev.updatedAt || 0) - 5) continue;
    out.push({
      id: key,
      sessionId: sid,
      nativeId: prev.nativeId || '',
      title: prev.title,
      ws: prev.ws || '',
      workspaceId: prev.workspaceId || '',
      engine: prev.engine || '',
      watermark: prev.watermark || null,
    });
  }
  return out;
}

/**
 * 找出 user.json["放一放"]、["转等别人回"]、等待账、回信唤醒与持久投递回执中标签已关闭且未被后续完结覆盖的 Orca 会话编号，
 * 供 worker 按 ID 直查 agent_session_records，避免受近 7 天 / 40 条历史窗口淘汰。
 */
export function collectClosedTrackedOrcaSessionIds(paths, liveSessionIds = new Set(), activeWorkers) {
  const user = readJson(paths.userFile, {});
  const deferMap = user?.['放一放'] && typeof user['放一放'] === 'object' ? user['放一放'] : {};
  const waitMap = user?.['转等别人回'] && typeof user['转等别人回'] === 'object' ? user['转等别人回'] : {};
  const doneMap = user?.['完成'] && typeof user['完成'] === 'object' ? user['完成'] : {};
  const liveSet = liveSessionIds instanceof Set ? liveSessionIds : new Set(liveSessionIds || []);
  const out = new Set();
  const pulled = user?.['捞回'] || {};
  for (const mapObj of [deferMap, waitMap, pulled]) {
    for (const [key, rec] of Object.entries(mapObj)) {
      if (mapObj === pulled && !rec?.closedTab) continue;
      if (!key.startsWith('orca_') || !rec || typeof rec !== 'object') continue;
      const sid = key.slice(5);
      if (!sid || sid.startsWith('term-') || liveSet.has(sid) || liveSet.has(key)) continue;
      const doneRec = doneMap[key];
      if (doneRec && typeof doneRec === 'object' && (Number(doneRec.at) || 0) >= (Number(rec.at) || 0)) {
        continue;
      }
      out.add(sid);
    }
  }
  const openWaits = loadOpenWaits(paths.waitingLedgerPath);
  for (const w of openWaits) {
    const key = String(w?.session_id || w?.session_key || '');
    if (!key.startsWith('orca_')) continue;
    const sid = key.slice(5);
    if (!sid || sid.startsWith('term-') || liveSet.has(sid) || liveSet.has(key)) continue;
    const doneRec = doneMap[key];
    const wTs = normalizeTs(w.sent_ts || w.created_at || w.registered_at || w.at, 0);
    if (doneRec && typeof doneRec === 'object' && (Number(doneRec.at) || 0) >= wTs) {
      continue;
    }
    out.add(sid);
  }
  const nowSecLocal = Math.floor(Date.now() / 1000);
  // 近期完结可能不在「最近关闭」的容量窗口内，仍须查证工作者是否已经被本人接管。
  for (const [key, rec] of Object.entries(doneMap)) {
    if (!key.startsWith('orca_')) continue;
    const sid = key.slice(5);
    const at = Number(rec?.at) || 0;
    if (at && nowSecLocal - at <= ARCHIVE_WINDOW_SEC
        && Object.hasOwn(activeWorkers?.workersBySessionId || {}, sid.toLowerCase())
        && !liveSet.has(sid) && !liveSet.has(key)) out.add(sid);
  }
  const wokenMap = readJson(paths.wokenFile, {});
  const ackWoken = loadOrcaDeliveryAcks(paths, nowSecLocal);
  for (const srcMap of [wokenMap, ackWoken]) {
    if (!srcMap || typeof srcMap !== 'object') continue;
    for (const [key, rec] of Object.entries(srcMap)) {
      if (!key.startsWith('orca_') || !rec || typeof rec !== 'object') continue;
      const sid = key.slice(5);
      if (!sid || sid.startsWith('term-') || liveSet.has(sid) || liveSet.has(key)) continue;
      const wAt = Number(rec.at) || 0;
      if (!wAt || (nowSecLocal - wAt) > ARCHIVE_WINDOW_SEC) continue;
      const doneRec = doneMap[key];
      if (doneRec && typeof doneRec === 'object' && (Number(doneRec.at) || 0) >= wAt) continue;
      out.add(sid);
    }
  }
  // 仍有效的已核实回信硬截止或本人手钉硬截止：不受 7 天窗口限制，直到完结或撤销
  const dueMapLocal = user?.['截止'] && typeof user['截止'] === 'object' ? user['截止'] : {};
  const dueCancelLocal = user?.['截止撤销'] && typeof user['截止撤销'] === 'object' ? user['截止撤销'] : {};
  const replyDueLocal = loadReplyCheckState(paths).dueByKey;
  for (const key of new Set([...Object.keys(dueMapLocal), ...Object.keys(replyDueLocal)])) {
    if (!key.startsWith('orca_')) continue;
    const sid = key.slice(5);
    if (!sid || sid.startsWith('term-') || liveSet.has(sid) || liveSet.has(key)) continue;
    const cancelAt = Number(dueCancelLocal?.[key]?.at) || 0;
    const uDueAt = (dueMapLocal[key] && typeof dueMapLocal[key] === 'object' && (Number(dueMapLocal[key].at) || 0) > cancelAt)
      ? Number(dueMapLocal[key].at) : 0;
    const rList = Array.isArray(replyDueLocal[key]) ? replyDueLocal[key] : [];
    const rDueAt = rList.reduce((mx, rd) => ((Number(rd?.at) || 0) > cancelAt ? Math.max(mx, Number(rd.at) || 0) : mx), 0);
    const latestDueAt = Math.max(uDueAt, rDueAt);
    if (!latestDueAt) continue;
    const doneRec = doneMap[key];
    if (doneRec && typeof doneRec === 'object' && (Number(doneRec.at) || 0) >= latestDueAt) continue;
    out.add(sid);
  }
  return Array.from(out);
}

export function collectDeferredOrcaSessionIds(paths, liveSessionIds = new Set()) {
  return collectClosedTrackedOrcaSessionIds(paths, liveSessionIds);
}

function orchestrationWorkerMeta(sessionInfo, workersBySid, workersByPane) {
  const sid = String(sessionInfo?.orcaSessionId || sessionInfo?.sessionId || '').toLowerCase();
  const bySid = workersBySid?.[sid];
  if (bySid && Object.hasOwn(workersBySid, sid)) return bySid;
  for (const id of [sessionInfo?.paneKey, sessionInfo?.tabId, sessionInfo?.terminalId]) {
    const pane = String(id || '').trim();
    if (!pane || !workersByPane) continue;
    // agent-session:<uuid> 的前缀是类型名，不能把其他 UUID 一并认成工作者。
    const prefix = pane.startsWith('agent-session:') ? '' : pane.split(':')[0];
    for (const key of [pane, prefix]) {
      if (key && Object.hasOwn(workersByPane, key)) return workersByPane[key];
    }
  }
  return null;
}

export function isExcludedOrchestrationWorker(sessionInfo, {
  workersBySid, workersByPane, hasPendingCard = false, hasExplicitUserHold = false,
} = {}) {
  const worker = orchestrationWorkerMeta(sessionInfo, workersBySid, workersByPane);
  if (!worker || hasPendingCard || hasExplicitUserHold) return false;
  const submitted = Number(sessionInfo.lastDirectUserSubmitAtSec);
  return !(submitted > 0 && submitted >= (Number(worker.latestDispatchAtSec) || 0) - 2);
}

function nativeStateOf(ag) {
  return String(ag.nativeState ?? (ag.source === 'orca_db' ? '' : ag.state || '')).toLowerCase();
}

function nativeAsk(ag) {
  return ['blocked', 'waiting', 'permission'].includes(nativeStateOf(ag));
}

export function orchestrationWorkerFilter(activeWorkers, user, { allowPendingCards = true } = {}) {
  const workersBySid = activeWorkers?.workersBySessionId;
  const workersByPane = activeWorkers?.workersByPaneKey;
  return (sessionInfo) => {
    const worker = orchestrationWorkerMeta(sessionInfo, workersBySid, workersByPane);
    if (!worker) return false;
    const sid = sessionInfo.orcaSessionId || sessionInfo.sessionId;
    const key = `orca_${sid}`;
    const dispatchAt = Number(worker.latestDispatchAtSec) || 0;
    const hasExplicitUserHold = ['Orca置顶', '放一放', '转等别人回'].some((field) => {
      const at = normalizeTs(user?.[field]?.[key]?.at, 0);
      return at > 0 && at >= dispatchAt - 2;
    });
    const hasPendingCard = allowPendingCards && nativeAsk(sessionInfo);
    return isExcludedOrchestrationWorker(sessionInfo, { workersBySid, workersByPane, hasPendingCard, hasExplicitUserHold });
  };
}

export function isBlankUntitledSession(ag, { hasPendingCard = false, holds = [], waits = [] } = {}) {
  if (!ag || typeof ag !== 'object') return false;
  const title = String(ag.title || '').trim();
  if (title && title !== '未命名会话') return false;
  if (hasPendingCard) return false;
  const stateRaw = nativeStateOf(ag);
  if (['working', 'blocked', 'waiting', 'permission'].includes(stateRaw)) return false;
  if (Number(ag.totalTokens || 0) > 0) return false;
  if (Number(ag.lastSubmitAtSec || 0) > 0) return false;
  if (String(ag.lastAssistantMessage || '').trim().length > 0) return false;
  if (Array.isArray(holds) && holds.length > 0) return false;
  if (Array.isArray(waits) && waits.length > 0) return false;
  return true;
}

export function loadOpenWaits(waitingLedgerPath) {
  if (!waitingLedgerPath || !fs.existsSync(waitingLedgerPath)) return [];
  const byId = new Map();
  try {
    const lines = fs.readFileSync(waitingLedgerPath, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const wid = String(row?.wait_id || row?.id || '');
      if (!wid) continue;
      const status = String(row?.status || '').toLowerCase();
      if (['resolved', 'closed', 'cancelled'].includes(status) || row?.resolved_at) {
        byId.delete(wid);
      } else {
        byId.set(wid, { ...(byId.get(wid) || {}), ...row });
      }
    }
  } catch {
    return [];
  }
  return Array.from(byId.values());
}

/**
 * 读取客户端生命周期钩子写出的最新信号（只读权限卡 / 中断 / 报错 / 后台任务）。
 */
export function loadStopSignals(signalsDir) {
  const byId = new Map();
  if (!signalsDir || !fs.existsSync(signalsDir)) return byId;
  try {
    const names = fs.readdirSync(signalsDir);
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const isPerm = name.startsWith('perm-');
      const stem = (isPerm ? name.slice(5) : name).slice(0, -5);
      const dash = stem.indexOf('-');
      if (dash <= 0) continue;
      const sid = stem.slice(dash + 1);
      if (!sid) continue;
      const row = readJson(path.join(signalsDir, name), null);
      if (!row || typeof row !== 'object') continue;
      const prev = byId.get(sid);
      // permission 信号优先级高于一般 stop 信号；同类保留更新的
      if (!prev || isPerm || ((Number(row.at) || 0) > (Number(prev.at) || 0) && prev.kind !== 'permission')) {
        byId.set(sid, row);
      }
    }
  } catch {}
  return byId;
}

export function parseDueTs(dueText, nowSec = Date.now() / 1000) {
  if (!dueText) return null;
  const m = /^(?:(\d{4})-)?(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?$/.exec(String(dueText).trim());
  if (!m) return null;
  const now = new Date(nowSec * 1000);
  const explicitYear = m[1] ? Number(m[1]) : null;
  const mo = Number(m[2]);
  const dy = Number(m[3]);
  const hh = m[4] ? Number(m[4]) : 23;
  const mm = m[5] ? Number(m[5]) : 59;
  const yr = explicitYear ?? now.getFullYear();
  let dt = new Date(yr, mo - 1, dy, hh, mm, 0, 0);
  if (Number.isNaN(dt.getTime()) || dt.getFullYear() !== yr || dt.getMonth() !== mo - 1 || dt.getDate() !== dy) return null;
  if (explicitYear === null && (now.getTime() - dt.getTime()) / 86400_000 > 180) {
    dt = new Date(yr + 1, mo - 1, dy, hh, mm, 0, 0);
  }
  return dt.getTime() / 1000;
}

function resolveTaskDue(
  key,
  nativeId,
  parsedDueText,
  dueMap,
  dueCancel,
  modelDueMap,
  replyDueMap,
  nextBoundaries,
  nowSec,
  parsedDueAt = 0,
) {
  let dueTs = null;
  let dueTextRaw = '';
  const dueRec = dueMap?.[key];
  const cancelAt = Number(dueCancel?.[key]?.at) || 0;
  const replyDues = Array.isArray(replyDueMap?.[key]) ? replyDueMap[key] : [];
  const modelDue = modelDueMap?.[key] || (nativeId ? (modelDueMap?.[`agy:${nativeId}`] || modelDueMap?.[`codex:${nativeId}`]) : null);
  let boundaryDues = [];
  if (dueRec && typeof dueRec === 'object' && (Number(dueRec.at) || 0) > cancelAt) {
    dueTs = dueRec.ts ?? null;
    dueTextRaw = String(dueRec.text || '');
    if (typeof dueTs === 'number' && Number.isFinite(dueTs)) boundaryDues.push(dueTs);
  } else {
    // 非本人手工钉死时，汇总所有未被取消的有效截止候选（回信核对 / 末行明确截止 / 判断器口头截止）：
    // 1. 未过期的早截止绝不被晚截止覆盖（宁早不晚）；
    // 2. 若旧截止已过期（c.ts <= nowSec），且在其过点后又核对/写出了新的更晚截止（other.at >= c.ts && other.ts > c.ts），
    //    说明已过期的旧值已被后续改期取代，淘汰旧值并采用新截止排期提醒。
    const candidates = [];
    for (const rd of replyDues) {
      const rdAt = Number(rd?.at) || 0;
      if (rd && typeof rd.ts === 'number' && Number.isFinite(rd.ts) && rd.ts > 0 && rdAt > cancelAt) {
        candidates.push({ ts: rd.ts, text: '', at: rdAt, source: 'reply' });
      }
    }
    const parsedTurnAt = Number(parsedDueAt) || 0;
    if (parsedDueText && (!cancelAt || parsedTurnAt > cancelAt)) {
      const parsedTs = parseDueTs(parsedDueText, nowSec);
      if (typeof parsedTs === 'number' && Number.isFinite(parsedTs)) {
        candidates.push({ ts: parsedTs, text: parsedDueText, at: parsedTurnAt, source: 'parsed' });
      } else {
        dueTextRaw = parsedDueText;
      }
    }
    const modelAt = Number(modelDue?.at) || 0;
    if (modelDue && modelAt > cancelAt) {
      const mTs = parseDueTs(modelDue.text, nowSec);
      if (typeof mTs === 'number' && Number.isFinite(mTs)) {
        candidates.push({ ts: mTs, text: modelDue.text, at: modelAt, source: 'model' });
      } else if (!dueTextRaw) {
        dueTextRaw = modelDue.text;
      }
    }
    const activeCandidates = candidates.filter((c) => {
      // 仅允许高权威的新回信／末行截止淘汰「已过期」的后台判断器旧值；绝不允许后台判断器淘汰已核实截止
      if (c.ts > nowSec || c.source !== 'model') return true;
      return !candidates.some((other) => (
        other.source !== 'model'
        && other.ts > c.ts
        && other.at >= c.ts
      ));
    });
    if (activeCandidates.length > 0) {
      activeCandidates.sort((a, b) => a.ts - b.ts);
      dueTs = activeCandidates[0].ts;
      dueTextRaw = activeCandidates[0].text;
      boundaryDues = activeCandidates.map((c) => c.ts);
    }
  }
  const [dueLabel, dueUrgent] = fmtDue(dueTs, dueTextRaw, nowSec);
  if (Array.isArray(nextBoundaries)) {
    for (const bTs of boundaryDues) {
      if (typeof bTs === 'number' && Number.isFinite(bTs) && bTs > nowSec) {
        if (bTs - 24 * 3600 > nowSec) nextBoundaries.push(bTs - 24 * 3600 + 1);
        nextBoundaries.push(bTs + 1);
      }
    }
  }
  return { dueTs, dueLabel, dueUrgent };
}

function resolveTaskStar(user, key, ov, title, convAtSec, dueUrgent, nowSec) {
  const starOv = focusOverride(ov, nowSec);
  if (starOv) return starOv === '是';
  const cancelled = user?.['早会稿取消重点'];
  const patrolCancelled = cancelled?.['当天'] === dayStart(nowSec) && Boolean(cancelled[key]);
  const patrolStar = !patrolCancelled && isTodayMorningPatrol(title, convAtSec, nowSec);
  return Boolean(patrolStar || (dueUrgent && ov['损失'] !== '一般'));
}

function closingProtectionReason(pinned, star) {
  return pinned ? '已置顶，留在等我' : (star ? '星标重点，留在等我' : '');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatWakeAt(raw, nowSec = Date.now() / 1000) {
  if (raw == null || raw === 0 || raw === '0') return '';
  const s = String(raw).trim();
  if (!s) return '';
  if (/^\d{9,13}$/.test(s)) {
    const ms = s.length > 10 ? Number(s) : Number(s) * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      const nowYear = new Date(nowSec * 1000).getFullYear();
      const base = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      return d.getFullYear() === nowYear ? base : `${d.getFullYear()}-${base}`;
    }
  }
  return s;
}

export const IDEA_CATEGORIES = ['修复', '周报', '演示', '维护', '沟通', '随记'];

const CN_DIGIT_MAP = {
  '零': 0, '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4,
  '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
};

function cnWordToDigits(word) {
  if (!word.includes('十')) {
    return [...word].map((c) => CN_DIGIT_MAP[c]).join('');
  }
  if (word === '十') return '10';
  const m = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/.exec(word);
  if (!m) return word;
  const tens = m[1] ? CN_DIGIT_MAP[m[1]] : 1;
  const ones = m[2] ? CN_DIGIT_MAP[m[2]] : 0;
  return String(tens * 10 + ones);
}

function formatFullWakeLabel(tsSec) {
  const d = new Date(tsSec * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function parseIdeaWakeAt(raw, nowSec = Date.now() / 1000) {
  const refSec = Number(nowSec) || (Date.now() / 1000);
  if (raw === null || raw === undefined || raw === 0 || raw === '0') {
    return { ok: true, ts: 0, label: '' };
  }
  if (typeof raw === 'string' && !raw.trim()) {
    return { ok: true, ts: 0, label: '' };
  }

  const finalize = (sec) => {
    if (!Number.isFinite(sec) || sec <= 0) return { ok: false, reason: 'invalid' };
    const ts = Math.trunc(sec);
    if (ts <= Math.trunc(refSec)) return { ok: false, reason: 'past' };
    return { ok: true, ts, label: formatFullWakeLabel(ts) };
  };

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return { ok: false, reason: 'invalid' };
    const sec = raw > 1e11 ? Math.trunc(raw / 1000) : Math.trunc(raw);
    if (sec < 1e8) return { ok: false, reason: 'invalid' };
    return finalize(sec);
  }

  const trimmed = String(raw)
    .trim()
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/：/g, ':');

  if (/^\d{9,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    const sec = trimmed.length > 10 ? Math.trunc(num / 1000) : Math.trunc(num);
    return finalize(sec);
  }

  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i.test(trimmed)) {
    const normIso = trimmed.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    const ms = Date.parse(normIso);
    if (Number.isNaN(ms)) return { ok: false, reason: 'invalid' };
    return finalize(Math.trunc(ms / 1000));
  }

  const stdMatch = /^(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (stdMatch) {
    const explicitYear = stdMatch[1] ? Number(stdMatch[1]) : null;
    const mo = Number(stdMatch[2]);
    const dy = Number(stdMatch[3]);
    const hh = Number(stdMatch[4]);
    const mm = Number(stdMatch[5]);
    const ss = Number(stdMatch[6] || 0);
    if (hh > 23 || mm > 59 || ss > 59) return { ok: false, reason: 'invalid' };
    const nowDt = new Date(refSec * 1000);
    const yr = explicitYear ?? nowDt.getFullYear();
    let dt = new Date(yr, mo - 1, dy, hh, mm, ss, 0);
    if (Number.isNaN(dt.getTime()) || dt.getFullYear() !== yr || dt.getMonth() !== mo - 1 || dt.getDate() !== dy) {
      return { ok: false, reason: 'invalid' };
    }
    if (explicitYear === null && (nowDt.getTime() - dt.getTime()) / 86400_000 > 180) {
      dt = new Date(yr + 1, mo - 1, dy, hh, mm, ss, 0);
      if (dt.getMonth() !== mo - 1 || dt.getDate() !== dy) return { ok: false, reason: 'invalid' };
    }
    return finalize(Math.trunc(dt.getTime() / 1000));
  }

  let norm = trimmed
    .replace(/半个?小时后/g, '30分钟后')
    .replace(/一刻钟后/g, '15分钟后')
    .replace(/两/g, '二')
    .replace(/[零〇一二三四五六七八九十]+/g, cnWordToDigits)
    .replace(/(\d+)\s*个半小时后/g, (_, n) => `${Number(n) * 60 + 30}分钟后`)
    .replace(/个小时/g, '小时')
    .replace(/个分钟/g, '分钟')
    .replace(/([点时])\s*一刻/g, '$115分')
    .replace(/([点时])\s*三刻/g, '$145分');

  const relMatch = /^([1-9]\d{0,4})\s*(分钟|分|小时|天)后$/.exec(norm.trim());
  if (relMatch) {
    const unitSec = { '分钟': 60, '分': 60, '小时': 3600, '天': 86400 }[relMatch[2]];
    return finalize(Math.trunc(refSec) + Number(relMatch[1]) * unitSec);
  }

  norm = norm
    .replace(/明早/g, '明天早上')
    .replace(/明晚/g, '明天晚上')
    .replace(/今早/g, '今天早上')
    .replace(/今晚/g, '今天晚上')
    .trim();

  let rest = norm;
  let dayKind = 'none';
  let dayOffset = 0;
  let explicitYear = null;
  let mo = 0;
  let dy = 0;

  const relDayMatch = /^(大后天|后天|明天|今天|昨天|前天)\s*/.exec(rest);
  if (relDayMatch) {
    dayKind = 'rel';
    dayOffset = { '前天': -2, '昨天': -1, '今天': 0, '明天': 1, '后天': 2, '大后天': 3 }[relDayMatch[1]];
    rest = rest.slice(relDayMatch[0].length);
  } else {
    const cnDateMatch = /^(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*(?:日|号)\s*/.exec(rest);
    if (cnDateMatch) {
      dayKind = 'ymd';
      explicitYear = cnDateMatch[1] ? Number(cnDateMatch[1]) : null;
      mo = Number(cnDateMatch[2]);
      dy = Number(cnDateMatch[3]);
      rest = rest.slice(cnDateMatch[0].length);
    } else {
      const dashDateMatch = /^(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})(?:\s+|(?=[凌早清上中下傍晚夜]))/.exec(rest);
      if (dashDateMatch) {
        dayKind = 'ymd';
        explicitYear = dashDateMatch[1] ? Number(dashDateMatch[1]) : null;
        mo = Number(dashDateMatch[2]);
        dy = Number(dashDateMatch[3]);
        rest = rest.slice(dashDateMatch[0].length);
      }
    }
  }

  let period = '';
  const periodMatch = /^(凌晨|早上|清晨|上午|中午|下午|傍晚|晚上|夜里|夜间)\s*/.exec(rest);
  if (periodMatch) {
    period = periodMatch[1];
    rest = rest.slice(periodMatch[0].length);
  }

  rest = rest.trim();
  let hh = -1;
  let mm = 0;
  const halfMatch = /^(\d{1,2})\s*(?:点|时)\s*半$/.exec(rest);
  const ptMatch = !halfMatch && /^(\d{1,2})\s*(?:点|时)(?:\s*(\d{1,2})\s*分?)?$/.exec(rest);
  const colonMatch = !halfMatch && !ptMatch && /^(\d{1,2})\s*:\s*(\d{2})$/.exec(rest);
  if (halfMatch) {
    hh = Number(halfMatch[1]);
    mm = 30;
  } else if (ptMatch) {
    hh = Number(ptMatch[1]);
    mm = Number(ptMatch[2] || 0);
  } else if (colonMatch) {
    hh = Number(colonMatch[1]);
    mm = Number(colonMatch[2]);
  } else {
    return { ok: false, reason: 'invalid' };
  }

  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return { ok: false, reason: 'invalid' };

  let addDayFromMidnight = 0;
  if (period === '凌晨') {
    if (hh === 12) hh = 0;
    else if (hh > 6) return { ok: false, reason: 'invalid' };
  } else if (period === '早上' || period === '清晨' || period === '上午') {
    if (hh < 1 || hh > 12) return { ok: false, reason: 'invalid' };
  } else if (period === '中午') {
    if (hh >= 1 && hh <= 3) hh += 12;
    else if (hh < 11 || hh > 14) return { ok: false, reason: 'invalid' };
  } else if (period === '下午' || period === '傍晚') {
    if (hh >= 1 && hh <= 11) hh += 12;
    else if (hh < 12 || hh > 19) return { ok: false, reason: 'invalid' };
  } else if (period === '晚上' || period === '夜里' || period === '夜间') {
    if (hh >= 1 && hh <= 11) hh += 12;
    else if (hh === 12) {
      hh = 0;
      addDayFromMidnight = 1;
    } else if (hh < 18 || hh > 23) {
      return { ok: false, reason: 'invalid' };
    }
  }

  const nowDt = new Date(refSec * 1000);
  if (dayKind === 'ymd') {
    const yr = explicitYear ?? nowDt.getFullYear();
    let dt = new Date(yr, mo - 1, dy, hh, mm, 0, 0);
    if (Number.isNaN(dt.getTime()) || dt.getFullYear() !== yr || dt.getMonth() !== mo - 1 || dt.getDate() !== dy) {
      return { ok: false, reason: 'invalid' };
    }
    if (addDayFromMidnight) dt.setDate(dt.getDate() + addDayFromMidnight);
    if (explicitYear === null && (nowDt.getTime() - dt.getTime()) / 86400_000 > 180) {
      dt = new Date(yr + 1, mo - 1, dy, hh, mm, 0, 0);
      if (dt.getMonth() !== mo - 1 || dt.getDate() !== dy) return { ok: false, reason: 'invalid' };
      if (addDayFromMidnight) dt.setDate(dt.getDate() + addDayFromMidnight);
    }
    return finalize(Math.trunc(dt.getTime() / 1000));
  }
  if (dayKind === 'rel') {
    const dt = new Date(nowDt.getFullYear(), nowDt.getMonth(), nowDt.getDate() + dayOffset + addDayFromMidnight, hh, mm, 0, 0);
    return finalize(Math.trunc(dt.getTime() / 1000));
  }
  const dt = new Date(nowDt.getFullYear(), nowDt.getMonth(), nowDt.getDate() + addDayFromMidnight, hh, mm, 0, 0);
  if (dt.getTime() <= refSec * 1000) {
    dt.setDate(dt.getDate() + 1);
  }
  return finalize(Math.trunc(dt.getTime() / 1000));
}

function configuredIdeaPath(item, devDir) {
  if (typeof item?.path === 'string' && path.isAbsolute(item.path)) return path.resolve(item.path);
  if (typeof item?.relPath === 'string' && !path.isAbsolute(item.relPath)) {
    return path.resolve(devDir, item.relPath);
  }
  return '';
}

function presetIdeaFolders(devDir, profile) {
  const folders = Array.isArray(profile?.ideaFolders) ? profile.ideaFolders : [];
  return [
    ...folders.flatMap(item => {
      const name = typeof item?.name === 'string' ? item.name.trim() : '';
      const folder = configuredIdeaPath(item, devDir);
      return name && folder ? [{ name, path: folder }] : [];
    }),
    ...(fs.existsSync(devDir) ? [{ name: 'dev', path: devDir }] : []),
  ];
}

const IDEA_NESTED_WORKTREE = /\/(?:\.claude|\.orca)\/worktrees(?=\/|$)/;
const IDEA_REPO_WORKTREE = /\/(?:\.worktrees|\.codex-worktrees|\.codex\/worktrees|\.gemini\/antigravity\/worktrees|orca\/workspaces)(?:\/([^/]+))?(?=\/|$)/;
const IDEA_AUTOLAND = /\/\.claude\/air-autoland(?:\/([^/]+))?(?=\/|$)/;

function isIdeaPathWithin(target, folder) {
  return Boolean(folder && (target === folder || target.startsWith(folder === '/' ? folder : folder + '/')));
}

function isEphemeralIdeaPath(folderPath, devDir, homeDir) {
  return folderPath === homeDir
    || [IDEA_NESTED_WORKTREE, IDEA_REPO_WORKTREE, IDEA_AUTOLAND].some(pattern => pattern.test(folderPath))
    || (!isIdeaPathWithin(folderPath, devDir) && /^\/(?:private\/)?tmp(?:\/|$)/.test(folderPath));
}

export function buildIdeaWorkspaces(workspaces = [], paths, profile = loadWorkspaceProfile(paths), projects = []) {
  const homeDir = paths?.homeDir || os.homedir();
  const devDir = paths?.devDir || path.join(homeDir, 'dev');
  const hasProjects = Array.isArray(projects) && projects.length > 0;
  const hiddenProjectPaths = new Set(hasProjects
    ? projects.filter(proj => proj?.hidden === true).map(proj => normalizeWorkspacePath(proj.path))
    : []);
  const out = [];
  const seenPaths = new Set();
  const seenNames = new Set();

  const add = (cleanPath, name) => {
    if (!cleanPath || seenPaths.has(cleanPath) || isEphemeralIdeaPath(cleanPath, devDir, homeDir)) return;
    if (seenNames.has(name)) name = shortWsName(cleanPath, devDir, name);
    const shortName = name;
    for (let i = 2; seenNames.has(name); i++) name = `${shortName} (${i})`;
    seenPaths.add(cleanPath);
    seenNames.add(name);
    out.push({ name, path: cleanPath });
  };

  for (const item of presetIdeaFolders(devDir, profile)) {
    const cleanPath = normalizeWorkspacePath(item.path);
    if (cleanPath !== devDir && hiddenProjectPaths.has(cleanPath)) continue;
    add(cleanPath, item.name);
  }

  const candidates = hasProjects ? projects : (Array.isArray(workspaces) ? workspaces : []);
  for (const item of candidates) {
    if (!item || item.hidden === true) continue;
    if (hasProjects ? item.hostId && item.hostId !== 'local' : item.isMainWorktree === false) continue;
    const cleanPath = hasProjects ? normalizeWorkspacePath(item.path) : normalizeWorkspacePath(item.id, item.path);
    add(cleanPath, String(item.name || '').trim() || path.basename(cleanPath) || 'dev');
  }
  return out;
}

export function snapToIdeaProjectFolder(rawPath, projectFolders = [], devDir = '') {
  const raw = String(rawPath || '').trim();
  const target = raw.replace(/\/+$/, '') || (raw.startsWith('/') ? '/' : '');
  if (!target || !Array.isArray(projectFolders) || !projectFolders.length) return target;
  const root = String(devDir || '').replace(/\/+$/, '');
  const projects = projectFolders.map(item => ({
    path: normalizeWorkspacePath(item?.path),
    name: String(item?.name || '').toLowerCase(),
  })).filter(item => item.path).sort((a, b) => b.path.length - a.path.length);
  const ancestor = candidate => projects.find(item => isIdeaPathWithin(candidate, item.path))?.path;
  const markers = [IDEA_NESTED_WORKTREE, IDEA_REPO_WORKTREE, IDEA_AUTOLAND];
  const worktree = markers.map(pattern => pattern.exec(target)).filter(Boolean).sort((a, b) => a.index - b.index)[0];
  if (!worktree) return ancestor(target) || target;

  const [marker, repo] = worktree;
  if (repo && IDEA_AUTOLAND.test(marker)) {
    const slug = repo.toLowerCase();
    const project = projects.find(item => {
      if (item.path === root || !isIdeaPathWithin(item.path, root)) return false;
      const prefix = 'dev-' + item.path.slice(root.length + 1).replace(/[^a-z0-9._-]/gi, '-').toLowerCase();
      return slug === prefix || slug.startsWith(prefix + '-');
    });
    if (project) return project.path;
  } else if (repo) {
    const name = repo.toLowerCase();
    const matches = projects.filter(item => item.path !== root
      && (path.basename(item.path).toLowerCase() === name || item.name === name));
    if (matches.length === 1) return matches[0].path;
  }
  return ancestor(target.slice(0, worktree.index))
    || projects.find(item => item.path === root)?.path
    || target;
}

export function inferIdeaFolder(note, paths, profile = loadWorkspaceProfile(paths), projectFolders = null) {
  const homeDir = paths?.homeDir || os.homedir();
  const devDir = paths?.devDir || path.join(homeDir, 'dev');
  const presets = presetIdeaFolders(devDir, profile);
  const snap = candidate => snapToIdeaProjectFolder(candidate, projectFolders, devDir);
  const rawFolder = String(note?.folder || '').trim();
  if (rawFolder) {
    const byShort = [...(projectFolders || []), ...presets].find(p => p.name.toLowerCase() === rawFolder.toLowerCase());
    if (byShort) return snap(byShort.path);
    if (rawFolder.startsWith('~/')) {
      return snap(path.resolve(homeDir, rawFolder.slice(2)));
    }
    if (rawFolder === '~') return snap(homeDir);
    if (path.isAbsolute(rawFolder)) {
      return snap(path.resolve(rawFolder));
    }
    return snap(path.resolve(devDir, rawFolder));
  }

  const text = `${note?.title || note?.text || ''}\n${note?.context || ''}\n${note?.quote || ''}`;
  const rules = Array.isArray(profile?.ideaRules) ? profile.ideaRules : [];
  for (const rule of rules) {
    const pattern = compilePattern(rule?.pattern);
    if (!pattern?.test(text)) continue;
    const folder = configuredIdeaPath(rule, devDir);
    if (folder) return snap(folder);
  }
  return devDir.replace(/\/+$/, '');
}

function matchCategoryInText(text) {
  if (!text) return '';
  if (/周报|月报|weekly[-_ ]?report/i.test(text)) return '周报';
  if (/修复|修\s*bug|\bbug\b|报错|异常|故障|止血|高危|缺陷|崩溃|起不来|排障|排查/i.test(text)) return '修复';
  if (/演示|\bdemo\b|宣讲|试讲|分享会|给团队讲|路演/i.test(text)) return '演示';
  if (/删旧|清理|重构|维护|升级|迁移|复盘|瘦身|整理说明|删除旧/i.test(text)) return '维护';
  if (/沟通|确认|问一下|找.{1,8}(?:问|确认|对齐|要)|移交|交给|发给|回信|回复|对齐报价|早鸟价|约.{0,6}时间/i.test(text)) return '沟通';
  return '';
}

export function inferIdeaCategory(note) {
  const saved = String(note?.category || '').trim();
  if (IDEA_CATEGORIES.includes(saved)) return saved;
  const titleHit = matchCategoryInText(String(note?.title || note?.text || ''));
  if (titleHit) return titleHit;
  const bodyHit = matchCategoryInText(`${note?.context || ''}\n${note?.quote || ''}`);
  if (bodyHit) return bodyHit;
  return '随记';
}

function ideaWsShortName(folderPath, devDir, workspaceOptions) {
  const clean = String(folderPath || '').replace(/\/+$/, '');
  const cleanDev = String(devDir || '').replace(/\/+$/, '');
  if (!clean || clean === cleanDev) return 'dev';
  const hit = Array.isArray(workspaceOptions)
    ? workspaceOptions.find((w) => w.path === clean)
    : null;
  if (hit) return hit.name;
  return path.basename(clean) || 'dev';
}

export function parseIdeaDeadlineTs(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (typeof raw === 'number' || /^\d{9,13}$/.test(s)) {
    const value = Number(raw);
    const sec = value > 1e11 ? value / 1000 : value;
    return sec > 0 && sec <= 8.64e12 ? Math.trunc(sec) : 0;
  }
  // 只接受完整日期，防止 Date.parse 把不存在的日期自动顺延到下个月。
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ]((?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?))?$/i.exec(s);
  if (!match) return 0;
  const [, date, time = '18:00'] = match;
  const day = new Date(date);
  if (!Number.isFinite(day.getTime()) || !day.toISOString().startsWith(date)) return 0;
  const ms = Date.parse(date + 'T' + time);
  return ms > 0 ? Math.trunc(ms / 1000) : 0;
}

export function formatIdeaDeadline(dueTs, nowSec = Date.now() / 1000) {
  if (!Number.isFinite(dueTs) || dueTs <= 0) return '';
  const [label] = fmtDue(dueTs, '', nowSec);
  return dueTs <= nowSec ? '已超期 · ' + label : label + ' 截止';
}

function resolveStoredIdeaWakeTs(n, nowSec) {
  const raw = n?.wakeAt ?? n?.at ?? '';
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e11 ? Math.trunc(raw / 1000) : Math.trunc(raw);
  }
  const s = String(raw || '').trim();
  if (!s || s === '0') return 0;
  if (/^\d{9,13}$/.test(s)) {
    const num = Number(s);
    return s.length > 10 ? Math.trunc(num / 1000) : Math.trunc(num);
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/i.test(s)) {
    const ms = Date.parse(s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    return Number.isNaN(ms) ? 0 : Math.trunc(ms / 1000);
  }
  if (/^(?:\d{4}-)?\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}$/.test(s)) {
    const ts = parseDueTs(s, nowSec);
    return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? Math.trunc(ts) : 0;
  }
  return 0;
}

function inferIdeaSourceLabel(n) {
  const src = String(n?.source || '').trim();
  const frm = String(n?.from || '').trim();
  const srcTitle = String(n?.sourceTitle || '').trim();
  if (src === 'morning' || src === 'standup' || /早报|早会/.test(`${src} ${frm} ${srcTitle}`)) {
    return '来自早报';
  }
  if (src === 'manual' || src === 'orca-zhixu' || frm === 'manual') {
    return '手动记录';
  }
  if (
    src === 'chat'
    || src === 'session'
    || frm === 'session'
    || /^(orca_|local_|codex:|agy:|wb:)/i.test(frm)
    || /^(orca_|local_|codex:|agy:|wb:)/i.test(src)
  ) {
    return '来自会话';
  }
  return '手动记录';
}

export function fmtDue(ts, rawText = '', nowSec = Date.now() / 1000) {
  if (ts == null && !rawText) return [null, false];
  if (ts == null) return [rawText, rawText.includes('今天')];
  const now = new Date(nowSec * 1000);
  const dt = new Date(ts * 1000);
  const urgent = (ts - nowSec) <= 24 * 3600;
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (sameDay(dt, now)) return [`今天 ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`, true];
  if (sameDay(dt, tomorrow)) return [`明天 ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`, urgent];
  return [`${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())} ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`, urgent];
}

export function meetingKey(ev) {
  const raw = `${Math.trunc(Number(ev?.start) || 0)}|${ev?.title || ''}`;
  return crypto.createHash('sha1').update(raw, 'utf8').digest('hex').slice(0, 12);
}

export function loadMeetings(paths, user, nowSec = Date.now() / 1000) {
  const raw = readJson(paths.meetingsFile, { events: [] });
  const events = Array.isArray(raw?.events) ? raw.events : [];
  const fetchedAt = Number(raw?.at) || 0;
  const hiddenMap = user?.['日程隐藏'] && typeof user['日程隐藏'] === 'object' ? user['日程隐藏'] : {};
  const nowDt = new Date(nowSec * 1000);
  const todayEnd = new Date(nowDt.getFullYear(), nowDt.getMonth(), nowDt.getDate(), 23, 59, 59).getTime() / 1000;

  const out = [];
  let hiddenCnt = 0;
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const start = Number(ev.start) || 0;
    const end = Number(ev.end) || (start + 1800);
    if (end < nowSec || start > todayEnd + 86400) continue;
    const k = meetingKey(ev);
    const isHidden = Object.prototype.hasOwnProperty.call(hiddenMap, k);
    if (isHidden) hiddenCnt += 1;
    const inMin = Math.floor((start - nowSec) / 60);
    const stDt = new Date(start * 1000);
    const enDt = new Date(end * 1000);
    let timeStr = `${pad2(stDt.getHours())}:${pad2(stDt.getMinutes())}–${pad2(enDt.getHours())}:${pad2(enDt.getMinutes())}`;
    if (stDt.getDate() !== nowDt.getDate() || stDt.getMonth() !== nowDt.getMonth()) {
      timeStr = `明天 ${timeStr}`;
    }
    out.push({
      id: k,
      title: String(ev.title || '未命名会议'),
      time: timeStr,
      start,
      end,
      inMin,
      link: String(ev.url || ev.loc || ''),
      cal: String(ev.cal || ''),
      hidden: isHidden,
    });
  }
  out.sort((a, b) => a.start - b.start);
  return { meetings: out, hiddenCnt, fetchedAt };
}

export function loadCandidates(paths) {
  const data = readJson(paths.candidateFile, []);
  const items = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
  const out = [];
  for (const row of items) {
    if (!row || typeof row !== 'object') continue;
    if (['go', 'skip', 'done', 'accepted', 'rejected'].includes(row.status)) continue;
    const fallbackId = crypto.createHash('sha1').update(JSON.stringify(row), 'utf8').digest('hex').slice(0, 10);
    out.push({
      id: String(row.id || row.key || fallbackId),
      title: String(row.title || row.summary || '待确认会议'),
      time: String(row.time || row.start_text || row.start || ''),
      source: String(row.source || row.from || '群聊 / 纪要识别'),
    });
  }
  return out;
}

export function shortWsName(pathStr, devDir, fallback = 'dev') {
  if (!pathStr) return fallback;
  const p = String(pathStr).replace(/\/+$/, '');
  const prefix = String(devDir || '').replace(/\/+$/, '');
  if (p === prefix) return 'dev';
  if (prefix && p.startsWith(`${prefix}/`)) {
    const rel = p.slice(prefix.length + 1);
    const parts = rel.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
  }
  return path.basename(p) || fallback;
}

export function computeUntil(label, nowSec = Date.now() / 1000) {
  const now = new Date(nowSec * 1000);
  if (label === '今晚 18:00') {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 18, 0, 0, 0);
    if (dt.getTime() <= now.getTime()) dt.setDate(dt.getDate() + 1);
    return dt.getTime() / 1000;
  }
  if (label === '明早 07:00') {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 7, 0, 0, 0);
    return dt.getTime() / 1000;
  }
  if (label === '下周一 07:00') {
    const day = now.getDay(); // 0=Sun..6=Sat
    const days = ((8 - day) % 7) || 7;
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 7, 0, 0, 0);
    return dt.getTime() / 1000;
  }
  return 0.0;
}

function normalizeTs(raw, fallbackSec) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw / 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const s = raw.trim();
    if (/^\d{9,13}$/.test(s)) {
      const num = Number(s);
      return s.length > 10 ? num / 1000 : num;
    }
    const parsed = Date.parse(s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    if (Number.isFinite(parsed) && parsed > 0) return parsed / 1000;
  }
  return fallbackSec;
}

function draftSentThisTurn(sentWaits, unsent, turnConvAtSec) {
  const sentByUserSec = sentWaits.reduce((latest, wait) => (
    wait.await_mine ? Math.max(latest, normalizeTs(wait.sent_ts, 0)) : latest
  ), 0);
  return sentByUserSec > 0 && !unsent && turnConvAtSec <= sentByUserSec + 60;
}

/** 这封回信本人是否已经处理：看过处理结果、又发过话，或之后移组、完结。 */
function isReplyHandled(replyAt, info, seenRec, userRecs = []) {
  if ((Number(info?.lastDirectUserSubmitAtSec) || 0) > replyAt) return true;
  if (seenRec && !seenRec.unseen && (Number(seenRec.turnAt) || 0) > replyAt) return true;
  return userRecs.some((rec) => (Number(rec?.at) || 0) > replyAt);
}

/** 同事回信已由会话处理完、本人还没处理：即使还有别的事在等，也先交回本人。 */
function hasUnreadColleagueReply(info, seenRec, userRecs = []) {
  const replyAt = Number(info?.lastColleagueReplyAtSec) || 0;
  return replyAt > 0 && (Number(info.lastTurnSettledAtSec) || 0) > replyAt
    && !isReplyHandled(replyAt, info, seenRec, userRecs);
}

/** 已停下，或只挂着没到点的定时，都不算还在干活。 */
function isSettledPhase(phase, holds) {
  return phase === LIVE_PHASE.QUIET || (phase === LIVE_PHASE.HELD && !hasWorkingBackground(holds));
}

function extractPathFromWsId(wsId, wsById) {
  return normalizeWorkspacePath(wsId, wsById?.get?.(wsId)?.path);
}

function workspaceMatches(wsId, wsObj, focusedWorkspace, activeWorktreeId, activePath = '') {
  if (!wsId) return false;
  const fId = focusedWorkspace?.workspaceId;
  return sameWorkspace(wsId, activeWorktreeId, null, wsObj?.path, activePath)
    || sameWorkspace(wsId, fId) || sameWorkspace(wsObj?.id, fId);
}

function extractSessionIdFromTabId(tabId) {
  const s = String(tabId || '').trim();
  if (!s) return '';
  if (s.startsWith('structured-agent-session-')) {
    return s.slice('structured-agent-session-'.length).split(':')[0] || '';
  }
  if (s.startsWith('agent-session:')) {
    return s.slice('agent-session:'.length).split(':')[0] || '';
  }
  return '';
}

function resolveSessionIdFromTabId(tabId, sessionIdByTabId) {
  const direct = extractSessionIdFromTabId(tabId);
  if (direct) return direct;
  const s = String(tabId || '').trim();
  if (!s || !sessionIdByTabId) return '';
  return sessionIdByTabId.get(s) || sessionIdByTabId.get(s.split(':')[0]) || '';
}

/**
 * 仅在会话状态分类变化时写一行留痕（只记类别，不记正文与标题），方便事后溯源。
 */
export function recordDecisionTrail(trailPath, prevFingerprints, tasks, nowSec, extraEvents = []) {
  if (!trailPath) return 0;
  const lines = [];
  const liveKeys = new Set();
  for (const t of tasks || []) {
    liveKeys.add(t.id);
    const row = {
      key: t.id,
      seg: t.seg,
      phase: t.phase,
      zap: Boolean(t.zap),
      reason: t.phaseReason || '',
      focused: Boolean(t.isExactTab),
      source: t.source || 'unknown',
    };
    const fp = JSON.stringify(row);
    if (prevFingerprints.get(t.id) !== fp) {
      prevFingerprints.set(t.id, fp);
      lines.push(JSON.stringify({ ...row, at: Math.trunc(nowSec) }));
    }
  }
  for (const k of prevFingerprints.keys()) {
    if (!liveKeys.has(k)) prevFingerprints.delete(k);
  }
  for (const ev of extraEvents || []) {
    if (ev && typeof ev === 'object') {
      lines.push(JSON.stringify({ ...ev, at: Math.trunc(nowSec) }));
    }
  }
  if (!lines.length) return 0;
  try {
    fs.mkdirSync(path.dirname(trailPath), { recursive: true });
    fs.appendFileSync(trailPath, `${lines.join('\n')}\n`, 'utf8');
    const st = fs.statSync(trailPath);
    if (st.size > TRAIL_MAX_LINES * 320) {
      const kept = fs.readFileSync(trailPath, 'utf8').split('\n').filter(Boolean).slice(-TRAIL_MAX_LINES);
      fs.writeFileSync(trailPath, `${kept.join('\n')}\n`, 'utf8');
    }
  } catch {
    return 0;
  }
  return lines.length;
}

export function findHtmlSessionByUuid(sessions, uuid) {
  const sameId = (value) => String(value || '').toLowerCase() === uuid.toLowerCase();
  const direct = sessions.find((session) => sameId(session.orcaSessionId || session.sessionId));
  if (direct) return direct;
  const matches = sessions.filter((session) => [session.nativeId, ...(session.nativeIds || [])].some(sameId));
  return matches.length === 1 ? matches[0] : null;
}

function linkHtmlSession(tasks, archivedByKey, browserUrl, lookup) {
  const url = browserUrl || lookup?.url || '';
  const hints = extractSessionHintsFromHtmlUrl(url);
  if (url && !hints) return null;
  if (lookup?.url && lookup.url !== url) lookup = null;
  const exact = hints?.kind === 'exact_uuid' ? findHtmlSessionByUuid(tasks, hints.uuid) : null;
  const task = exact || (lookup?.sessionId && tasks.find((item) => item.sessionId === lookup.sessionId));
  const matchKind = exact ? hints.kind : lookup?.matchKind || hints?.kind || '';
  if (task) {
    const { id, sessionId, nativeId, title, workspaceId, wsPath, agent, engine, tabId, tabClosed, seg } = task;
    return { id, sessionId, nativeId, title, workspaceId, wsPath, agent, engine, tabId,
      tabClosed: Boolean(tabClosed), archived: false, seg, matchKind, url };
  }
  if (!lookup?.sessionId) return null;
  const archived = archivedByKey.get('orca_' + lookup.sessionId);
  if (!lookup.archived && !archived) return null;
  return {
    id: 'orca_' + lookup.sessionId,
    sessionId: lookup.sessionId,
    nativeId: lookup.nativeId || '',
    title: archived?.title || lookup.title || '未命名会话',
    workspaceId: archived?.workspaceId || lookup.workspaceId || '',
    wsPath: archived?.wsPath || lookup.wsPath || '',
    agent: archived?.agent || lookup.agent || '',
    engine: archived?.engine || lookup.engine || '',
    tabId: '',
    tabClosed: true,
    archived: true,
    seg: 'archived',
    matchKind,
    url,
  };
}

export function userReadyNotifyPref(user, id) {
  const mode = normalizeStoredReadyNotify(user?.ready_notify_mode?.[id]);
  const legacy = user?.notify_on_ready;
  return mode === 'default' && legacy && Object.hasOwn(legacy, id) && legacy[id] ? 'strong' : mode;
}

export function buildSnapshot(paths, payload = {}, nowSec = Date.now() / 1000) {
  const engineLabels = (agent) => labelsForAgent(agent, payload.agentDisplayNames);
  const profile = payload.workspaceProfile == null
    ? loadWorkspaceProfile(paths, payload.pluginSettings)
    : workspaceProfileWithSettings(payload.workspaceProfile, payload.pluginSettings);
  const workspaceRules = parseWorkspaceRules(profile);
  const ignoredTitles = ignoredTitleSet(profile);
  const extraNoisePatterns = Array.isArray(profile.noiseTitlePatterns)
    ? profile.noiseTitlePatterns.map(compilePattern).filter(Boolean)
    : [];
  const isNoiseTitle = title => NOISE_TITLE_RE.test(title) || extraNoisePatterns.some(re => re.test(title));
  const user = readJson(paths.userFile, { version: 1 });
  const seenMap = readJson(paths.seenFile, {});
  const compactMap = readJson(paths.compactFile, {});
  const orphanMap = readJson(paths.orphanFile, {});
  let stopSignals = payload.stopSignals instanceof Map ? payload.stopSignals : null;

  const doneMap = user?.['完成'] && typeof user['完成'] === 'object' ? user['完成'] : {};
  const deferMap = user?.['放一放'] && typeof user['放一放'] === 'object' ? user['放一放'] : {};
  const dueMap = user?.['截止'] && typeof user['截止'] === 'object' ? user['截止'] : {};
  const dueCancel = user?.['截止撤销'] && typeof user['截止撤销'] === 'object' ? user['截止撤销'] : {};
  const overrideMap = user?.['覆盖'] && typeof user['覆盖'] === 'object' ? user['覆盖'] : {};
  const manualWait = user?.['转等别人回'] && typeof user['转等别人回'] === 'object' ? user['转等别人回'] : {};
  const pullBackMap = user?.['捞回'] && typeof user['捞回'] === 'object' ? user['捞回'] : {};
  const pinnedMap = user?.['Orca置顶'] && typeof user['Orca置顶'] === 'object' ? user['Orca置顶'] : {};
  const modelDueMap = loadModelDueMap(paths);
  const replyCheckState = loadReplyCheckState(paths, profile);
  const unverifiedReplies = replyCheckState.unverified;
  const replyDueMap = replyCheckState.dueByKey;
  const deliveryAckWoken = loadOrcaDeliveryAcks(paths, nowSec);

  const watchState = loadWaitWatchState(paths.replyWatchStatePath);
  const openWaits = loadOpenWaits(paths.waitingLedgerPath);
  const wechatHealth = readWechatHealth(openWaits, watchState, readJson(paths.replyWatchHealthPath, null), nowSec);
  const waitsByKey = new Map();
  for (const w of openWaits) {
    const sk = String(w.session_id || w.session_key || '');
    if (!sk) continue;
    for (const alias of waitSessionAliases(sk)) {
      if (!waitsByKey.has(alias)) waitsByKey.set(alias, []);
      waitsByKey.get(alias).push(w);
    }
  }

  // 同一条等待账可能以 Orca 编号或原生编号登记。
  const waitsForSession = (key, nativeId) => Array.from(new Set(
    [...waitSessionAliases(key), ...waitSessionAliases(nativeId)]
      .flatMap((alias) => waitsByKey.get(alias) || []),
  ));

  // 汇总与某会话关联的未卡住定时唤醒念头（note-add --at，来源字段为 from，兼容旧字段）
  const noteWakesByKey = new Map();
  const rawNotes = Array.isArray(user?.['念头']) ? user['念头'] : [];
  for (const n of rawNotes) {
    if (!n || typeof n !== 'object' || n.done || n.deleted) continue;
    if (n.stuck) continue;
    const queuedAt = Number(n.queuedAt) || 0;
    if (queuedAt > 0 && (nowSec - queuedAt) >= 6 * 3600) continue;
    const sk = String(n.from || n.session_id || n.session_key || n.source_session || '').trim();
    const wakeVal = n.wakeAt ?? n.at ?? '';
    const hasWake = typeof wakeVal === 'number' ? wakeVal > 0 : Boolean(String(wakeVal).trim());
    if (sk && hasWake) {
      if (!noteWakesByKey.has(sk)) noteWakesByKey.set(sk, []);
      noteWakesByKey.get(sk).push('定时唤醒');
      if (sk.startsWith('orca_')) {
        const bare = sk.slice(5);
        if (!noteWakesByKey.has(bare)) noteWakesByKey.set(bare, []);
        noteWakesByKey.get(bare).push('定时唤醒');
      }
    }
  }

  const statuses = payload.liveStatusBySid;
  const withNative = ag => {
    if (!ag || ag.kind === 'terminal') return ag;
    const sid = ag.orcaSessionId || ag.sessionId;
    const status = statuses instanceof Map ? statuses.get(sid) : statuses?.[sid];
    if (!status) return ag;
    return {
      ...ag, nativeState: status.state ?? status.nativeState ?? '',
      mainAgentState: status.mainAgentState, mainAgentOutcome: status.mainAgentOutcome,
      nativeStateStartedAtSec: status.startedAtSec ?? status.nativeStateStartedAtSec,
      hasLiveChildren: status.hasLiveChildren,
    };
  };
  const liveAgents = Array.isArray(payload.liveAgents) ? payload.liveAgents.map(withNative) : [];
  const historySessions = Array.isArray(payload.historySessions) ? payload.historySessions : [];
  const recentClosedChats = Array.isArray(payload.recentClosedChats) ? payload.recentClosedChats.map(withNative) : [];
  const deferredClosedChats = Array.isArray(payload.deferredClosedChats) ? payload.deferredClosedChats.map(withNative) : [];
  const backgroundChats = Array.isArray(payload.backgroundChats) ? payload.backgroundChats.map(withNative) : [];
  const recentSearchHits = Array.isArray(payload.recentSearchHits) ? payload.recentSearchHits : [];
  const workspaces = Array.isArray(payload.workspaces) ? payload.workspaces : [];
  const focusedWorkspace = payload.focusedWorkspace || {};
  const profileFocus = payload.profileFocus && typeof payload.profileFocus === 'object' ? payload.profileFocus : {};
  const activeWorktreeId = String(payload.activeWorktreeId || profileFocus.activeWorktreeId || '');
  const activeTabTitle = String(payload.activeTabTitle || '');
  const activeWorkers = payload.activeWorkers && typeof payload.activeWorkers === 'object' ? payload.activeWorkers : {};
  const excludeWorker = orchestrationWorkerFilter(activeWorkers, user);
  const sessionEvidence = new Map();
  for (const info of [
    ...recentSearchHits.map((hit) => hit?.structuredSession), ...recentClosedChats,
    ...deferredClosedChats, ...backgroundChats, ...liveAgents,
  ]) {
    const sid = String(info?.orcaSessionId || info?.sessionId || '').toLowerCase();
    if (!sid) continue;
    const previous = sessionEvidence.get(sid);
    sessionEvidence.set(sid, { ...previous, ...info, lastDirectUserSubmitAtSec: Math.max(
      Number(previous?.lastDirectUserSubmitAtSec) || 0, Number(info.lastDirectUserSubmitAtSec) || 0,
    ) });
  }
  const excludeWorkerBySid = (sid) => excludeWorker(sessionEvidence.get(sid.toLowerCase()) || { sessionId: sid });
  const activeWorkersBySid = activeWorkers.bySessionId && typeof activeWorkers.bySessionId === 'object' ? activeWorkers.bySessionId : {};
  const activeWorkersByPane = activeWorkers.byPaneKey && typeof activeWorkers.byPaneKey === 'object' ? activeWorkers.byPaneKey : {};
  const sourceHealth = payload.sourceHealth && typeof payload.sourceHealth === 'object'
    ? payload.sourceHealth
    : { mode: 'native', degraded: false, reason: '' };

  const wsById = new Map();
  const wsByPath = new Map();
  for (const w of workspaces) {
    if (w && typeof w === 'object' && w.id) {
      wsById.set(String(w.id), w);
      if (w.path) wsByPath.set(String(w.path).replace(/\/+$/, ''), w);
    }
  }
  const historyBySid = new Map();
  const isOrcaBotSession = session => isBotSession(session,
    extractPathFromWsId(session?.worktreeId || session?.workspaceId || '', wsById));
  for (const h of historySessions) {
    if (h && typeof h === 'object' && h.sessionId) historyBySid.set(String(h.sessionId), h);
  }

  // 计算 Orca 真实激活标签页对应的会话编号：
  // 同时按 workspaceId 与规范化目录路径对齐（兼容 workspace.readContext 返回 wt2:... 而本地库用 repoId::/path 的差异）
  const activePath = extractPathFromWsId(activeWorktreeId, wsById);
  const profilePath = extractPathFromWsId(profileFocus.activeWorktreeId, wsById);
  const sameAsProfileWs = Boolean(
    profileFocus.activeWorktreeId && (
      !activeWorktreeId
      || sameWorkspace(profileFocus.activeWorktreeId, activeWorktreeId, null, profilePath, activePath)
    )
  );
  const sessionIdByTabId = new Map();
  for (const ag of liveAgents) {
    if (!ag || typeof ag !== 'object') continue;
    const sid = String(ag.orcaSessionId || ag.sessionId || '').trim();
    if (!sid) continue;
    const tid = String(ag.tabId || '').trim();
    if (tid) sessionIdByTabId.set(tid, sid);
    const pk = String(ag.paneKey || '').trim();
    if (pk && !sessionIdByTabId.has(pk)) sessionIdByTabId.set(pk, sid);
  }

  let exactActiveSessionId = '';
  if (sameAsProfileWs) {
    exactActiveSessionId = String(profileFocus.focusedSessionId || '')
      || resolveSessionIdFromTabId(profileFocus.activeTabId, sessionIdByTabId);
  }
  if (!exactActiveSessionId && activeWorktreeId && profileFocus.activeTabByWorktree?.[activeWorktreeId]) {
    exactActiveSessionId = resolveSessionIdFromTabId(profileFocus.activeTabByWorktree[activeWorktreeId], sessionIdByTabId);
  }
  if (!exactActiveSessionId && activePath && profileFocus.activeTabByWorktree) {
    for (const [k, tabId] of Object.entries(profileFocus.activeTabByWorktree)) {
      if (extractPathFromWsId(k, wsById) === activePath) {
        exactActiveSessionId = resolveSessionIdFromTabId(tabId, sessionIdByTabId);
        if (exactActiveSessionId) break;
      }
    }
  }
  // 若 Orca 明确指示当前激活的是非聊天标签（如终端、浏览器、编辑器），绝不回退错指同工作区里的另一条聊天；
  // 但若 profile-state.db 仍残留刚刚关闭的聊天 tabId（双库差半拍），绝不误判为非聊天标签导致底栏与焦点闪跳
  const closedTabIdSet = new Set(Array.isArray(payload.recentlyClosedTabIds) ? payload.recentlyClosedTabIds : []);
  const closedSidSet = new Set(Array.isArray(payload.recentlyClosedSessionIds) ? payload.recentlyClosedSessionIds : []);
  const activeTabType = sameAsProfileWs ? String(profileFocus.activeTabType || '') : '';
  const activeTabIsStaleClosedChat = Boolean(
    profileFocus.activeTabId
    && (!activeTabType || activeTabType === 'agent-session')
    && (
      closedTabIdSet.has(String(profileFocus.activeTabId))
      || (profileFocus.focusedSessionId && closedSidSet.has(String(profileFocus.focusedSessionId)))
    )
  );
  const nonChatActiveTab = Boolean(
    profileFocus.ok && sameAsProfileWs && !activeTabIsStaleClosedChat && (
      (activeTabType && activeTabType !== 'agent-session')
      || (profileFocus.activeTabId && !exactActiveSessionId)
    )
  );
  // 若 profileFocus 已给出精确选中会话，且尚未拿到 activeWorktreeId，补回它
  const resolvedActivePath = activePath || profilePath;
  const ackBySid = profileFocus.acknowledgedBySessionId && typeof profileFocus.acknowledgedBySessionId === 'object'
    ? profileFocus.acknowledgedBySessionId
    : {};
  const ackByPanePrefix = profileFocus.acknowledgedByPanePrefix && typeof profileFocus.acknowledgedByPanePrefix === 'object'
    ? profileFocus.acknowledgedByPanePrefix
    : {};

  const searchByStructSid = new Map();
  for (const hit of recentSearchHits) {
    const structSid = String(hit?.structuredSession?.sessionId || '');
    if (structSid && !searchByStructSid.has(structSid)) searchByStructSid.set(structSid, hit);
  }

  const tasks = [];
  const liveKeys = new Set();
  const liveAliasKeys = new Set();
  const liveByKey = new Map();
  const nextBoundaries = [];

  for (const ag of liveAgents) {
    if (!ag || typeof ag !== 'object') continue;
    const sid = String(ag.orcaSessionId || ag.sessionId || '');
    if (!sid) continue;
    const title = String(ag.title || ag.workspace || '未命名会话').trim();
    const stateRaw = nativeStateOf(ag);
    const pendingCards = Array.isArray(ag.pendingCards) ? ag.pendingCards : [];
    const hasPendingCard = nativeAsk(ag);
    if (excludeWorkerBySid(sid)) {
      payload.onOpenTabExcluded?.(sid, 'worker');
      continue;
    }


    // 系统页平时不混进主待办，仍保留待处理的审批或提问。
    const wsId = String(ag.worktreeId || ag.workspaceId || '');
    const isSystemTab = ignoredTitles.has(title) || (title === 'Home' && wsId.includes('folder:'));
    if (!hasPendingCard && (isSystemTab || isOrcaBotSession(ag))) {
      payload.onOpenTabExcluded?.(sid, 'system');
      continue;
    }

    const key = `orca_${sid}`;
    liveKeys.add(key);
    for (const al of waitSessionAliases(key)) liveAliasKeys.add(al);
    if (ag.nativeId) {
      for (const al of waitSessionAliases(String(ag.nativeId))) liveAliasKeys.add(al);
    }

    const [engineLabel, engineShort, agentNorm] = engineLabels(ag.agent);
    const wsPathFromId = extractPathFromWsId(wsId, wsById);
    const wsObj = wsById.get(wsId) || (wsPathFromId ? wsByPath.get(wsPathFromId) : null) || {};
    const wsPath = String(wsObj.path || ag.cwd || wsPathFromId || '');
    const wsName = shortWsName(wsPath, paths.devDir, String(ag.repo || ag.workspace || 'dev'));
    const officialWsId = String(wsObj.id || wsId);
    const wsMeta = classifyWorkspace(wsPath, wsName, paths.devDir, workspaceRules, wsObj.project);

    const lastTurnAtSec = Number(ag.lastTurnAtSec) || 0;
    const lastTurnSettledAtSec = Number(ag.lastTurnSettledAtSec) || 0;
    const lastSubmitAtSec = Number(ag.lastSubmitAtSec) || 0;
    const lastActivityAtSec = Number(ag.lastActivityAtSec) || 0;
    const fallbackUpdatedSec = normalizeTs(ag.updatedAt, nowSec);
    // 对话真实活跃时刻：优先用回合/提交时刻，不用易被元数据刷新污染的 record.updatedAt
    const turnConvAtSec = Math.max(lastTurnAtSec, lastSubmitAtSec, lastTurnSettledAtSec) || lastActivityAtSec;
    const convAtSec = Math.max(lastTurnAtSec, lastSubmitAtSec) || lastActivityAtSec || fallbackUpdatedSec;
    const lastSequence = Number(ag.effectiveSequence ?? ag.lastSequence) || 0;

    liveByKey.set(key, { key, sessionId: sid, title, ws: wsName, workspaceId: officialWsId, agent: agentNorm, engine: engineLabel, updatedAt: convAtSec });

    const nativeId = String(ag.nativeId || '');
    const structured = ag.source === 'orca_db' || ag.kind === 'chat';
    if (!structured) stopSignals ??= loadStopSignals(paths.signalsDir);
    const stopSignal = structured ? null : stopSignals.get(sid) || (nativeId ? stopSignals.get(nativeId) : null) || null;
    const holds = [...(Array.isArray(ag.holds) ? ag.holds : [])];
    // 外部停止记录只适用于终端。回退不会撤销已经写出的记录。
    if (stopSignal && Array.isArray(stopSignal.tasks) && (Number(stopSignal.at) || 0) >= convAtSec - 2) {
      const finishedIds = new Set(Array.isArray(ag.finishedTaskIds) ? ag.finishedTaskIds : []);
      const aliveSigTasks = stopSignal.tasks.filter((t) => {
        if (!t || typeof t !== 'object') return false;
        if (t.id && finishedIds.has(String(t.id))) return false;
        return !['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled'].includes(String(t.status || '').toLowerCase());
      });
      if (aliveSigTasks.length > 0 && !holds.includes('后台任务')) holds.push('后台任务');
    }
    const extraWakes = noteWakesByKey.get(key) || noteWakesByKey.get(sid) || [];
    for (const w of extraWakes) {
      if (!holds.includes(w)) holds.push(w);
    }

    // Orca 原生编排工作者：只要名下还有在跑的 supervised worker，算后台正有东西干活
    const workerInfo = activeWorkersBySid[sid]
      || (ag.paneKey ? activeWorkersByPane[String(ag.paneKey)] : null)
      || (ag.terminalId ? activeWorkersByPane[String(ag.terminalId)] : null)
      || null;
    const activeWorkerCount = Number(workerInfo?.count) || 0;
    const activeWorkerStartedAtSec = Number(workerInfo?.startedAtSec) || 0;
    if (activeWorkerCount > 0) {
      const workerHold = activeWorkerCount > 1 ? `${activeWorkerCount} 个工作者` : '工作者';
      if (!holds.includes(workerHold)) holds.push(workerHold);
    }

    const facts = {
      sourceUnknown: Boolean(ag.sourceUnknown),
      unknownReason: ag.unknownReason || '',
      pendingCards,
      nativeState: stateRaw,
      mainAgentState: ag.mainAgentState ?? ag.mainAgent?.state,
      mainAgentOutcome: ag.mainAgentOutcome ?? ag.mainAgent?.outcome,
      hasLiveChildren: ag.hasLiveChildren,
      stopSignal,
      lastSubmitAtSec,
      lastTurnSettledAtSec,
      turnAtSec: lastTurnAtSec || lastTurnSettledAtSec,
      lastSequence,
      fallbackConvAtSec: convAtSec,
      holds,
    };

    const hist = historyBySid.get(sid) || (nativeId ? historyBySid.get(nativeId) : null) || {};
    const contextTokens = Number(ag.totalTokens || 0) || 0;
    const activityTokens = Number(ag.totalTokens || hist.totalTokens || 0) || 0;
    const waits = waitsForSession(key, nativeId);

    const isBlank = !sid.startsWith('term-')
      && isBlankUntitledSession({ ...ag, totalTokens: activityTokens, lastSubmitAtSec }, { hasPendingCard, holds, waits });
    // 已标记完结且因果水位未推进的会话转由历史承接，空页始终按当前打开状态展示。
    const doneRec = doneMap[key];
    if (!isBlank && doneRec && isUserIntentValid(doneRec, facts, { kind: 'done', nowSec })) {
      payload.onOpenTabExcluded?.(sid, 'done');
      continue;
    }

    const agTabId = String(ag.tabId || '').trim();
    const slot = profileFocus.tabSlotBySessionId?.[sid] || profileFocus.tabSlotByTabId?.[agTabId];
    const tabIndex = Number.isInteger(slot?.index) && slot.index >= 0 ? slot.index + 1 : 0;
    const wsFocused = workspaceMatches(wsId, wsObj, focusedWorkspace, activeWorktreeId, resolvedActivePath);
    const isExactFocusedTab = Boolean(
      (exactActiveSessionId && exactActiveSessionId === sid)
      || (!isBlank && !exactActiveSessionId && !nonChatActiveTab && wsFocused && activeTabTitle && titleMatchesActiveTab(title, activeTabTitle))
    );
    const tabFields = {
      id: key,
      sessionId: sid,
      nativeId: String(ag.nativeId || ''),
      nativeIds: ag.nativeIds || [],
      workspaceId: officialWsId,
      wsPath,
      paneKey: String(ag.paneKey || ''),
      tabId: agTabId,
      ws: wsName,
      wsTier: wsMeta.tier,
      isLife: wsMeta.isLife,
      tabIndex,
      engine: engineLabel,
      engineShort,
      agent: agentNorm,
      launchAgent: ag.agent || '',
      tabClosed: false,
      source: String(ag.source || 'cli'),
      createdAtSec: Number(ag.createdAtSec) || 0,
      watermark: {
        seq: lastSequence,
        submitAt: lastSubmitAtSec,
        turnAt: lastTurnAtSec || lastTurnSettledAtSec,
      },
      isFocused: wsFocused,
      isExactTab: isExactFocusedTab,
    };
    if (isBlank) {
      tasks.push({
        ...tabFields,
        title: '未命名会话',
        seg: 'closing',
        isBlank: true,
        phase: LIVE_PHASE.QUIET,
        phaseReason: '新开未发言',
        pinned: false,
        pinnedAt: 0,
        star: false,
        zap: false,
        due: null,
        dueTs: null,
        dueUrgent: false,
        eta: '',
        ctxK: 0,
        ctxMax: Math.trunc(CONTEXT_MAX_TOKENS / 1000),
        cacheLeftMin: 0,
        cacheExpiresAt: 0,
        compacted: false,
        seen: true,
        autoDismissed: false,
        dismissedAt: 0,
        next: '点开查看，不需要可直接关闭',
        updatedAt: tabFields.createdAtSec || fallbackUpdatedSec,
      });
      continue;
    }

    const parsed = parseLastMessage(ag.lastAssistantMessage);
    const windowTokens = Number(ag.windowTokens || 0) || 0;
    const ctxK = contextTokens > 0 ? Math.round(contextTokens / 1000) : 0;
    const ctxMax = windowTokens > 0 ? Math.min(Math.round(windowTokens / 1000), 1000) : Math.trunc(CONTEXT_MAX_TOKENS / 1000);

    const heatSec = Object.hasOwn(HEAT_WINDOW_SEC, agentNorm) ? HEAT_WINDOW_SEC[agentNorm] : 300;
    const elapsedSinceUpdate = Math.max(0, nowSec - convAtSec);
    const cacheLeftMin = elapsedSinceUpdate < heatSec ? Math.max(0, Math.floor((heatSec - elapsedSinceUpdate) / 60)) : 0;
    if (elapsedSinceUpdate < heatSec) {
      nextBoundaries.push(convAtSec + heatSec + 1);
    }

    const compRec = compactMap[key];
    const compacted = Boolean(compRec && isUserIntentValid(compRec, facts, { kind: 'seen', nowSec }));

    const unsentWaits = waits.filter(isUnsentWait);
    const unsent = unsentWaits.length > 0;
    const sentWaits = waits.filter((w) => !isUnsentWait(w));
    let waitPerson = '';
    let waitChannel = '';
    let waitSummary = '';
    let waitDays = 0;
    let waitSince = 0;
    let waitBlocked = false;
    let waitAged = false;
    let waitOverLimit = false;
    let waitUnsent = false;
    let unsentStale24h = false;
    const waitPick = sentWaits[0] || unsentWaits[0];
    if (waitPick) {
      waitPerson = String(waitPick.target || waitPick.target_person || waitPick.person || waitPick.who || waitPick.chat || '对方');
      waitChannel = normalizeWaitChannel(waitPick.channel, profile);
      waitSummary = String(waitPick.question_summary || waitPick.subject || waitPick.chat || '').trim();
      waitSince = normalizeTs(waitPick.sent_ts || waitPick.created_at || waitPick.registered_at || waitPick.at, nowSec);
      const exactWaitDays = Math.max(0, (nowSec - waitSince) / 86400);
      waitDays = Math.round(exactWaitDays * 10) / 10;
      if (unsent && !sentWaits.length) {
        waitUnsent = true;
        unsentStale24h = (nowSec - waitSince) >= UNSENT_REMIND_HOURS * 3600;
      } else {
        waitBlocked = hasElapsedWorkdays(waitSince, nowSec, 2);
        waitAged = exactWaitDays >= WAIT_FOLD_DAYS;
        waitOverLimit = exactWaitDays >= WAIT_LISTEN_MAX_DAYS;
      }
    }

    const { dueTs, dueLabel, dueUrgent } = resolveTaskDue(
      key,
      nativeId,
      parsed.dueText,
      dueMap,
      dueCancel,
      modelDueMap,
      replyDueMap,
      nextBoundaries,
      nowSec,
      lastTurnAtSec,
    );

    const ov = overrideMap[key] && typeof overrideMap[key] === 'object' ? overrideMap[key] : {};
    const star = resolveTaskStar(user, key, ov, title, convAtSec, dueUrgent, nowSec);
    const pinRec = pinnedMap[key];
    const pinned = Boolean(pinRec);
    const pinnedAt = Number(pinRec?.at) || 0;

    const deferRec = deferMap[key];
    let isDeferred = false;
    let deferLabel = '';
    let deferUntil = 0;
    if (deferRec && isUserIntentValid(deferRec, facts, { kind: 'defer', nowSec })) {
      const untilTs = Number(deferRec.until) || 0;
      isDeferred = true;
      deferUntil = untilTs;
      deferLabel = String(deferRec.label || (untilTs === 0 ? '有空再说' : `${pad2(new Date(untilTs * 1000).getMonth() + 1)}-${pad2(new Date(untilTs * 1000).getDate())} ${pad2(new Date(untilTs * 1000).getHours())}:${pad2(new Date(untilTs * 1000).getMinutes())}`));
      if (untilTs > nowSec) nextBoundaries.push(untilTs + 1);
    }

    const manWaitRec = manualWait[key];
    let isManualWait = Boolean(manWaitRec && isUserIntentValid(manWaitRec, facts, { kind: 'wait', nowSec }));
    // 兼容历史双写记录：若「放一放」与「转等别人回」同时有效，以最近一次本人操作为准
    if (isDeferred && isManualWait) {
      if ((Number(manWaitRec?.at) || 0) >= (Number(deferRec?.at) || 0)) {
        isDeferred = false;
      } else {
        isManualWait = false;
      }
    }
    if (isManualWait && !waitSince && manWaitRec?.at) {
      waitSince = Number(manWaitRec.at) || nowSec;
      waitDays = Math.round(Math.max(0, (nowSec - waitSince) / 86400) * 10) / 10;
      waitBlocked = (nowSec - waitSince) >= TWO_WORKDAYS_SEC;
    }

    const rawPullBack = pullBackMap[key];
    const pullBackRec = typeof rawPullBack === 'number' ? { at: rawPullBack } : rawPullBack;
    const isPulledBack = Boolean(pullBackRec && isUserIntentValid(pullBackRec, facts, { kind: 'pull_back', nowSec }));

    // 单一「现场 × 接手」裁决
    let decision = resolveSessionDecision(facts, parsed, {
      isDeferred,
      isManualWait,
      isPulledBack,
      waits: sentWaits,
      unsent,
      askSent: draftSentThisTurn(sentWaits, unsent, turnConvAtSec),
      activeWorkerCount,
    });

    // 迁回旧护栏 1：截止前 24 小时自动把「等别人回 / 稍后再说」拉回「等我」
    const movedAtSec = decision.seg === 'defer'
      ? (Number(deferRec?.at) || 0)
      : (decision.seg === 'wait' ? (Number(manWaitRec?.at) || waitSince || 0) : 0);
    if ((decision.seg === 'defer' || decision.seg === 'wait') && shouldPullForDeadline24h(dueTs, movedAtSec, nowSec)) {
      decision = { ...decision, seg: 'me', reason: '截止临近自动拉回' };
    }

    // 迁回旧护栏 2：同事回信已送达但原会话停下后尚未核对截止 → 留在「等我」并标「回信没核截止」
    const unverifiedReply = Boolean(
      unverifiedReplies.has(key)
      && decision.seg !== 'ai'
      && decision.phase === LIVE_PHASE.QUIET
    );
    if (unverifiedReply && decision.seg !== 'me') {
      decision = { ...decision, seg: 'me', reason: '回信未核截止' };
    }

    const protectedClosing = decision.seg === 'closing' && closingProtectionReason(pinned, star);
    if (protectedClosing) {
      decision = { ...decision, seg: 'me', reason: protectedClosing };
    }

    const seenRec = seenMap?.[key];
    const ackAtSec = Math.max(
      Number(ackBySid[sid]) || 0,
      agTabId ? (Number(ackByPanePrefix[agTabId]) || 0) : 0,
    );
    const forceUnseen = Boolean(seenRec?.unseen && isUserIntentValid(seenRec, facts, { kind: 'seen', nowSec }));
    const seen = forceUnseen
      ? false
      : Boolean(
        isExactFocusedTab
        || (seenRec && !seenRec.unseen && isUserIntentValid(seenRec, facts, { kind: 'seen', nowSec }))
        || (ackAtSec > 0 && ackAtSec >= convAtSec - 2)
      );
    const replyUnread = !seen && hasUnreadColleagueReply(ag, seenRec, [manWaitRec, deferRec, doneMap[key]]);
    const newColleagueReply = replyUnread && decision.seg === 'wait' && isSettledPhase(decision.phase, decision.holds);
    if (newColleagueReply) decision = { ...decision, seg: 'me', reason: '收到回信，待你过目', unverifiedWait: false };
    const isWorkerHeld = decision.seg === 'ai' && decision.phase === LIVE_PHASE.HELD && activeWorkerCount > 0;
    const runningStartSec = isWorkerHeld && activeWorkerStartedAtSec > 0
      ? activeWorkerStartedAtSec
      : (Number(ag.nativeStateStartedAtSec) || lastTurnAtSec || convAtSec);
    const aiElapsedMin = decision.seg === 'ai' ? Math.max(0, Math.floor((nowSec - runningStartSec) / 60)) : 0;
    const aiSlow = decision.seg === 'ai' && aiElapsedMin >= 40;
    const aiStartLabel = decision.seg === 'ai' ? formatStaticStartClock(runningStartSec) : '';
    const cacheExpiresAt = cacheLeftMin > 0 ? Math.floor(convAtSec + heatSec) : 0;
    const awaited = Boolean(unsent || ag.awaited === true);
    const etaMinutes = parseEtaMinutes(parsed.eta, parsed.next, {
      zap: decision.zap,
      costHeavy: ov['成本'] === '重',
    });

    let eta = parsed.eta;
    if (decision.seg === 'ai') {
      if (isWorkerHeld) {
        eta = activeWorkerCount > 1
          ? `${activeWorkerCount} 个工作者 · ${aiStartLabel}`
          : `工作者 · ${aiStartLabel}`;
      } else {
        eta = decision.reason === '已发送，等待响应' ? '已发送' : aiStartLabel;
      }
    } else if (decision.seg === 'unknown') {
      eta = '暂无法确认';
    } else if (decision.seg === 'wait') {
      eta = waitDays >= 0.5 ? `已等 ${waitDays} 天` : '等待回复';
    } else if (decision.seg === 'defer') {
      eta = deferLabel || '稍后再说';
    } else if (decision.seg === 'closing') {
      eta = '';
    } else if (!eta) {
      if (protectedClosing) eta = '已收尾';
      else if (decision.seg === 'glance') eta = '待核对';
      else if (decision.phase === LIVE_PHASE.ASK) eta = decision.reason;
      else if (decision.phase === LIVE_PHASE.HALTED) eta = decision.reason;
    }

    const waitUnbound = decision.seg === 'wait' && isManualWait && waits.length === 0;
    let nextDisplay = protectedClosing
      ? (parsed.summary || parsed.next || '已收尾，点开查看')
      : ((decision.seg === 'closing' && parsed.summary) || parsed.next || '点开查看会话进展');
    if (decision.phase === LIVE_PHASE.RUNNING && decision.reason === '已发送，等待响应') {
      nextDisplay = '已收到你的反馈，等待模型响应…';
    } else if (decision.phase === LIVE_PHASE.ASK) {
      nextDisplay = `${decision.reason}：${parsed.summary || parsed.next || '请点开处理'}`;
    } else if (decision.phase === LIVE_PHASE.HALTED) {
      nextDisplay = `${decision.reason}${parsed.summary ? ` · ${parsed.summary}` : ''}`;
    } else if (decision.seg === 'unknown') {
      nextDisplay = decision.reason || '状态来源暂无法确认，点开核对';
    } else if (decision.phase !== LIVE_PHASE.RUNNING) {
      if (decision.seg === 'wait' && sentWaits.length && waitPerson) {
        const countNote = sentWaits.length > 1 ? ` · 等 ${sentWaits.length} 笔` : '';
        nextDisplay = waitSummary
          ? `等 ${waitPerson}（${waitChannel}${countNote}）：${waitSummary}`
          : `等 ${waitPerson}（${waitChannel}${countNote}）回复`;
      } else if (waitUnbound && !hasWaitingSummary(parsed)) {
        nextDisplay = UNBOUND_WAIT_NEXT;
      } else if (decision.seg === 'me' && unsent && waitPerson
          && (!parsed.next || isNoNextStep(parsed.next) || parsed.tailKind === 'none')) {
        const draft = unsentWaits[0];
        const person = String(draft.target || draft.target_person || draft.person || draft.who || '对方');
        const channel = normalizeWaitChannel(draft.channel, profile);
        const summary = String(draft.question_summary || draft.subject || draft.chat || '').trim();
        nextDisplay = summary
          ? `话术未发（${channel} · 给 ${person}）：${summary}`
          : `话术未发（${channel} · 给 ${person}）`;
      }
    }

    tasks.push({
      ...tabFields,
      isBlank: false,
      title,
      seg: decision.seg,
      phase: decision.phase,
      phaseReason: decision.reason,
      hasWorkingBackground: hasWorkingBackground(decision.holds),
      pendingCardKind: decision.pendingCardKind,
      pendingCardCount: decision.pendingCardCount,
      unverifiedWait: decision.unverifiedWait,
      pinned,
      pinnedAt,
      star,
      zap: decision.zap,
      awaited,
      waitingPerson: awaited,
      due: dueLabel,
      dueTs,
      dueUrgent,
      deferUntil,
      next: cardNextDisplay(decision.seg, nextDisplay, parsed.summary),
      eta,
      etaMinutes,
      ctxK,
      ctxMax,
      cacheLeftMin,
      cacheExpiresAt,
      compacted,
      unverifiedReply,
      hasNewReply: newColleagueReply,
      replyNoticeAt: replyUnread ? Number(ag.lastColleagueReplyAtSec) : 0,
      replyWithOpenWaits: sentWaits.length > 0 && Number(ag.lastColleagueReplyAtSec) > 0,
      ...waitWatchFields(waitPick, watchState, wechatHealth, waitUnbound),
      waitChannel,
      waitPerson,
      waitSummary,
      waitDays,
      waitSince,
      waitBlocked,
      waitAged,
      waitOverLimit,
      waitUnsent,
      isManualWait,
      unsentStale24h,
      aiElapsedMin,
      aiSlow,
      aiStartLabel,
      runningStartSec: decision.seg === 'ai' ? runningStartSec : 0,
      activeWorkerCount,
      seen,
      autoDismissed: false,
      dismissedAt: 0,
      updatedAt: convAtSec,
    });
  }

  // 承接已关闭标签但仍在「放一放 / 稍后再说」或「转等别人回」里的 Orca 会话：
  // 1. 绝不因自动或手动关闭标签页而从对应分组凭空消失，也不受近 7 天 / 40 条历史窗口淘汰；
  // 2. 若推迟设置了回程时间且已在关标签期间到期（且未被新发言推翻），自动弹回「等我」提醒重新打开；
  // 3. 仍有效时留在「稍后再说」或「等别人回」并标注 tabClosed=true，仅显式打开才触发原生恢复。
  const deferredClosedBySid = new Map();
  for (const c of recentClosedChats) {
    if (c?.sessionId) deferredClosedBySid.set(String(c.sessionId), c);
  }
  for (const c of deferredClosedChats) {
    if (c?.sessionId) deferredClosedBySid.set(String(c.sessionId), c);
  }
  const closedFacts = (sid, closed) => {
    const ag = closed || withNative({ sessionId: sid });
    return {
      nativeState: nativeStateOf(ag), mainAgentState: ag.mainAgentState,
      mainAgentOutcome: ag.mainAgentOutcome, pendingCards: ag.pendingCards, stopSignal: null,
    };
  };
  const closedLive = (sid, closed) => resolveLivePhase(closedFacts(sid, closed));
  const closedDeferredKeys = new Set();
  for (const [key, deferRec] of Object.entries(deferMap)) {
    if (!key.startsWith('orca_') || liveKeys.has(key) || !deferRec || typeof deferRec !== 'object') continue;
    const doneRec = doneMap[key];
    if (doneRec && typeof doneRec === 'object' && (Number(doneRec.at) || 0) >= (Number(deferRec.at) || 0)) {
      continue;
    }
    const mwRec = manualWait[key];
    if (mwRec && typeof mwRec === 'object' && (Number(mwRec.at) || 0) > (Number(deferRec.at) || 0)) {
      continue;
    }
    const sid = key.slice(5);
    if (!sid || sid.startsWith('term-')) continue;
    if (excludeWorkerBySid(sid)) continue;
    const closed = deferredClosedBySid.get(sid) || null;
    const searchHit = searchByStructSid.get(sid) || null;
    const title = String(closed?.title || deferRec.title || searchHit?.title || '').trim();
    if (!title || ignoredTitles.has(title) || title === 'Home') continue;

    const rawWsId = String(closed?.workspaceId || deferRec.workspaceId || searchHit?.structuredSession?.workspaceId || '');
    const wsPathFromId = extractPathFromWsId(rawWsId, wsById);
    const wsObj = wsById.get(rawWsId) || (wsPathFromId ? wsByPath.get(wsPathFromId) : null) || {};
    const wsPath = String(wsObj.path || wsPathFromId || closed?.wsPath || searchHit?.cwd || '');
    const wsName = String(
      shortWsName(wsPath, paths.devDir, '')
      || deferRec.ws
      || shortWsName(wsPath, paths.devDir, 'dev'),
    );
    const officialWsId = String(wsObj.id || rawWsId);
    const wsMeta = classifyWorkspace(wsPath, wsName, paths.devDir, workspaceRules, wsObj.project);
    const [engineLabel, engineShort, agentNorm] = engineLabels(closed?.agent || deferRec.engine || searchHit?.agent);
    const nativeId = String(closed?.nativeId || deferRec.nativeId || searchHit?.sessionId || '');

    const lastSequence = Number(closed?.effectiveSequence ?? closed?.lastSequence ?? deferRec.seq) || 0;
    const lastSubmitAtSec = Number(closed?.lastSubmitAtSec) || Number(deferRec.submitAt) || 0;
    const lastTurnAtSec = Number(closed?.lastTurnAtSec) || Number(deferRec.turnAt) || 0;
    const lastTurnSettledAtSec = Number(closed?.lastTurnSettledAtSec) || lastTurnAtSec;
    const lastActivityAtSec = Number(closed?.lastActivityAtSec) || 0;
    const fallbackUpdatedSec = normalizeTs(closed?.updatedAt || searchHit?.updatedAt, Number(deferRec.at) || nowSec);
    const convAtSec = Math.max(lastTurnAtSec, lastSubmitAtSec) || lastActivityAtSec || fallbackUpdatedSec;

    const facts = {
      sourceUnknown: false,
      unknownReason: '',
      ...closedFacts(sid, closed),
      lastSubmitAtSec,
      lastTurnSettledAtSec,
      turnAtSec: lastTurnAtSec || lastTurnSettledAtSec,
      lastSequence,
      fallbackConvAtSec: convAtSec,
      holds: [],
    };

    const deferUntil = Number(deferRec.until) || 0;
    const deferStillValid = isUserIntentValid(deferRec, facts, { kind: 'defer', nowSec });
    const expiredOnly = !deferStillValid
      && deferUntil > 0
      && nowSec >= deferUntil
      && isUserIntentValid({ ...deferRec, until: 0 }, facts, { kind: 'defer', nowSec });
    if (!deferStillValid && !expiredOnly) continue;

    if (deferStillValid && deferUntil > nowSec) {
      nextBoundaries.push(deferUntil + 1);
    }

    const parsed = parseLastMessage(closed?.lastAssistantMessage || '');
    const deferLabel = String(
      deferRec.label
      || (deferUntil === 0
        ? '有空再说'
        : `${pad2(new Date(deferUntil * 1000).getMonth() + 1)}-${pad2(new Date(deferUntil * 1000).getDate())} ${pad2(new Date(deferUntil * 1000).getHours())}:${pad2(new Date(deferUntil * 1000).getMinutes())}`),
    );

    const { dueTs, dueLabel, dueUrgent } = resolveTaskDue(
      key,
      nativeId,
      parsed.dueText,
      dueMap,
      dueCancel,
      modelDueMap,
      replyDueMap,
      nextBoundaries,
      nowSec,
      lastTurnAtSec,
    );

    const ov = overrideMap[key] && typeof overrideMap[key] === 'object' ? overrideMap[key] : {};
    const starOv = focusOverride(ov, nowSec);
    const star = starOv === '是' ? true : starOv === '否' ? false : Boolean(dueUrgent && ov['损失'] !== '一般');
    const pinRec = pinnedMap[key];
    const pinned = Boolean(pinRec);
    const pinnedAt = Number(pinRec?.at) || 0;

    const seg = expiredOnly || shouldPullForDeadline24h(dueTs, Number(deferRec.at) || 0, nowSec) ? 'me' : 'defer';
    const nextDisplay = parsed.summary || parsed.next || '点这里展开操作';
    const eta = seg === 'me' ? (parsed.eta || (expiredOnly ? '到期回归' : '截止临近')) : (deferLabel || '有空再说');

    closedDeferredKeys.add(key);
    tasks.push({
      id: key,
      sessionId: sid,
      nativeId,
      nativeIds: closed?.nativeIds || [],
      workspaceId: officialWsId,
      wsPath,
      paneKey: '',
      ws: wsName,
      wsTier: wsMeta.tier,
      isLife: wsMeta.isLife,
      title,
      engine: engineLabel,
      engineShort,
      agent: agentNorm,
      tabClosed: true,
      source: 'deferred_closed',
      seg,
      phase: closedLive(sid, closed).phase,
      phaseReason: expiredOnly ? '推迟到期，标签已收起' : '已放一放，标签已收起',
      pendingCardKind: '',
      pendingCardCount: 0,
      unverifiedWait: false,
      pinned,
      pinnedAt,
      star,
      zap: false,
      awaited: false,
      waitingPerson: false,
      due: dueLabel,
      dueTs,
      dueUrgent,
      deferUntil,
      next: cardNextDisplay(seg, nextDisplay, parsed.summary),
      eta,
      etaMinutes: parseEtaMinutes(parsed.eta, parsed.next, { zap: false, costHeavy: ov['成本'] === '重' }),
      ctxK: 0,
      ctxMax: Math.trunc(CONTEXT_MAX_TOKENS / 1000),
      cacheLeftMin: 0,
      compacted: false,
      waitChannel: '',
      waitPerson: '',
      waitDays: 0,
      waitSince: 0,
      waitBlocked: false,
      aiElapsedMin: 0,
      activeWorkerCount: 0,
      seen: true,
      autoDismissed: false,
      dismissedAt: 0,
      updatedAt: convAtSec,
      watermark: {
        seq: lastSequence,
        submitAt: lastSubmitAtSec,
        turnAt: lastTurnAtSec || lastTurnSettledAtSec,
      },
      isFocused: false,
      isExactTab: false,
    });
  }

  // 承接已关闭标签但仍在手动「转等别人回」里的 Orca 会话（不因收起标签而消失，点击直接原生重开）
  for (const [key, mwRec] of Object.entries(manualWait)) {
    if (!key.startsWith('orca_') || liveKeys.has(key) || closedDeferredKeys.has(key) || !mwRec || typeof mwRec !== 'object') continue;
    const doneRec = doneMap[key];
    if (doneRec && typeof doneRec === 'object' && (Number(doneRec.at) || 0) >= (Number(mwRec.at) || 0)) {
      continue;
    }
    const sid = key.slice(5);
    if (!sid || sid.startsWith('term-')) continue;
    if (excludeWorkerBySid(sid)) continue;
    const closed = deferredClosedBySid.get(sid) || null;
    const searchHit = searchByStructSid.get(sid) || null;
    const title = String(closed?.title || mwRec.title || searchHit?.title || '').trim();
    if (!title || ignoredTitles.has(title) || title === 'Home') continue;

    const rawWsId = String(closed?.workspaceId || mwRec.workspaceId || searchHit?.structuredSession?.workspaceId || '');
    const wsPathFromId = extractPathFromWsId(rawWsId, wsById);
    const wsObj = wsById.get(rawWsId) || (wsPathFromId ? wsByPath.get(wsPathFromId) : null) || {};
    const wsPath = String(wsObj.path || wsPathFromId || closed?.wsPath || searchHit?.cwd || '');
    const wsName = String(
      shortWsName(wsPath, paths.devDir, '')
      || mwRec.ws
      || shortWsName(wsPath, paths.devDir, 'dev'),
    );
    const officialWsId = String(wsObj.id || rawWsId);
    const wsMeta = classifyWorkspace(wsPath, wsName, paths.devDir, workspaceRules, wsObj.project);
    const [engineLabel, engineShort, agentNorm] = engineLabels(closed?.agent || mwRec.engine || searchHit?.agent);
    const nativeId = String(closed?.nativeId || mwRec.nativeId || searchHit?.sessionId || '');

    const lastSequence = Number(closed?.effectiveSequence ?? closed?.lastSequence ?? mwRec.seq) || 0;
    const lastSubmitAtSec = Number(closed?.lastSubmitAtSec) || Number(mwRec.submitAt) || 0;
    const lastTurnAtSec = Number(closed?.lastTurnAtSec) || Number(mwRec.turnAt) || 0;
    const lastTurnSettledAtSec = Number(closed?.lastTurnSettledAtSec) || lastTurnAtSec;
    const lastActivityAtSec = Number(closed?.lastActivityAtSec) || 0;
    const fallbackUpdatedSec = normalizeTs(closed?.updatedAt || searchHit?.updatedAt, Number(mwRec.at) || nowSec);
    const convAtSec = Math.max(lastTurnAtSec, lastSubmitAtSec) || lastActivityAtSec || fallbackUpdatedSec;

    const facts = {
      sourceUnknown: false,
      unknownReason: '',
      ...closedFacts(sid, closed),
      lastSubmitAtSec,
      lastTurnSettledAtSec,
      turnAtSec: lastTurnAtSec || lastTurnSettledAtSec,
      lastSequence,
      fallbackConvAtSec: convAtSec,
      holds: [],
    };
    if (!isUserIntentValid(mwRec, facts, { kind: 'wait', nowSec })) continue;

    const parsed = parseLastMessage(closed?.lastAssistantMessage || '');
    const waitSince = Number(mwRec.at) || convAtSec;
    const exactWaitDays = Math.max(0, (nowSec - waitSince) / 86400);
    const waitDays = Math.round(exactWaitDays * 10) / 10;
    const waitBlocked = hasElapsedWorkdays(waitSince, nowSec, 2);
    const waitAged = exactWaitDays >= WAIT_FOLD_DAYS;
    const waitOverLimit = exactWaitDays >= WAIT_LISTEN_MAX_DAYS;

    const { dueTs, dueLabel, dueUrgent } = resolveTaskDue(
      key,
      nativeId,
      parsed.dueText,
      dueMap,
      dueCancel,
      modelDueMap,
      replyDueMap,
      nextBoundaries,
      nowSec,
      lastTurnAtSec,
    );

    const pinRec = pinnedMap[key];
    const pinned = Boolean(pinRec);
    const pinnedAt = Number(pinRec?.at) || 0;
    const pullForDue = shouldPullForDeadline24h(dueTs, waitSince, nowSec);
    const seg = pullForDue ? 'me' : 'wait';
    const waits = waitsForSession(key, nativeId);
    const sentWaits = waits.filter((wait) => !isUnsentWait(wait));
    const waitPick = sentWaits[0] || waits[0];
    const waitPerson = waitPick ? String(waitPick.target || waitPick.target_person || waitPick.person || waitPick.who || waitPick.chat || '对方') : '';
    const waitChannel = waitPick ? normalizeWaitChannel(waitPick.channel, profile) : '';
    const waitSummary = String(waitPick?.question_summary || waitPick?.subject || waitPick?.chat || '').trim();
    const waitUnbound = seg === 'wait' && waits.length === 0;
    let nextDisplay = parsed.next || parsed.summary || '点这里展开操作';
    if (seg === 'wait' && sentWaits.length) {
      nextDisplay = `等 ${waitPerson}（${waitChannel}）${waitSummary ? `：${waitSummary}` : '回复'}`;
    } else if (waitUnbound && !hasWaitingSummary(parsed)) {
      nextDisplay = UNBOUND_WAIT_NEXT;
    }
    const eta = pullForDue ? (parsed.eta || '截止临近') : (waitDays >= 0.5 ? `已等 ${waitDays} 天` : '等待回复');

    tasks.push({
      id: key,
      sessionId: sid,
      nativeId,
      nativeIds: closed?.nativeIds || [],
      workspaceId: officialWsId,
      wsPath,
      paneKey: '',
      ws: wsName,
      wsTier: wsMeta.tier,
      isLife: wsMeta.isLife,
      title,
      engine: engineLabel,
      engineShort,
      agent: agentNorm,
      tabClosed: true,
      source: 'wait_closed',
      seg,
      phase: closedLive(sid, closed).phase,
      phaseReason: pullForDue ? '截止临近自动拉回' : '手动移入等别人回，标签已收起',
      pendingCardKind: '',
      pendingCardCount: 0,
      unverifiedWait: false,
      pinned,
      pinnedAt,
      star: false,
      zap: false,
      awaited: false,
      waitingPerson: false,
      due: dueLabel,
      dueTs,
      dueUrgent,
      deferUntil: 0,
      next: cardNextDisplay(seg, nextDisplay, parsed.summary),
      eta,
      etaMinutes: parseEtaMinutes(parsed.eta, parsed.next, { zap: false, costHeavy: false }),
      ctxK: 0,
      ctxMax: Math.trunc(CONTEXT_MAX_TOKENS / 1000),
      cacheLeftMin: 0,
      compacted: false,
      ...waitWatchFields(waitPick, watchState, wechatHealth, waitUnbound),
      waitChannel,
      waitPerson,
      waitSummary,
      isManualWait: true,
      waitDays,
      waitSince,
      waitBlocked,
      waitAged,
      waitOverLimit,
      waitUnsent: Boolean(waitPick && !sentWaits.length),
      unsentStale24h: false,
      aiElapsedMin: 0,
      activeWorkerCount: 0,
      seen: true,
      autoDismissed: false,
      dismissedAt: 0,
      updatedAt: convAtSec,
      watermark: {
        seq: lastSequence,
        submitAt: lastSubmitAtSec,
        turnAt: lastTurnAtSec || lastTurnSettledAtSec,
      },
      isFocused: false,
      isExactTab: false,
    });
  }

  const exactHit = tasks.find((t) => t.isExactTab);
  const focusedSessionId = exactHit?.id || '';

  // 承接已关闭标签但名下仍有未结等待账的 Orca 会话（方案 A：取消顶部「漏结等待」报警卡，按真实状态并入等别人回／等我／稍后再说）
  const closedBySidQuick = new Map();
  for (const c of recentClosedChats) {
    if (c?.sessionId) closedBySidQuick.set(String(c.sessionId), c);
  }
  const existingTaskKeys = new Set(tasks.map((t) => t.id));
  const closedKeysByWaitAlias = new Map();
  for (const [sid, closed] of deferredClosedBySid) {
    const key = `orca_${sid}`;
    for (const alias of waitSessionAliases(closed.nativeId)) {
      const previous = closedKeysByWaitAlias.get(alias);
      closedKeysByWaitAlias.set(alias, previous === undefined || previous === key ? key : '');
    }
  }
  const waitClosedSeen = new Set();
  for (const w of openWaits) {
    const waitKey = String(w.session_id || w.session_key || '');
    if (liveAliasKeys.has(waitKey)) continue;
    const sk = closedKeysByWaitAlias.get(waitKey) || (waitKey.startsWith('orca_') ? waitKey : '');
    if (!sk || liveAliasKeys.has(sk) || existingTaskKeys.has(sk) || waitClosedSeen.has(sk)) continue;
    waitClosedSeen.add(sk);
    const sid = sk.slice(5);
    const closed = deferredClosedBySid.get(sid) || closedBySidQuick.get(sid) || null;
    const searchHit = searchByStructSid.get(sid) || null;
    const nativeId = String(closed?.nativeId || searchHit?.sessionId || '');
    const wlist = waitsForSession(sk, nativeId);
    const unsentList = wlist.filter(isUnsentWait);
    const sentList = wlist.filter((item) => !isUnsentWait(item));
    const isOnlyUnsent = unsentList.length > 0 && sentList.length === 0;
    const w0 = sentList[0] || unsentList[0] || w;

    const waitSince = normalizeTs(w0.sent_ts || w0.created_at || w0.registered_at || w0.at, nowSec);
    const doneRec = doneMap[sk];
    if (doneRec && typeof doneRec === 'object' && (Number(doneRec.at) || 0) >= waitSince) {
      continue;
    }

    const exactWaitDays = Math.max(0, (nowSec - waitSince) / 86400);
    const waitDays = Math.round(exactWaitDays * 10) / 10;
    if (excludeWorkerBySid(sid)) continue;
    const rawWaitTitle = String(w0.title || w0.subject || '').trim();
    const waitSummary = String(w0.question_summary || w0.subject || w0.chat || '').trim();
    const waitPerson = String(w0.target || w0.target_person || w0.person || w0.who || w0.chat || '对方').trim();
    const waitChannel = normalizeWaitChannel(w0.channel, profile);
    const title = String(
      closed?.title
      || searchHit?.title
      || (rawWaitTitle && !/^orca_[0-9a-f-]{8,}$/i.test(rawWaitTitle) ? rawWaitTitle : '')
      || waitSummary
      || (w0.chat ? `${w0.chat}` : '')
      || `等 ${waitPerson} 回复`,
    ).trim();

    const rawWsId = String(closed?.workspaceId || searchHit?.structuredSession?.workspaceId || '');
    const wsPathFromId = extractPathFromWsId(rawWsId, wsById);
    const wsObj = wsById.get(rawWsId) || (wsPathFromId ? wsByPath.get(wsPathFromId) : null) || {};
    const wsPath = String(wsObj.path || wsPathFromId || closed?.wsPath || searchHit?.cwd || '');
    const wsName = shortWsName(wsPath, paths.devDir, 'dev');
    const officialWsId = String(wsObj.id || rawWsId);
    const wsMeta = classifyWorkspace(wsPath, wsName, paths.devDir, workspaceRules, wsObj.project);
    const [engineLabel, engineShort, agentNorm] = engineLabels(closed?.agent || searchHit?.agent);
    const lastSequence = Number(closed?.effectiveSequence ?? closed?.lastSequence) || 0;
    const lastSubmitAtSec = Number(closed?.lastSubmitAtSec) || 0;
    const lastTurnAtSec = Number(closed?.lastTurnAtSec) || 0;
    const lastTurnSettledAtSec = Number(closed?.lastTurnSettledAtSec) || lastTurnAtSec;
    const lastActivityAtSec = Number(closed?.lastActivityAtSec) || 0;
    const convAtSec = Math.max(lastTurnAtSec, lastSubmitAtSec, lastActivityAtSec, waitSince) || nowSec;
    const parsed = parseLastMessage(closed?.lastAssistantMessage || '');

    const { dueTs, dueLabel, dueUrgent } = resolveTaskDue(
      sk,
      nativeId,
      parsed.dueText,
      dueMap,
      dueCancel,
      modelDueMap,
      replyDueMap,
      nextBoundaries,
      nowSec,
      lastTurnAtSec,
    );

    const pinRec = pinnedMap[sk];
    const pinned = Boolean(pinRec);
    const pinnedAt = Number(pinRec?.at) || 0;

    let seg = 'wait';
    let waitBlocked = false;
    let waitAged = false;
    let waitOverLimit = false;
    let waitUnsent = false;
    let unsentStale24h = false;
    let eta = '';
    let nextDisplay = '';

    if (isOnlyUnsent) {
      waitUnsent = true;
      const ageHours = Math.max(0, (nowSec - waitSince) / 3600);
      unsentStale24h = ageHours >= UNSENT_REMIND_HOURS;
      if (exactWaitDays >= UNSENT_DEFER_DAYS) {
        seg = 'defer';
        eta = `超 ${Math.floor(exactWaitDays)} 天未发`;
      } else {
        seg = 'me';
        eta = unsentStale24h ? `未发 ${Math.max(1, Math.round(ageHours / 24))} 天` : '话术未发';
      }
      nextDisplay = waitSummary
        ? `话术未发（${waitChannel} · 给 ${waitPerson}）：${waitSummary}`
        : `话术未发（${waitChannel} · 给 ${waitPerson}），点开恢复或标记已发`;
    } else {
      seg = 'wait';
      waitBlocked = hasElapsedWorkdays(waitSince, nowSec, 2);
      waitAged = exactWaitDays >= WAIT_FOLD_DAYS;
      waitOverLimit = exactWaitDays >= WAIT_LISTEN_MAX_DAYS;
      eta = waitOverLimit
        ? `已等 ${Math.floor(exactWaitDays)} 天`
        : (waitDays >= 0.5 ? `已等 ${waitDays} 天` : '等待回复');
      const countNote = wlist.length > 1 ? `等 ${wlist.length} 笔` : '';
      nextDisplay = waitSummary
        ? `等 ${waitPerson}（${waitChannel}${countNote ? ' · ' + countNote : ''}）：${waitSummary}`
        : `等 ${waitPerson}（${waitChannel}${countNote ? ' · ' + countNote : ''}）回复，点开恢复原会话`;
    }

    const facts = {
      ...closedFacts(sid, closed),
      lastSubmitAtSec,
      lastTurnSettledAtSec,
      turnAtSec: lastTurnAtSec || lastTurnSettledAtSec,
      lastSequence,
    };
    const live = resolveLivePhase(facts);
    let phaseReason = isOnlyUnsent ? '话术未发，标签已收起' : '等待回信中，标签已收起';
    let newColleagueReply = false;
    // 收起标签不改变归属：和开着的标签用同一套裁决，不看等待是怎么登记的。
    // 话发出之前的旧收尾话不算新结论；收起后读不到后台任务名单，「等任务跑完」仍按等待处理。
    const sentByButton = sentList.some((wait) => wait.await_mine && normalizeTs(wait.sent_ts, 0) > 0);
    const replyUnread = hasUnreadColleagueReply(closed, seenMap?.[sk], [manualWait[sk], deferMap[sk], doneRec]);
    const latestWaitAt = Math.max(0, ...sentList.map((wait) => normalizeTs(wait.sent_ts || wait.created_at || wait.registered_at || wait.at, 0)));
    if (sentByButton || (sentList.length > 0
        && (live.phase !== LIVE_PHASE.QUIET || (lastTurnSettledAtSec > latestWaitAt && parsed.tailKind !== 'task')
          || replyUnread))) {
      const rawPullBack = pullBackMap[sk];
      const pullBackRec = typeof rawPullBack === 'number' ? { at: rawPullBack } : rawPullBack;
      const talkAtSec = Math.max(lastTurnAtSec, lastSubmitAtSec, lastTurnSettledAtSec) || lastActivityAtSec;
      const decision = resolveSessionDecision(facts, parsed, {
        waits: sentList,
        unsent: unsentList.length > 0,
        askSent: draftSentThisTurn(sentList, unsentList.length > 0, talkAtSec),
        isPulledBack: isUserIntentValid(pullBackRec, facts, { kind: 'pull_back', nowSec }),
      });
      seg = decision.seg;
      phaseReason = decision.reason;
      if (unverifiedReplies.has(sk) && live.phase === LIVE_PHASE.QUIET) {
        seg = 'me';
        phaseReason = '回信未核截止';
      }
      if (seg === 'wait' && isSettledPhase(live.phase, live.holds)
          && replyUnread) {
        newColleagueReply = true;
        seg = 'me';
        phaseReason = '收到回信，待你过目';
      }
      if (seg === 'me' || seg === 'ai') nextDisplay = parsed.next || nextDisplay;
      if (seg === 'me' && !isOnlyUnsent) eta = parsed.eta || '';
    }

    const pullForDue = (seg === 'wait' || seg === 'defer') && shouldPullForDeadline24h(dueTs, waitSince, nowSec);
    if (pullForDue) {
      seg = 'me';
      eta = parsed.eta || '截止临近';
      phaseReason = '截止临近自动拉回';
    }

    tasks.push({
      id: sk,
      sessionId: sid,
      nativeId,
      nativeIds: closed?.nativeIds || [],
      workspaceId: officialWsId,
      wsPath,
      paneKey: '',
      ws: wsName,
      wsTier: wsMeta.tier,
      isLife: wsMeta.isLife,
      title,
      engine: engineLabel,
      engineShort,
      agent: agentNorm,
      tabClosed: true,
      source: 'wait_ledger_closed',
      seg,
      phase: live.phase,
      phaseReason,
      pendingCardKind: live.pendingCardKind,
      pendingCardCount: live.pendingCardCount,
      unverifiedWait: false,
      pinned,
      pinnedAt,
      star: false,
      zap: live.zap,
      awaited: isOnlyUnsent,
      waitingPerson: isOnlyUnsent,
      due: dueLabel,
      dueTs,
      dueUrgent,
      deferUntil: 0,
      next: nextDisplay,
      eta,
      etaMinutes: 2,
      ctxK: 0,
      ctxMax: Math.trunc(CONTEXT_MAX_TOKENS / 1000),
      cacheLeftMin: 0,
      compacted: false,
      ...waitWatchFields(w0, watchState, wechatHealth),
      waitChannel,
      waitPerson,
      waitSummary,
      waitDays,
      waitSince,
      waitBlocked,
      waitAged,
      waitOverLimit,
      waitUnsent,
      unsentStale24h,
      aiElapsedMin: 0,
      activeWorkerCount: 0,
      hasNewReply: newColleagueReply,
      replyNoticeAt: replyUnread ? Number(closed.lastColleagueReplyAtSec) : 0,
      seen: seg !== 'me' || isOnlyUnsent,
      autoDismissed: false,
      dismissedAt: 0,
      updatedAt: convAtSec,
      watermark: {
        seq: lastSequence,
        submitAt: lastSubmitAtSec,
        turnAt: lastTurnAtSec || lastTurnSettledAtSec,
      },
      isFocused: false,
      isExactTab: false,
    });
    existingTaskKeys.add(sk);
  }

  // 承接已关闭标签但刚被消息渠道后台回信拉起的 Orca 会话（三路合一，绝不隐身）：
  // 1) orca_woken.json 显式唤醒记录；2) waiting_delivery/orca/*.ack.json 持久投递回执；3) agent_session_background 原生后台表。
  const mergedWoken = {};
  const wokenFileMap = readJson(paths.wokenFile, {});
  for (const srcMap of [deliveryAckWoken, wokenFileMap]) {
    if (!srcMap || typeof srcMap !== 'object') continue;
    for (const [key, rec] of Object.entries(srcMap)) {
      if (!key.startsWith('orca_') || !rec || typeof rec !== 'object') continue;
      const at = Number(rec.at) || 0;
      if (!at) continue;
      if (!mergedWoken[key] || at >= (mergedWoken[key].at || 0)) {
        mergedWoken[key] = { ...mergedWoken[key], ...rec, at, replyAt: at, hasReplyReceipt: true };
      }
    }
  }
  // 只有手动移组、没有等待账的收起会话，转交回信后也要露面。
  for (const chat of deferredClosedChats) {
    const key = `orca_${chat?.sessionId}`;
    const replyAt = Number(chat?.lastColleagueReplyAtSec) || 0;
    if (existingTaskKeys.has(key) || (mergedWoken[key]?.at || 0) >= replyAt || !(manualWait[key] || deferMap[key])) continue;
    if (hasUnreadColleagueReply(chat, seenMap?.[key], [manualWait[key], deferMap[key], doneMap[key]])) {
      mergedWoken[key] = { at: replyAt, replyAt, channel: DEFAULT_COLLAB_CHANNEL, from: '', hasReplyReceipt: true };
    }
  }
  // 已追踪会话可能先收到原生事件，稍后才出现在后台表。
  const activeTracked = deferredClosedChats.filter(c => c && (nativeAsk(c) || nativeStateOf(c) === 'working'));
  for (const bg of [...activeTracked, ...backgroundChats]) {
    if (!bg?.sessionId || excludeWorkerBySid(String(bg.sessionId))) continue;
    const key = `orca_${bg.sessionId}`;
    if (liveKeys.has(key)) continue;
    const hasExplicitWake = mergedWoken[key]?.hasReplyReceipt === true;
    const hasPendingCard = nativeAsk(bg);
    if (isOrcaBotSession(bg) && !hasPendingCard && !hasExplicitWake) continue;
    deferredClosedBySid.set(String(bg.sessionId), bg);
    const isActiveBg = hasPendingCard || nativeStateOf(bg) === 'working';
    const bgAt = Math.max(Number(bg.lastSubmitAtSec) || 0, Number(bg.lastTurnAtSec) || 0,
      isActiveBg ? Number(bg.nativeStateStartedAtSec) || 0 : 0) || Number(bg.lastActivityAtSec) || 0;
    const doneRec = doneMap[key];
    const doneAt = Number(doneRec?.at) || 0;
    const hasPostDoneActivity = bgAt > 0 && (doneAt === 0 || bgAt > doneAt + 2);
    if ((isActiveBg || hasPostDoneActivity) && (!mergedWoken[key] || bgAt > (mergedWoken[key].at || 0))) {
      // 正在跑、悬卡、有回执或一小时内停下的后台会话才进入清单。
      if (isActiveBg || hasExplicitWake || (nowSec - bgAt) <= 3600) {
        mergedWoken[key] = {
          ...(mergedWoken[key] || {}),
          at: bgAt || nowSec,
          channel: mergedWoken[key]?.channel || '',
          from: mergedWoken[key]?.from || '',
          source: 'orca_background',
          hasReplyReceipt: hasExplicitWake,
        };
      }
    }
  }

  for (const [key, wrec] of Object.entries(mergedWoken)) {
    if (!key.startsWith('orca_') || liveKeys.has(key) || !wrec || typeof wrec !== 'object') continue;
    const sid = key.slice(5);
    if (excludeWorkerBySid(sid)) continue;
    const closed = deferredClosedBySid.get(sid) || closedBySidQuick.get(sid) || null;
    const live = closedLive(sid, closed);
    const hasPendingCard = live.phase === LIVE_PHASE.ASK;
    const isRunning = live.phase === LIVE_PHASE.RUNNING || live.phase === LIVE_PHASE.HELD;
    const active = hasPendingCard || isRunning;
    const wAt = Number(wrec.at) || 0;
    if (!wAt || (!active && (nowSec - wAt) > ARCHIVE_WINDOW_SEC)) continue;
    const doneRec = doneMap[key];
    if (doneRec && typeof doneRec === 'object' && (Number(doneRec.at) || 0) >= wAt) continue;
    const deferRec = deferMap[key];
    const mwRec = manualWait[key];
    const newerHoldAt = Math.max(Number(deferRec?.at) || 0, Number(mwRec?.at) || 0);
    // 已处理过的旧回信绝不覆盖用户之后新做的「稍后再说 / 等别人回」
    if (!active && newerHoldAt >= wAt) continue;
    const searchHit = searchByStructSid.get(sid) || null;
    const title = String(closed?.title || searchHit?.title || '').trim();
    if (!title || ignoredTitles.has(title) || title === 'Home') continue;

    const lastTurnAtSec = Number(closed?.lastTurnAtSec) || 0;
    const lastSubmitAtSec = Number(closed?.lastSubmitAtSec) || 0;
    const lastActivityAtSec = Number(closed?.lastActivityAtSec) || 0;
    const convAtSec = Math.max(lastTurnAtSec, lastSubmitAtSec) || lastActivityAtSec || wAt;
    const parsed = parseLastMessage(closed?.lastAssistantMessage || '');
    const isReplyWoken = wrec.hasReplyReceipt !== false;
    const stillWaiting = parsed.headFamily === 'ext' || ['waiting', 'task'].includes(parsed.tailKind);
    // 提醒按同一封回信去重，优先用会话里记录的投递时间，不随首行写法和等待账变化。
    const replyNoticeAt = hasUnreadColleagueReply(closed, seenMap?.[key], [manualWait[key], deferMap[key], doneRec])
      ? Number(closed.lastColleagueReplyAtSec)
      : (isReplyWoken && stillWaiting ? Number(wrec.replyAt) || 0 : 0);
    // 完结后没有新回信、本人也没再说话，只是后台自检停下，不复活；明写要本人处理的除外。
    const doneAt = Number(doneRec?.at) || 0;
    if (!active && doneAt > 0 && parsed.headFamily !== 'me' && parsed.tailKind !== 'asked'
      && Math.max(Number(wrec.replyAt) || 0, Number(closed?.lastColleagueReplyAtSec) || 0) <= doneAt
      && (Number(closed?.lastDirectUserSubmitAtSec) || 0) <= doneAt) continue;
    const chLabel = isReplyWoken ? normalizeWaitChannel(wrec.channel, profile) : '';
    const fromLabel = String(wrec.from || '').trim();
    if (!isReplyWoken && !hasPendingCard && isOrcaBotSession(closed)) continue;
    const runningStartSec = Number(closed?.nativeStateStartedAtSec) || lastTurnAtSec || convAtSec;
    const nativeId = String(closed?.nativeId || searchHit?.sessionId || '');
    const pinRec = pinnedMap[key];
    const { dueTs, dueLabel, dueUrgent } = resolveTaskDue(
      key,
      nativeId,
      parsed.dueText,
      dueMap,
      dueCancel,
      modelDueMap,
      replyDueMap,
      nextBoundaries,
      nowSec,
      lastTurnAtSec,
    );

    const pinned = Boolean(pinRec);
    const pinnedAt = Number(pinRec?.at) || 0;
    const ov = overrideMap[key] && typeof overrideMap[key] === 'object' ? overrideMap[key] : {};
    const star = resolveTaskStar(user, key, ov, title, convAtSec, dueUrgent, nowSec);
    const hasUnverified = unverifiedReplies.has(key) && !isRunning;
    const closing = live.phase === LIVE_PHASE.QUIET && parsed.explicitDone && !hasUnverified;
    const protectedClosing = closing && closingProtectionReason(pinned, star);
    const seg = isRunning ? 'ai' : (closing && !protectedClosing ? 'closing' : 'me');
    const phase = live.phase;
    const replySender = fromLabel ? `（${fromLabel}）` : '';
    const runningText = isReplyWoken ? `收到${chLabel}${replySender}回信，后台已拉起处理中…` : '后台运行中';
    const stoppedText = isReplyWoken ? `收到${chLabel}回信已处理，点开查看` : '后台已停下，点开查看';
    const nextDisplay = cardNextDisplay(seg, hasPendingCard
      ? `后台会话卡住待处理 · ${parsed.summary || parsed.next || '点开恢复'}`
      : isRunning
        ? runningText
        : (parsed.summary || parsed.next || (protectedClosing ? '已收尾，点开查看' : stoppedText)), parsed.summary);
    const eta = isRunning
      ? formatStaticStartClock(runningStartSec)
      : (isReplyWoken
        ? (seg === 'closing' ? '' : (protectedClosing ? (parsed.eta || '已收尾') : '有新回信'))
        : (parsed.eta || ''));
    const runningReason = isReplyWoken ? '后台回信拉起运行中' : '后台运行中';
    const stoppedReason = phase === LIVE_PHASE.HALTED ? live.reason : (isReplyWoken ? '后台回信已处理' : '后台已停下');
    const phaseReason = (isReplyWoken && protectedClosing)
      || (hasPendingCard ? '待审批或回答问题' : (isRunning ? runningReason : stoppedReason));

    const existingIdx = tasks.findIndex((t) => t.id === key);
    if (existingIdx >= 0) {
      // 仅当本条回信晚于当前等待/推迟登记时间时，才将其从 wait/defer 升级回 ai/me/closing
      const cur = tasks[existingIdx];
      const curHoldAt = Math.max(newerHoldAt, Number(cur.waitSince) || 0);
      // 停下后仍在等人：看过的旧回信不再弹，单纯后台自检也不算回信。
      if (!active && cur.seg === 'wait' && (isReplyWoken
        ? isReplyHandled(Number(wrec.replyAt) || wAt, closed, seenMap?.[key], [mwRec, deferRec])
        : stillWaiting)) continue;
      if (active || ((cur.seg === 'wait' || cur.seg === 'defer') && wAt > curHoldAt)) {
        tasks[existingIdx] = {
          ...cur,
          seg,
          phase,
          phaseReason,
          pinned,
          pinnedAt,
          star,
          due: dueLabel,
          dueTs,
          dueUrgent,
          next: nextDisplay,
          eta,
          pendingCardKind: live.pendingCardKind,
          pendingCardCount: live.pendingCardCount,
          zap: live.zap,
          runningStartSec: isRunning ? runningStartSec : 0,
          aiStartLabel: isRunning ? formatStaticStartClock(runningStartSec) : '',
          hasNewReply: isReplyWoken,
      replyNoticeAt,
          waitUnbound: false,
          unverifiedReply: hasUnverified,
          seen: false,
          autoDismissed: false,
          dismissedAt: 0,
          updatedAt: Math.max(cur.updatedAt || 0, convAtSec, wAt),
        };
      }
      continue;
    }

    const rawWsId = String(closed?.workspaceId || searchHit?.structuredSession?.workspaceId || '');
    const wsPathFromId = extractPathFromWsId(rawWsId, wsById);
    const wsObj = wsById.get(rawWsId) || (wsPathFromId ? wsByPath.get(wsPathFromId) : null) || {};
    const wsPath = String(wsObj.path || wsPathFromId || closed?.wsPath || searchHit?.cwd || '');
    const wsName = shortWsName(wsPath, paths.devDir, 'dev');
    const officialWsId = String(wsObj.id || rawWsId);
    const wsMeta = classifyWorkspace(wsPath, wsName, paths.devDir, workspaceRules, wsObj.project);
    const [engineLabel, engineShort, agentNorm] = engineLabels(closed?.agent || searchHit?.agent);
    tasks.push({
      id: key,
      sessionId: sid,
      nativeId,
      nativeIds: closed?.nativeIds || [],
      workspaceId: officialWsId,
      wsPath,
      paneKey: '',
      ws: wsName,
      wsTier: wsMeta.tier,
      isLife: wsMeta.isLife,
      title,
      engine: engineLabel,
      engineShort,
      agent: agentNorm,
      tabClosed: true,
      source: 'woken_closed',
      seg,
      phase,
      phaseReason,
      pendingCardKind: live.pendingCardKind,
      pendingCardCount: live.pendingCardCount,
      runningStartSec: isRunning ? runningStartSec : 0,
      unverifiedWait: false,
      unverifiedReply: hasUnverified,
      hasNewReply: isReplyWoken,
      replyNoticeAt,
      pinned,
      pinnedAt,
      star,
      zap: hasPendingCard,
      awaited: false,
      waitingPerson: false,
      due: dueLabel,
      dueTs,
      dueUrgent,
      deferUntil: 0,
      next: nextDisplay,
      eta,
      etaMinutes: 2,
      ctxK: 0,
      ctxMax: Math.trunc(CONTEXT_MAX_TOKENS / 1000),
      cacheLeftMin: 0,
      cacheExpiresAt: 0,
      compacted: false,
      waitChannel: chLabel,
      waitPerson: fromLabel,
      waitSummary: '',
      waitDays: 0,
      waitSince: wAt,
      waitBlocked: false,
      waitAged: false,
      waitOverLimit: false,
      waitUnsent: false,
      unsentStale24h: false,
      aiElapsedMin: isRunning ? Math.max(0, Math.floor((nowSec - runningStartSec) / 60)) : 0,
      aiSlow: isRunning && (nowSec - runningStartSec) >= 40 * 60,
      aiStartLabel: isRunning ? formatStaticStartClock(runningStartSec) : '',
      activeWorkerCount: 0,
      seen: false,
      autoDismissed: false,
      dismissedAt: 0,
      updatedAt: Math.max(convAtSec, wAt),
      watermark: {
        seq: Number(closed?.effectiveSequence ?? closed?.lastSequence) || 0,
        submitAt: lastSubmitAtSec,
        turnAt: lastTurnAtSec || lastActivityAtSec,
      },
      isFocused: false,
      isExactTab: false,
    });
  }

  // 承接已关闭标签且仍挂着有效硬截止（本人手钉或回信核对登记）的 Orca 会话：不受 7 天唤醒窗口淘汰，直到完结或撤销
  const existingAfterWoken = new Set(tasks.map((t) => t.id));
  for (const key of new Set([...Object.keys(dueMap), ...Object.keys(replyDueMap)])) {
    if (!key.startsWith('orca_') || liveKeys.has(key) || existingAfterWoken.has(key)) continue;
    const cancelAt = Number(dueCancel?.[key]?.at) || 0;
    const uDueAt = (dueMap[key] && typeof dueMap[key] === 'object' && (Number(dueMap[key].at) || 0) > cancelAt)
      ? Number(dueMap[key].at) : 0;
    const rList = Array.isArray(replyDueMap[key]) ? replyDueMap[key] : [];
    const rDueAt = rList.reduce((mx, rd) => ((Number(rd?.at) || 0) > cancelAt ? Math.max(mx, Number(rd.at) || 0) : mx), 0);
    const latestDueAt = Math.max(uDueAt, rDueAt);
    if (!latestDueAt) continue;
    const doneRec = doneMap[key];
    if (doneRec && typeof doneRec === 'object' && (Number(doneRec.at) || 0) >= latestDueAt) continue;
    const sid = key.slice(5);
    if (!sid || sid.startsWith('term-')) continue;
    if (excludeWorkerBySid(sid)) continue;
    const closed = deferredClosedBySid.get(sid) || closedBySidQuick.get(sid) || null;
    const searchHit = searchByStructSid.get(sid) || null;
    const title = String(closed?.title || searchHit?.title || '').trim();
    if (!title || ignoredTitles.has(title) || title === 'Home') continue;

    const rawWsId = String(closed?.workspaceId || searchHit?.structuredSession?.workspaceId || '');
    const wsPathFromId = extractPathFromWsId(rawWsId, wsById);
    const wsObj = wsById.get(rawWsId) || (wsPathFromId ? wsByPath.get(wsPathFromId) : null) || {};
    const wsPath = String(wsObj.path || wsPathFromId || closed?.wsPath || searchHit?.cwd || '');
    const wsName = shortWsName(wsPath, paths.devDir, 'dev');
    const officialWsId = String(wsObj.id || rawWsId);
    const wsMeta = classifyWorkspace(wsPath, wsName, paths.devDir, workspaceRules, wsObj.project);
    const [engineLabel, engineShort, agentNorm] = engineLabels(closed?.agent || searchHit?.agent);
    const nativeId = String(closed?.nativeId || searchHit?.sessionId || '');
    const lastTurnAtSec = Number(closed?.lastTurnAtSec) || 0;
    const lastTurnSettledAtSec = Number(closed?.lastTurnSettledAtSec) || 0;
    const lastSubmitAtSec = Number(closed?.lastSubmitAtSec) || 0;
    const lastActivityAtSec = Number(closed?.lastActivityAtSec) || 0;
    const convAtSec = Math.max(lastTurnAtSec, lastSubmitAtSec, lastActivityAtSec, latestDueAt) || nowSec;
    const parsed = parseLastMessage(closed?.lastAssistantMessage || '');
    // 已关闭会话若在最新硬截止写入之后已给出明确收尾回复（末行「下一步：无」或明确已完成），
    // 且无待我首行、无悬卡/运行中回合、无未核截止回信、无收尾后手捞回，与在线态归入 closing 口径对齐，
    // 不再被旧硬截止反复捞回「待我处理」
    const closedTurnAtSec = Math.max(lastTurnSettledAtSec, lastTurnAtSec);
    const pullRec = pullBackMap[key];
    const pullBackAt = Number(typeof pullRec === 'number' ? pullRec : pullRec?.at) || 0;
    const hasPendingOrOpen = closedLive(sid, closed).phase !== LIVE_PHASE.QUIET;
    const isSettledAfterDue = Boolean(
      closed
      && (parsed.tailKind === 'none' || parsed.explicitDone)
      && parsed.headFamily !== 'me'
      && closedTurnAtSec > 0
      && closedTurnAtSec >= latestDueAt
      && !hasPendingOrOpen
      && !unverifiedReplies.has(key)
      && pullBackAt <= closedTurnAtSec
    );
    if (isSettledAfterDue) continue;
    const { dueTs, dueLabel, dueUrgent } = resolveTaskDue(
      key,
      nativeId,
      parsed.dueText,
      dueMap,
      dueCancel,
      modelDueMap,
      replyDueMap,
      nextBoundaries,
      nowSec,
      lastTurnAtSec,
    );
    if (!dueTs) continue;
    const pinRec = pinnedMap[key];

    tasks.push({
      id: key,
      sessionId: sid,
      nativeId,
      nativeIds: closed?.nativeIds || [],
      workspaceId: officialWsId,
      wsPath,
      paneKey: '',
      ws: wsName,
      wsTier: wsMeta.tier,
      isLife: wsMeta.isLife,
      title,
      engine: engineLabel,
      engineShort,
      agent: agentNorm,
      tabClosed: true,
      source: 'hard_due_closed',
      seg: 'me',
      phase: closedLive(sid, closed).phase,
      phaseReason: '保留有效硬截止，标签已收起',
      pendingCardKind: '',
      pendingCardCount: 0,
      unverifiedWait: false,
      unverifiedReply: unverifiedReplies.has(key),
      hasNewReply: false,
      pinned: Boolean(pinRec),
      pinnedAt: Number(pinRec?.at) || 0,
      star: dueUrgent,
      zap: false,
      awaited: false,
      waitingPerson: false,
      due: dueLabel,
      dueTs,
      dueUrgent,
      deferUntil: 0,
      next: parsed.summary || parsed.next || '已登记硬截止，点开恢复原会话',
      eta: dueUrgent ? '临期截止' : '硬截止',
      etaMinutes: 2,
      ctxK: 0,
      ctxMax: Math.trunc(CONTEXT_MAX_TOKENS / 1000),
      cacheLeftMin: 0,
      cacheExpiresAt: 0,
      compacted: false,
      waitChannel: '',
      waitPerson: '',
      waitSummary: '',
      waitDays: 0,
      waitSince: 0,
      waitBlocked: false,
      waitAged: false,
      waitOverLimit: false,
      waitUnsent: false,
      unsentStale24h: false,
      aiElapsedMin: 0,
      aiSlow: false,
      aiStartLabel: '',
      activeWorkerCount: 0,
      seen: true,
      autoDismissed: false,
      dismissedAt: 0,
      updatedAt: convAtSec,
      watermark: {
        seq: Number(closed?.effectiveSequence ?? closed?.lastSequence) || 0,
        submitAt: lastSubmitAtSec,
        turnAt: lastTurnAtSec || lastActivityAtSec,
      },
      isFocused: false,
      isExactTab: false,
    });
    existingAfterWoken.add(key);
  }

  // 误关时历史库可能尚未落盘。保留原排序依据，已有截止或回信行则原位合并。
  for (const [key, rec] of Object.entries(pullBackMap)) {
    if (!rec?.closedTab || !key.startsWith('orca_') || liveKeys.has(key)
      || doneMap[key] || deferMap[key] || manualWait[key]) continue;
    const sid = key.slice(5);
    if (!sid || sid.startsWith('term-')) continue;
    if (excludeWorkerBySid(sid)) continue;
    const closed = deferredClosedBySid.get(sid) || closedBySidQuick.get(sid);
    const existing = tasks.find(t => t.id === key);
    if (existing?.seg === 'ai' || (existing && !existing.tabClosed)) continue;
    const [engine, engineShort, agent] = engineLabels(rec.agent || closed?.agent);
    const row = existing || {
      id: key, sessionId: sid, nativeId: rec.nativeId || closed?.nativeId || '',
      title: rec.title || closed?.title || '未命名会话', ws: rec.ws || '',
      workspaceId: rec.workspaceId || closed?.workspaceId || '', wsPath: rec.wsPath || closed?.wsPath || '',
      engine, engineShort, agent, phase: LIVE_PHASE.QUIET, updatedAt: Number(rec.at) || 0,
      ...rec.order, isFocused: false, isExactTab: false,
      watermark: {
        seq: Number(closed?.effectiveSequence ?? closed?.lastSequence ?? rec.seq) || 0,
        submitAt: Number(closed?.lastSubmitAtSec) || Number(rec.submitAt) || 0,
        turnAt: Number(closed?.lastTurnAtSec) || Number(closed?.lastTurnSettledAtSec) || Number(rec.turnAt) || 0,
      },
    };
    Object.assign(row, { seg: 'me', source: 'protected_me_closed', tabClosed: true,
      next: '刚才关了标签，点这里展开操作', pinned: Boolean(pinnedMap[key]), pinnedAt: pinnedMap[key]?.at || 0 });
    if (!existing) tasks.push(row);
  }

  const orphans = [];

  // 历史浏览取已完结和原生库关闭记录，唤醒窗口独立计算。
  const ignoreSearchTitles = searchIgnorePatterns(profile);
  const activeTaskKeys = new Set(tasks.map((t) => t.id));
  const closedBySid = new Map();
  for (const c of recentClosedChats) {
    if (c?.sessionId) closedBySid.set(String(c.sessionId), c);
  }
  const isUnsentClosedChat = (chat) => chat && isBlankUntitledSession({
    ...chat, lastSubmitAtSec: chat.lastSubmitAtSec || chat.lastDirectUserSubmitAtSec || chat.lastTurnAtSec,
  }, { hasPendingCard: nativeAsk(chat), holds: chat.holds });
  const archivedByKey = new Map();
  for (const [key, rec] of Object.entries(doneMap)) {
    if (!key.startsWith('orca_') || !rec || typeof rec !== 'object') continue;
    // 若该会话在点完结后又因新发言自动复活回活跃列表，不再重复出现在已完结里
    if (activeTaskKeys.has(key)) continue;
    const at = Number(rec.at) || 0;
    if (!at) continue;
    const sid = key.slice(5);
    if (excludeWorkerBySid(sid)) continue;
    const liveInfo = liveByKey.get(key);
    const closedInfo = closedBySid.get(sid);
    if (isUnsentClosedChat(closedInfo)) continue;
    const searchHit = searchByStructSid.get(sid);
    const recTitleClean = rec.title && !/^orca_[0-9a-f-]{8,}$/i.test(String(rec.title).trim()) ? String(rec.title).trim() : '';
    const title = String(recTitleClean || liveInfo?.title || closedInfo?.title || searchHit?.title || '').trim();
    if (!title || ignoredTitles.has(title)) continue;
    const rawWsId = String(rec.workspaceId || liveInfo?.workspaceId || closedInfo?.workspaceId || searchHit?.structuredSession?.workspaceId || '');
    const wsPathFromId = extractPathFromWsId(rawWsId, wsById);
    const wsObj = wsById.get(rawWsId) || (wsPathFromId ? wsByPath.get(wsPathFromId) : null) || {};
    const ws = String(
      rec.ws
      || liveInfo?.ws
      || shortWsName(wsObj.path || wsPathFromId || searchHit?.cwd || '', paths.devDir, 'dev'),
    );
    const officialWsId = String(wsObj.id || rawWsId);
    const wsPath = String(wsObj.path || wsPathFromId || closedInfo?.wsPath || searchHit?.cwd || '');
    const [engLabel, , engNorm] = engineLabels(liveInfo?.agent || closedInfo?.agent || searchHit?.agent || rec.agent || rec.engine);
    const nativeId = String(rec.nativeId || liveInfo?.nativeId || closedInfo?.nativeId || searchHit?.sessionId || '');
    const hasStructured = Boolean(sid && !sid.startsWith('term-'));
    archivedByKey.set(key, {
      id: key,
      sessionId: nativeId || sid,
      structuredSessionId: hasStructured ? sid : '',
      workspaceId: officialWsId,
      wsPath,
      ws,
      title,
      engine: engLabel,
      agent: engNorm,
      archivedAt: at,
      source: 'zhixu',
      sourceLabel: rec.closedTab ? '已完结并关标签' : '已完结',
      stillOpen: Boolean(liveInfo),
      // 标签仍开着时「捞回」；已关闭时所有原生聊天（Antigravity/Codex/Claude）及 Codex/Claude 终端均支持「恢复」
      canPullBack: Boolean(liveInfo),
      canResume: !liveInfo && Boolean(officialWsId && (hasStructured || engNorm === 'codex' || engNorm === 'claude')),
    });
  }

  // 原生库直接读取真实关闭记录，也覆盖无「下一步」的会话。
  for (const closed of recentClosedChats) {
    if (!closed || typeof closed !== 'object' || isOrcaBotSession(closed) || isSearchNoiseSession(closed, ignoreSearchTitles)) continue;
    const sid = String(closed.sessionId || '');
    if (!sid) continue;
    const key = `orca_${sid}`;
    if (liveKeys.has(key) || activeTaskKeys.has(key) || archivedByKey.has(key) || excludeWorkerBySid(sid)) continue;
    const title = String(closed.title || '').trim();
    if (isUnsentClosedChat(closed) || !title || ignoredTitles.has(title) || title === 'Home' || isNoiseTitle(title)) continue;
    const updatedTs = normalizeTs(closed.updatedAt, 0);
    if (!updatedTs) continue;
    const rawWsId = String(closed.workspaceId || '');
    if (rawWsId.startsWith('folder:') && title === 'Home') continue;
    const wsPathFromId = extractPathFromWsId(rawWsId, wsById);
    const wsObj = wsById.get(rawWsId) || (wsPathFromId ? wsByPath.get(wsPathFromId) : null) || {};
    const wsPath = String(wsObj.path || wsPathFromId || closed.wsPath || '');
    const ws = shortWsName(wsPath, paths.devDir, 'dev');
    const officialWsId = String(wsObj.id || rawWsId);
    const [engLabel, , engNorm] = engineLabels(closed.agent);
    archivedByKey.set(key, {
      id: key,
      sessionId: closed.nativeId || sid,
      structuredSessionId: sid,
      workspaceId: officialWsId,
      wsPath,
      ws,
      title,
      engine: engLabel,
      agent: engNorm,
      archivedAt: updatedTs,
      source: 'closed',
      sourceLabel: '已关闭标签',
      stillOpen: false,
      canPullBack: false,
      canResume: Boolean(officialWsId),
    });
  }

  for (const hit of recentSearchHits) {
    if (!hit || typeof hit !== 'object') continue;
    const structSid = String(hit?.structuredSession?.sessionId || '');
    const rawSid = String(hit.sessionId || '');
    const sid = structSid || rawSid;
    if (!sid) continue;
    const key = `orca_${sid}`;
    if (liveKeys.has(key) || activeTaskKeys.has(key) || archivedByKey.has(key) || excludeWorkerBySid(sid)) continue;
    const title = String(hit.title || '').trim();
    const cwdStr = String(hit.cwd || '');
    if (!title || ignoredTitles.has(title) || title === 'Home' || isOrcaBotSession(hit) || isOrcaBotSession(hit.structuredSession) || isNoiseTitle(title) || isSearchNoiseSession(hit, ignoreSearchTitles)) continue;
    const updatedTs = normalizeTs(hit.updatedAt, 0);
    if (!updatedTs) continue;
    const [engLabel, , engNorm] = engineLabels(hit.agent);
    const wsId = String(hit?.structuredSession?.workspaceId || resolveWorkspaceForCwd(cwdStr, wsByPath, workspaces)?.id || '');
    const ws = shortWsName(cwdStr, paths.devDir, 'dev');
    archivedByKey.set(key, {
      id: key,
      sessionId: rawSid || sid,
      structuredSessionId: structSid,
      workspaceId: wsId,
      wsPath: cwdStr,
      ws,
      title,
      engine: engLabel,
      agent: engNorm,
      archivedAt: updatedTs,
      source: 'closed',
      sourceLabel: '已关闭标签',
      stillOpen: false,
      canPullBack: false,
      canResume: Boolean(wsId && (structSid || engNorm === 'codex' || engNorm === 'claude')),
    });
  }

  // 每个分组都按同一结构化会话编号取别名，不按展示名关联，也不写回用户意图。
  for (const row of [...tasks, ...archivedByKey.values()]) {
    const sid = row.structuredSessionId ?? row.sessionId;
    const evidence = sid ? sessionEvidence.get(sid.toLowerCase()) : null;
    row.selectedAgent = normalizeAgentId(evidence?.selectedAgent) || row.agent;
    row.selectedEngine = row.selectedAgent === row.agent ? row.engine : engineLabels(row.selectedAgent)[0];
    if (!sid) continue;
    const providerTitle = evidence?.providerTitle || searchByStructSid.get(sid)?.title;
    if (providerTitle && providerTitle !== row.title) row.providerTitle = providerTitle;
  }

  for (const task of tasks) {
    task.readyNotifyPref = userReadyNotifyPref(user, task.id);
    const resolved = resolveTaskReadyNotify(task);
    task.readyNotify = resolved.mode;
    task.readyNotifyAuto = resolved.auto;
    task.notifyOnReady = resolved.mode === 'strong';
  }

  const archivedSessions = Array.from(archivedByKey.values())
    .sort((a, b) => b.archivedAt - a.archivedAt)
    .slice(0, HISTORY_BROWSE_LIMIT);

  // 统一排序：复用 order_policy.mjs（与 Python lib/order_policy.py 和 evals/order/ 共享合同）
  const workTime = typeof payload.workTime === 'boolean' ? payload.workTime : isWorkTime(nowSec);
  const leadSec = typeof payload.leadSec === 'number' ? payload.leadSec : todayLead(nowSec);
  const sortedTasks = sortTasksBySegment(tasks, { now: nowSec, workTime, lead: leadSec });
  tasks.splice(0, tasks.length, ...sortedTasks);

  // 到 07:00 重点翻页 / 18:00 工作与生活时段切换时主动唤醒本地重排
  const nowDt = new Date(nowSec * 1000);
  for (const h of [RETURN_HOUR, EVENING_HOUR]) {
    const boundary = new Date(nowDt.getFullYear(), nowDt.getMonth(), nowDt.getDate(), h, 0, 1, 0).getTime() / 1000;
    if (boundary > nowSec) nextBoundaries.push(boundary);
  }

  const ideaWorkspaces = buildIdeaWorkspaces(workspaces, paths, profile, payload.projects);
  const knownLaunchedSessionSet = new Set();
  const addKnownSid = (val) => {
    const clean = String(val || '').trim().toLowerCase().replace(/^orca_session_id:/, '');
    if (!clean) return;
    knownLaunchedSessionSet.add(clean);
    const bare = clean.replace(/^(orca_|local_|codex:|agy:|wb:)/, '');
    if (bare) {
      knownLaunchedSessionSet.add(bare);
      knownLaunchedSessionSet.add(`orca_${bare}`);
    }
  };
  for (const ag of liveAgents) {
    addKnownSid(ag?.orcaSessionId);
    addKnownSid(ag?.sessionId);
    addKnownSid(ag?.nativeId);
  }
  for (const c of [...recentClosedChats, ...deferredClosedChats, ...backgroundChats, ...historySessions]) {
    addKnownSid(c?.orcaSessionId);
    addKnownSid(c?.sessionId);
    addKnownSid(c?.nativeId);
  }
  for (const t of tasks) {
    addKnownSid(t?.id);
    addKnownSid(t?.sessionId);
    addKnownSid(t?.nativeId);
  }
  for (const a of archivedSessions) {
    addKnownSid(a?.id);
    addKnownSid(a?.sessionId);
    addKnownSid(a?.structuredSessionId);
  }

  const notes = [];
  const doneNotes = [];
  const IDEA_DONE_WINDOW_SEC = 30 * 86400;
  const IDEA_DONE_LIMIT = 30;
  const IDEA_DEADLINE_LEAD_SEC = 24 * 3600;
  let nextIdeaBoundary = Infinity;

  for (const n of rawNotes) {
    if (!n || typeof n !== 'object' || n.deleted) continue;
    const id = String(n.id || '');
    const text = String(n.title || n.text || '').trim();
    if (!id || !text) continue;
    const context = typeof n.context === 'string' ? n.context : String(n.quote || '');
    const folder = inferIdeaFolder(n, paths, profile, ideaWorkspaces);
    const wsName = ideaWsShortName(folder, paths.devDir, ideaWorkspaces);
    const category = inferIdeaCategory(n);
    const launchedSid = String(n.launchedSessionId || '').trim();
    const normLaunched = launchedSid.toLowerCase().replace(/^orca_session_id:/, '');
    const autoLaunched = Boolean(!n.done && normLaunched && knownLaunchedSessionSet.has(normLaunched));

    if (n.done || autoLaunched) {
      const createdTs = Math.trunc(normalizeTs(n.createdAt, 0) || 0);
      const doneTs = Math.trunc(normalizeTs(n.doneAt, 0) || createdTs || 0);
      if (doneTs > 0 && (nowSec - doneTs) > IDEA_DONE_WINDOW_SEC) continue;
      doneNotes.push({
        id,
        text,
        context,
        folder,
        wsName,
        category,
        doneAt: doneTs,
        doneReason: String(n.doneReason || (launchedSid ? '已新开会话处理' : '已手动标记处理')),
        launchedSessionId: launchedSid,
      });
      continue;
    }

    const createdAt = Math.trunc(normalizeTs(n.createdAt, 0) || 0);
    const wakeAt = resolveStoredIdeaWakeTs(n, nowSec);
    const wakeLabel = wakeAt > 0 ? formatWakeAt(wakeAt, nowSec) : '';
    const isDue = Boolean(wakeAt > 0 && wakeAt <= nowSec);
    const acked = Boolean(wakeAt > 0 && Number(n.ackedAt) >= wakeAt);
    const notifiedAt = Math.trunc(normalizeTs(n.notifiedAt, 0) || 0);
    const dueTs = parseIdeaDeadlineTs(n.deadline);
    const dueLabel = dueTs > 0 ? formatIdeaDeadline(dueTs, nowSec) : '';
    const isDeadlineOverdue = dueTs > 0 && dueTs <= nowSec;
    const isDeadlineSoon = dueTs > nowSec && dueTs - nowSec <= IDEA_DEADLINE_LEAD_SEC;
    const deadlineUrgency = isDeadlineOverdue ? 'overdue' : (isDeadlineSoon ? 'soon' : '');
    for (const boundary of [dueTs - IDEA_DEADLINE_LEAD_SEC, dueTs]) {
      if (boundary > nowSec) {
        nextBoundaries.push(boundary);
        nextIdeaBoundary = Math.min(nextIdeaBoundary, boundary);
      }
    }

    if (wakeAt > nowSec) {
      nextBoundaries.push(wakeAt);
    }

    notes.push({
      id,
      text,
      context,
      folder,
      wsName,
      category,
      sourceLabel: inferIdeaSourceLabel(n),
      createdAt,
      wakeAt,
      wakeLabel,
      isDue,
      acked,
      notifiedAt,
      due: String(n.deadline || ''),
      dueTs,
      dueLabel,
      isDeadlineSoon,
      isDeadlineOverdue,
      deadlineUrgency,
    });
  }

  const rank = (x) => {
    if (x.isDeadlineOverdue || x.isDue) return 0;
    if (x.isDeadlineSoon) return 1;
    return x.wakeAt === 0 ? 2 : 3;
  };
  const orderTime = (x) => (x.isDeadlineOverdue || (x.isDeadlineSoon && !x.isDue) ? x.dueTs : x.wakeAt);
  notes.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return (orderTime(a) - orderTime(b)) || (b.createdAt - a.createdAt);
  });

  doneNotes.sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  if (doneNotes.length > IDEA_DONE_LIMIT) doneNotes.length = IDEA_DONE_LIMIT;

  const dueIdeaCount = notes.filter((n) => n.isDue && !n.acked).length;
  const hasDueIdeas = dueIdeaCount > 0;
  const deadlineSoonIdeaCount = notes.filter((n) => n.isDeadlineSoon).length;
  const deadlineOverdueIdeaCount = notes.filter((n) => n.isDeadlineOverdue).length;
  const ideaLampState = deadlineOverdueIdeaCount ? 'overdue'
    : hasDueIdeas ? 'due' : deadlineSoonIdeaCount ? 'soon' : '';

  const { meetings, hiddenCnt, fetchedAt } = loadMeetings(paths, user, nowSec);
  const candidates = loadCandidates(paths);

  for (const m of meetings) {
    if (!m.hidden) {
      if (m.start - 300 > nowSec) nextBoundaries.push(m.start - 300);
      if (m.start > nowSec) nextBoundaries.push(m.start);
      if (m.end > nowSec) nextBoundaries.push(m.end + 1);
    }
  }
  if (fetchedAt > 0 && fetchedAt + 180 > nowSec) {
    nextBoundaries.push(fetchedAt + 185);
  }

  // 闹钟只管精确时间边界 + 轻兜底（降级模式缩短至 15 秒，正常全事件模式按运行态 45 秒 / 空闲 300 秒）
  const hasWorking = tasks.some((t) => t.seg === 'ai');
  const maxIdleMs = sourceHealth.degraded ? 15_000 : (hasWorking ? 45_000 : 300_000);
  let nextAlarmMs = maxIdleMs;
  for (const ts of nextBoundaries) {
    const deltaMs = Math.ceil((ts - nowSec) * 1000);
    if (deltaMs >= 5000 && deltaMs < nextAlarmMs) {
      nextAlarmMs = deltaMs;
    }
  }
  nextAlarmMs = Math.max(10_000, Math.min(maxIdleMs, nextAlarmMs));
  // 临界前几秒收到其他事件重排时，保留灵感截止闹钟，避免被空闲兜底推迟。
  nextAlarmMs = Math.min(nextAlarmMs, Math.ceil((nextIdeaBoundary - nowSec) * 1000));

  const alerts = [];
  if (wechatHealth.nextStaleAt) {
    nextAlarmMs = Math.min(nextAlarmMs, Math.max(1000, Math.ceil((wechatHealth.nextStaleAt - nowSec) * 1000) + 1));
  }
  if (wechatHealth.issue) {
    alerts.push({ level: 'bad', code: 'wechat_health', text: wechatHealth.issue, lastOkAt: wechatHealth.alertLastOkAt });
  }
  const stopStatus = readJson(paths.replyWatchStopPath, null);
  const failedStops = new Set(Array.isArray(stopStatus?.failedWaitIds) ? stopStatus.failedWaitIds : []);
  if (openWaits.some(wait => isWechatWait(wait) && failedStops.has(String(wait.wait_id || wait.id)))) {
    alerts.push({ level: 'bad', code: 'wechat_stop_failed', text: '微信停盯未确认，请重试原操作' });
  }
  if (sourceHealth.degraded) {
    alerts.push({
      level: 'warn',
      code: 'source_degraded',
      text: `原生状态库暂不可用（${sourceHealth.reason || '结构变化'}），已自动降级兼容模式`,
    });
  }

  return {
    ok: true,
    generatedAt: nowSec,
    hasReplyWatchTool: Boolean(paths.replyWatchTool),
    focusedSessionId,
    focusedTabNonChat: nonChatActiveTab,
    htmlBrowserWorktreeId: nonChatActiveTab ? profileFocus.activeBrowserTab?.worktreeId || '' : '',
    linkedHtmlSession: nonChatActiveTab && (!activeTabType || activeTabType === 'browser')
      ? linkHtmlSession(tasks, archivedByKey, profileFocus.activeBrowserTab?.url, payload.htmlLinkedSession) : null,
    activeWorktreeId,
    tasks,
    archivedSessions,
    notes,
    doneNotes,
    hasDueIdeas,
    dueIdeaCount,
    deadlineSoonIdeaCount,
    deadlineOverdueIdeaCount,
    ideaLampState,
    ideaWorkspaces,
    meetings,
    hiddenMeetingCount: hiddenCnt,
    candidates,
    orphanClosings: orphans,
    nextAlarmMs,
    meetingsStale: (nowSec - fetchedAt) >= 180,
    sourceHealth,
    alerts,
  };
}

function watermarkFields(data) {
  const wm = data?.watermark && typeof data.watermark === 'object' ? data.watermark : data;
  const out = {};
  if (typeof wm?.seq === 'number' && wm.seq > 0) out.seq = wm.seq;
  if (typeof wm?.submitAt === 'number' && wm.submitAt > 0) out.submitAt = wm.submitAt;
  if (typeof wm?.turnAt === 'number' && wm.turnAt > 0) out.turnAt = wm.turnAt;
  return out;
}

export function mutateUserAction(paths, action, data = {}, nowSec = Date.now() / 1000) {
  const key = String(data.id || '');
  const wm = watermarkFields(data);

  if (action === 'toggle_star') {
    const star = withUserLock(paths, (u) => {
      const ov = (u['覆盖'] = u['覆盖'] && typeof u['覆盖'] === 'object' ? u['覆盖'] : {});
      const cur = ov[key] && typeof ov[key] === 'object' ? { ...ov[key] } : {};
      const nextStar = typeof data.target === 'boolean'
        ? data.target
        : (focusOverride(cur, nowSec) !== '是');
      cur['重点'] = nextStar ? '是' : '否';
      cur.at = nowSec;
      cur['重点at'] = nowSec;
      ov[key] = cur;
      if (nextStar && u.ready_notify_mode?.[key] === 'normal') delete u.ready_notify_mode[key];
      return nextStar;
    });
    return { ok: true, star };
  }

  if (action === 'toggle_pin') {
    const pinned = withUserLock(paths, (u) => {
      const pm = (u['Orca置顶'] = u['Orca置顶'] && typeof u['Orca置顶'] === 'object' ? u['Orca置顶'] : {});
      if (pm[key]) {
        delete pm[key];
        if (u.ready_notify_mode?.[key] === 'normal') {
          const due = u['截止']?.[key];
          const [, dueUrgent] = fmtDue(due?.ts, String(due?.text || ''), nowSec);
          const hasActiveDue = (Number(due?.at) || 0) > (Number(u['截止撤销']?.[key]?.at) || 0);
          const ov = u['覆盖']?.[key] || {};
          const focus = focusOverride(ov, nowSec);
          const stillStarred = focus ? focus === '是'
            : Boolean(data.stillStarred || (hasActiveDue && dueUrgent && ov['损失'] !== '一般'));
          if (!stillStarred) delete u.ready_notify_mode[key];
        }
        return false;
      }
      pm[key] = { at: nowSec };
      if (u.ready_notify_mode?.[key] === 'normal') delete u.ready_notify_mode[key];
      return true;
    });
    return { ok: true, pinned };
  }

  if (action === 'set_ready_notify' || action === 'toggle_ready_notify') {
    if (!key || Object.hasOwn(Object.prototype, key) || key === 'prototype') return { ok: false };
    const toggle = action === 'toggle_ready_notify';
    if (!toggle && !['default', 'strong', 'mute'].includes(data.mode)) return { ok: false };
    const readyNotify = withUserLock(paths, u => {
      const autoStrong = Boolean(data.autoStrong || u['Orca置顶']?.[key] || focusOverride(u['覆盖']?.[key], nowSec) === '是');
      let mode = data.mode;
      if (toggle) {
        const current = resolveTaskReadyNotify({ pinned: autoStrong, readyNotifyPref: userReadyNotifyPref(u, key) });
        mode = current.mode === 'strong' ? 'default' : 'strong';
      }
      const stored = mode === 'default' && autoStrong ? 'normal' : mode;
      const modes = u.ready_notify_mode;
      if (stored !== 'default') {
        if (!modes || typeof modes !== 'object' || Array.isArray(modes)) u.ready_notify_mode = {};
        u.ready_notify_mode[key] = stored;
      } else if (modes && typeof modes === 'object') {
        delete modes[key];
      }
      if (u.notify_on_ready && typeof u.notify_on_ready === 'object') delete u.notify_on_ready[key];
      return mode;
    });
    return toggle ? { ok: true, notifyOnReady: readyNotify === 'strong' } : { ok: true, readyNotify };
  }

  if (action === 'defer') {
    const label = String(data.untilLabel || '有空再说');
    const untilTs = computeUntil(label, nowSec);
    withUserLock(paths, (u) => {
      const dm = (u['放一放'] = u['放一放'] && typeof u['放一放'] === 'object' ? u['放一放'] : {});
      dm[key] = {
        at: nowSec,
        until: untilTs,
        label,
        ...(data.title ? { title: String(data.title) } : {}),
        ...(data.ws ? { ws: String(data.ws) } : {}),
        ...(data.workspaceId ? { workspaceId: String(data.workspaceId) } : {}),
        ...(data.engine ? { engine: String(data.engine) } : {}),
        ...(data.nativeId ? { nativeId: String(data.nativeId) } : {}),
        ...(data.closedTab ? { closedTab: true } : {}),
        ...wm,
      };
      for (const field of ['转等别人回', '捞回']) {
        if (u[field] && typeof u[field] === 'object') delete u[field][key];
      }
    });
    return { ok: true, label, until: untilTs };
  }

  if (action === 'move_wait') {
    withUserLock(paths, (u) => {
      const wmMap = (u['转等别人回'] = u['转等别人回'] && typeof u['转等别人回'] === 'object' ? u['转等别人回'] : {});
      wmMap[key] = {
        at: nowSec,
        ...(data.title ? { title: String(data.title) } : {}),
        ...(data.ws ? { ws: String(data.ws) } : {}),
        ...(data.workspaceId ? { workspaceId: String(data.workspaceId) } : {}),
        ...(data.engine ? { engine: String(data.engine) } : {}),
        ...(data.nativeId ? { nativeId: String(data.nativeId) } : {}),
        ...(data.closedTab ? { closedTab: true } : {}),
        ...wm,
      };
      for (const field of ['放一放', '捞回']) {
        if (u[field] && typeof u[field] === 'object') delete u[field][key];
      }
    });
    return { ok: true };
  }

  if (action === 'mark_closed_tab') {
    const field = data.field === '转等别人回' ? '转等别人回' : '放一放';
    let marked = false;
    withUserLock(paths, (u) => {
      const rec = u?.[field]?.[key];
      if (!rec || typeof rec !== 'object') return;
      if (data.at == null || rec.at == null || Number(rec.at) !== Number(data.at)) return;
      rec.closedTab = true;
      marked = true;
    });
    return { ok: true, marked };
  }

  if (action === 'pull_back') {
    withUserLock(paths, (u) => {
      const savedDue = u['完成']?.[key]?.savedDue;
      for (const field of ['放一放', '转等别人回', '完成']) {
        if (u[field] && typeof u[field] === 'object') delete u[field][key];
      }
      if (savedDue && typeof savedDue === 'object') {
        const dm = (u['截止'] = u['截止'] && typeof u['截止'] === 'object' ? u['截止'] : {});
        if (!dm[key]) dm[key] = savedDue;
      }
      if (data.keepClosing === true) {
        if (u['捞回'] && typeof u['捞回'] === 'object') delete u['捞回'][key];
      } else {
        const back = (u['捞回'] = u['捞回'] && typeof u['捞回'] === 'object' ? u['捞回'] : {});
        back[key] = { at: nowSec, ...wm, ...(data.closedTab ? {
          closedTab: true, title: data.title, ws: data.ws, workspaceId: data.workspaceId,
          wsPath: data.wsPath, agent: data.agent, nativeId: data.nativeId, order: data.order,
        } : {}) };
      }
    });
    return { ok: true };
  }

  if (action === 'set_due') {
    const dueText = String(data.dueText || '').trim();
    return withUserLock(paths, (u) => {
      const dm = (u['截止'] = u['截止'] && typeof u['截止'] === 'object' ? u['截止'] : {});
      const dc = (u['截止撤销'] = u['截止撤销'] && typeof u['截止撤销'] === 'object' ? u['截止撤销'] : {});
      const cancelled = !dueText || dueText === '取消截止';
      const ts = cancelled ? null : parseDueTs(dueText, nowSec);
      if (cancelled) {
        delete dm[key];
        dc[key] = { at: nowSec };
      } else {
        dm[key] = { at: nowSec, ts, text: dueText };
      }
      const [, dueUrgent] = fmtDue(ts, cancelled ? '' : dueText, nowSec);
      const star = resolveTaskStar(u, key, u['覆盖']?.[key] || {}, data.title, data.updatedAt, dueUrgent, nowSec);
      return { ok: true, due: dueText, dueUrgent, star };
    });
  }

  if (action === 'settle_archive') {
    withUserLock(paths, (u) => {
      const prevDue = u['截止'] && typeof u['截止'] === 'object' && u['截止'][key] && typeof u['截止'][key] === 'object'
        ? { ...u['截止'][key] }
        : null;
      const done = (u['完成'] = u['完成'] && typeof u['完成'] === 'object' ? u['完成'] : {});
      done[key] = {
        at: nowSec,
        by: String(data.by || 'orca-zhixu'),
        title: String(data.title || ''),
        ws: String(data.ws || ''),
        workspaceId: String(data.workspaceId || ''),
        engine: String(data.engine || ''),
        nativeId: String(data.nativeId || ''),
        closedTab: Boolean(data.closedTab),
        ...(prevDue ? { savedDue: prevDue } : {}),
        ...wm,
      };
      for (const field of ['放一放', '转等别人回', '截止', 'Orca置顶', '捞回', 'ready_notify_mode', 'notify_on_ready']) {
        if (u[field] && typeof u[field] === 'object') delete u[field][key];
      }
      const override = u['覆盖']?.[key];
      if (override && typeof override === 'object') {
        delete override['重点'];
        if (Object.keys(override).length === 0) delete u['覆盖'][key];
      }
    });
    const orph = readJson(paths.orphanFile, {});
    if (orph && typeof orph === 'object' && key in orph) {
      delete orph[key];
      atomicWriteJson(paths.orphanFile, orph);
    }
    return { ok: true };
  }

  if (action === 'mark_seen') {
    const sm = readJson(paths.seenFile, {});
    sm[key] = { at: nowSec, ...wm };
    atomicWriteJson(paths.seenFile, sm);
    return { ok: true };
  }

  if (action === 'unmark_seen') {
    const sm = readJson(paths.seenFile, {});
    sm[key] = { at: nowSec, unseen: true, ...wm };
    atomicWriteJson(paths.seenFile, sm);
    return { ok: true };
  }

  if (action === 'mark_compacted') {
    const cm = readJson(paths.compactFile, {});
    cm[key] = { at: nowSec, engine: String(data.engine || ''), ...wm };
    atomicWriteJson(paths.compactFile, cm);
    return { ok: true };
  }

  if (action === 'add_idea') {
    const title = String(data.title ?? data.text ?? '').trim();
    if (!title) return { ok: false, error: 'empty text', message: '先写一句想法' };
    const context = String(data.context ?? '').trim();
    let wakeTs = 0;
    let wakeLabel = '';
    if (data.wakeAt !== undefined && data.wakeAt !== null && String(data.wakeAt).trim() !== '' && data.wakeAt !== 0 && data.wakeAt !== '0') {
      const parsed = parseIdeaWakeAt(data.wakeAt, nowSec);
      if (!parsed.ok) {
        return {
          ok: false,
          reason: parsed.reason,
          message: '没看懂提醒时间，请换个写法',
        };
      }
      wakeTs = parsed.ts;
      wakeLabel = parsed.label;
    }
    const folder = inferIdeaFolder({ title, context, folder: data.folder }, paths, undefined, data.ideaWorkspaces);
    const hasExplicitFolder = Boolean(String(data.folder || '').trim());
    const category = inferIdeaCategory({ title, context, category: data.category });
    const createdSec = Math.trunc(nowSec);
    const nid = withUserLock(paths, (u) => {
      if (!Array.isArray(u['念头'])) u['念头'] = [];
      const existing = new Set(u['念头'].map((x) => String(x?.id || '')));
      let candidate = `n-${createdSec}-${crypto.randomBytes(2).toString('hex')}`;
      while (existing.has(candidate)) {
        candidate = `n-${createdSec}-${crypto.randomBytes(2).toString('hex')}`;
      }
      const entry = {
        id: candidate,
        title,
        context,
        ...(hasExplicitFolder ? { folder } : {}),
        category,
        createdAt: createdSec,
        source: String(data.source || 'manual'),
        ...(wakeTs > 0 ? { wakeAt: wakeTs } : {}),
      };
      u['念头'].unshift(entry);
      return candidate;
    });
    return { ok: true, id: nid, wakeAt: wakeTs, wakeLabel, folder, category };
  }

  if (action === 'update_idea') {
    const nid = String(data.id || '');
    if (!nid) return { ok: false, error: 'missing_id', message: '未找到该条灵感' };
    let wakeChanged = false;
    let nextWakeTs = 0;
    let nextWakeLabel = '';
    if (data.clearWake === true || data.wakeAt === 0 || data.wakeAt === '0' || data.wakeAt === '') {
      wakeChanged = true;
      nextWakeTs = 0;
    } else if (data.wakeAt !== undefined && data.wakeAt !== null) {
      const parsed = parseIdeaWakeAt(data.wakeAt, nowSec);
      if (!parsed.ok) {
        return {
          ok: false,
          reason: parsed.reason,
          message: '没看懂提醒时间，请换个写法',
        };
      }
      wakeChanged = true;
      nextWakeTs = parsed.ts;
      nextWakeLabel = parsed.label;
    }
    if (data.title !== undefined || data.text !== undefined) {
      const nextTitle = String(data.title ?? data.text ?? '').trim();
      if (!nextTitle) return { ok: false, error: 'empty_title', message: '标题不能为空' };
    }

    const updated = withUserLock(paths, (u) => {
      if (!Array.isArray(u['念头'])) return false;
      const target = u['念头'].find((n) => n && typeof n === 'object' && String(n.id) === nid);
      if (!target) return false;
      if (data.title !== undefined || data.text !== undefined) {
        target.title = String(data.title ?? data.text ?? '').trim();
        delete target.text;
      }
      if (data.context !== undefined) {
        target.context = String(data.context ?? '').trim();
      }
      if (data.folder !== undefined) {
        if (String(data.folder || '').trim()) {
          target.folder = inferIdeaFolder({ ...target, folder: data.folder }, paths, undefined, data.ideaWorkspaces);
        } else {
          delete target.folder;
        }
      }
      if (data.category !== undefined && IDEA_CATEGORIES.includes(String(data.category))) {
        target.category = String(data.category);
      }
      if (wakeChanged) {
        if (nextWakeTs > 0) {
          target.wakeAt = nextWakeTs;
        } else {
          delete target.wakeAt;
        }
        delete target.at;
        delete target.cancelledWakeAt;
        delete target.notifiedAt;
        delete target.ackedAt;
      }
      target.updatedAt = Math.trunc(nowSec);
      return true;
    });
    if (!updated) return { ok: false, error: 'not_found', message: '未找到该条灵感' };
    return { ok: true, id: nid, ...(wakeChanged ? { wakeAt: nextWakeTs, wakeLabel: nextWakeLabel } : {}) };
  }

  if (action === 'complete_idea') {
    const nid = String(data.id || '');
    const reason = String(data.reason || '已手动标记处理');
    const ok = withUserLock(paths, (u) => {
      if (!Array.isArray(u['念头'])) return false;
      const target = u['念头'].find((n) => n && typeof n === 'object' && String(n.id) === nid);
      if (!target) return false;
      const prevWake = resolveStoredIdeaWakeTs(target, nowSec);
      target.done = true;
      target.doneAt = Math.trunc(nowSec);
      target.doneReason = reason;
      if (prevWake > 0) {
        target.cancelledWakeAt = prevWake;
      }
      delete target.wakeAt;
      delete target.at;
      return true;
    });
    if (!ok) return { ok: false, error: 'not_found', message: '未找到该条灵感' };
    return { ok: true, id: nid };
  }

  if (action === 'mark_idea_launched') {
    const nid = String(data.id || '');
    const sessionId = String(data.sessionId || '');
    const ok = withUserLock(paths, (u) => {
      if (!Array.isArray(u['念头'])) return false;
      const target = u['念头'].find((n) => n && typeof n === 'object' && String(n.id) === nid);
      if (!target) return false;
      const prevWake = resolveStoredIdeaWakeTs(target, nowSec);
      target.done = true;
      target.doneAt = Math.trunc(nowSec);
      target.doneReason = '已新开会话处理';
      target.launchedSessionId = sessionId;
      if (prevWake > 0) {
        target.cancelledWakeAt = prevWake;
      }
      delete target.wakeAt;
      delete target.at;
      return true;
    });
    if (!ok) return { ok: false, error: 'not_found', message: '未找到该条灵感' };
    return { ok: true, id: nid, sessionId };
  }

  if (action === 'restore_idea') {
    const nid = String(data.id || '');
    const ok = withUserLock(paths, (u) => {
      if (!Array.isArray(u['念头'])) return false;
      const target = u['念头'].find((n) => n && typeof n === 'object' && String(n.id) === nid);
      if (!target) return false;
      delete target.done;
      delete target.doneAt;
      delete target.doneReason;
      delete target.launchedSessionId;
      delete target.deleted;
      const prevWake = Number(target.cancelledWakeAt) || 0;
      if (prevWake > nowSec) {
        target.wakeAt = Math.trunc(prevWake);
        delete target.notifiedAt;
        delete target.ackedAt;
      }
      delete target.cancelledWakeAt;
      return true;
    });
    if (!ok) return { ok: false, error: 'not_found', message: '未找到该条灵感' };
    return { ok: true, id: nid };
  }

  if (action === 'ack_due_ideas') {
    const ackedCount = withUserLock(paths, (u) => {
      if (!Array.isArray(u['念头'])) return 0;
      let cnt = 0;
      for (const n of u['念头']) {
        if (!n || typeof n !== 'object' || n.done || n.deleted) continue;
        const wTs = resolveStoredIdeaWakeTs(n, nowSec);
        if (wTs > 0 && wTs <= nowSec) {
          n.ackedAt = Math.trunc(nowSec);
          cnt += 1;
        }
      }
      return cnt;
    });
    return { ok: true, count: ackedCount };
  }

  if (action === 'mark_idea_notified') {
    const nid = String(data.id || '');
    const ok = withUserLock(paths, (u) => {
      if (!Array.isArray(u['念头'])) return false;
      const target = u['念头'].find((n) => n && typeof n === 'object' && String(n.id) === nid);
      if (!target) return false;
      target.notifiedAt = Math.trunc(nowSec);
      return true;
    });
    return { ok: Boolean(ok), id: nid };
  }

  if (action === 'consume_idea') {
    const nid = String(data.id || '');
    const prompt = withUserLock(paths, (u) => {
      let found = String(data.text || '').trim();
      if (Array.isArray(u['念头'])) {
        for (const n of u['念头']) {
          if (n && typeof n === 'object' && String(n.id) === nid) {
            n.done = true;
            n.doneAt = Math.trunc(nowSec);
            n.doneReason = String(n.doneReason || '已新开会话处理');
            if (!found) found = String(n.title || '').trim();
          }
        }
      }
      return found;
    });
    return { ok: Boolean(prompt), prompt };
  }

  if (action === 'delete_idea') {
    const nid = String(data.id || '');
    withUserLock(paths, (u) => {
      if (Array.isArray(u['念头'])) {
        for (const n of u['念头']) {
          if (n && typeof n === 'object' && String(n.id) === nid) n.deleted = true;
        }
      }
    });
    return { ok: true };
  }

  if (action === 'hide_meeting') {
    const mid = String(data.id || '');
    withUserLock(paths, (u) => {
      const hm = (u['日程隐藏'] = u['日程隐藏'] && typeof u['日程隐藏'] === 'object' ? u['日程隐藏'] : {});
      hm[mid] = { at: nowSec, end: Number(data.end) || (nowSec + 3600), title: String(data.title || '') };
    });
    return { ok: true };
  }

  if (action === 'unhide_meeting') {
    const mid = String(data.id || '');
    withUserLock(paths, (u) => {
      if (u['日程隐藏'] && typeof u['日程隐藏'] === 'object') {
        delete u['日程隐藏'][mid];
      }
    });
    return { ok: true };
  }

  if (action === 'restore_meetings') {
    withUserLock(paths, (u) => { u['日程隐藏'] = {}; });
    return { ok: true };
  }

  return { ok: false, error: `unknown action: ${action}` };
}
