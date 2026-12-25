/**
 * 知序 Orca 侧边栏统一排序策略（纯函数，零 I/O，零模型调用）。
 *
 * 与 Python `lib/order_policy.py` 共用同一份规格与跨端测试集 `evals/order/contract.json`、`pairwise.json`。
 * 排序阶梯（等我动手）：
 *   0. 置顶（📌，后置顶在前）
 *   1. 紧急截止（已过点 → 今日更早钟点；超提前量不插队）
 *   2. 今日重点（★，手动当日有效 07:00 翻页；手动「取消重点」压过临期和早间巡检）
 *   3. 念头挂在同档会话之后
 *   4. 真实有人在等（待发话术 / 等待账 await_mine / 明确有人等，绝不把所有「待我」算成有人等）
 *   5. 工作 / 生活时段（中国大陆工作日 18:00 前工作在前，下班后与节假日/周末生活在前）
 *   6. 工作区权重（客户仓 0 ＞ 工具与公共仓 1 ＞ 个人生活仓 2）
 *   7. 同档预计耗时短的在前（⚡ 半路卡住＝1 分钟；标很费脑＝15 分钟；未写＝5 分钟）
 *   8. 同档等得越久越靠前（since 升序）→ 键名兜底
 */

export const UNKNOWN_MINUTES = 5;
export const RETURN_HOUR = 7;
export const EVENING_HOUR = 18;
export const BADGE_LEAD_SEC = 3600;
export const LONG_RUNNING_MIN = 40;

export const WS_CLIENT = 0;
export const WS_TOOL = 1;
export const WS_PERSONAL = 2;

const DEFAULT_CLIENT_PREFIXES = [];
const DEFAULT_CLIENT_SHORTS = [];
const DEFAULT_TOOL_SUBS = ['tools', 'scripts', 'docs'];
const DEFAULT_LIFE_SUBS = ['life', 'trips', 'people', 'gear', 'games'];

function parseNames(value, fallback) {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? [value] : fallback;
  return [...new Set(items.filter(item => typeof item === 'string')
    .flatMap(item => item.split(/[,，\r\n]+/))
    .map(item => item.trim().toLowerCase()).filter(Boolean))];
}

export function parseWorkspaceRules(input = {}) {
  const config = typeof input === 'string' || Array.isArray(input)
    ? { clientPrefixes: input }
    : input || {};
  return {
    clientPrefixes: parseNames(config.clientWorkspacePrefixes ?? config.clientPrefixes, DEFAULT_CLIENT_PREFIXES),
    clientShorts: parseNames(config.clientShorts, DEFAULT_CLIENT_SHORTS),
    toolSubs: parseNames(config.toolWorkspaceNames ?? config.toolSubs, DEFAULT_TOOL_SUBS),
    lifeSubs: parseNames(config.lifeWorkspaceNames ?? config.lifeSubs, DEFAULT_LIFE_SUBS),
  };
}

const DEFAULT_WORKSPACE_RULES = parseWorkspaceRules();

function expandRanges(year, ranges) {
  const out = new Set();
  for (const [startMd, endMd] of ranges) {
    const [sm, sd] = startMd.split('-').map(Number);
    const [em, ed] = endMd.split('-').map(Number);
    const cur = new Date(year, sm - 1, sd, 12, 0, 0, 0);
    const end = new Date(year, em - 1, ed, 12, 0, 0, 0);
    while (cur.getTime() <= end.getTime()) {
      const m = String(cur.getMonth() + 1).padStart(2, '0');
      const d = String(cur.getDate()).padStart(2, '0');
      out.add(`${m}-${d}`);
      cur.setDate(cur.getDate() + 1);
    }
  }
  return out;
}

// 与 lib/attention_core.py 的 CN_HOLIDAYS / CN_WORKDAYS 保持完全一致
export const CN_HOLIDAYS = {
  2026: expandRanges(2026, [
    ['01-01', '01-03'],
    ['02-15', '02-23'],
    ['04-04', '04-06'],
    ['05-01', '05-05'],
    ['06-19', '06-21'],
    ['09-25', '09-27'],
    ['10-01', '10-07'],
  ]),
};

export const CN_WORKDAYS = {
  2026: new Set(['01-04', '02-14', '02-28', '05-09', '09-20', '10-10']),
};

function num(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function isWorkday(nowSec = Date.now() / 1000) {
  const dt = new Date(nowSec * 1000);
  const year = dt.getFullYear();
  const md = `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  const day = dt.getDay(); // 0=Sun..6=Sat
  const hol = CN_HOLIDAYS[year];
  if (!hol) return day >= 1 && day <= 5;
  if (hol.has(md)) return false;
  if (CN_WORKDAYS[year]?.has(md)) return true;
  return day >= 1 && day <= 5;
}

export function isWorkTime(nowSec = Date.now() / 1000) {
  const dt = new Date(nowSec * 1000);
  return isWorkday(nowSec) && dt.getHours() < EVENING_HOUR;
}

export function dayStart(nowSec = Date.now() / 1000) {
  const shifted = new Date((nowSec - RETURN_HOUR * 3600) * 1000);
  const dt = new Date(shifted.getFullYear(), shifted.getMonth(), shifted.getDate(), RETURN_HOUR, 0, 0, 0);
  return dt.getTime() / 1000;
}

export function todayLead(nowSec = Date.now() / 1000) {
  const dt = new Date(nowSec * 1000);
  const nextMidnight = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate() + 1, 0, 0, 0, 0).getTime() / 1000;
  return Math.max(BADGE_LEAD_SEC, nextMidnight - nowSec);
}

/**
 * 手动重点加减（当日 07:00 翻页有效）：返回 '是' | '否' | null。
 */
export function focusOverride(ov, nowSec = Date.now() / 1000) {
  if (!ov || typeof ov !== 'object') return null;
  const mine = ov['重点'];
  if (mine !== '是' && mine !== '否') return null;
  const at = num(ov['重点at'] ?? ov.at, 0);
  return at >= dayStart(nowSec) ? mine : null;
}

/**
 * 判断是否当天早间 7 点巡检（自动带 ★，除非当天手动取消）。
 */
export function isTodayMorningPatrol(title, refTs, nowSec = Date.now() / 1000) {
  const t = String(title || '');
  if (!t) return false;
  const isPatrol = t.includes('每日巡检·早间7点') || t.includes('每日巡检');
  if (!isPatrol) return false;
  const start = dayStart(nowSec);
  const ts = num(refTs, 0);
  if (ts > 0 && ts < start) return false;
  // 若有日期后缀（如 12-23），与当天一致；否则只要更新于今天 07:00 之后即算
  const dt = new Date(start * 1000);
  const todayMd = `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  const m = /(\d{2}-\d{2})/.exec(t);
  if (m && m[1] !== todayMd) return false;
  return t.includes('早间') || t.includes('7点') || !t.includes('午间') && !t.includes('晚间');
}

/**
 * 归一化工作区归属：客户仓(0) > 工具/公共仓(1) > 个人生活仓(2)。
 */
export function classifyWorkspace(wsPath = '', wsName = '', devDir = '', workspaceRules = null, project = '') {
  const { clientPrefixes, clientShorts, toolSubs, lifeSubs } = workspaceRules || DEFAULT_WORKSPACE_RULES;
  const rawPath = String(wsPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const rawDev = String(devDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
  let rel = '';

  if (rawPath) {
    if (rawDev && (rawPath === rawDev || rawPath.startsWith(`${rawDev}/`))) {
      rel = rawPath === rawDev ? '' : rawPath.slice(rawDev.length + 1);
    } else {
      const idx = rawPath.indexOf('/dev/');
      if (idx >= 0) rel = rawPath.slice(idx + 5);
      else if (!wsName && !rawPath.endsWith('/dev')) rel = rawPath.split('/').pop();
    }
  }
  if (!rel && wsName) {
    rel = String(wsName).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (rel === 'dev') rel = '';
  }

  const isolatedRepo = /(?:^|\/)\.worktrees\/([^/]+)\//i.exec(rawPath)?.[1];
  if (isolatedRepo) {
    const projectName = typeof project === 'string' ? project : project?.name;
    const candidates = [projectName, isolatedRepo].filter(Boolean).map(name => name.toLowerCase());
    if (candidates.some(name => clientPrefixes.includes(name) || clientShorts.includes(name))) {
      return { tier: WS_CLIENT, isLife: false, label: 'client' };
    }
    rel = isolatedRepo;
  }
  const parts = rel ? rel.split('/').filter(Boolean) : [];
  const top = (parts[0] || '').toLowerCase();
  const sub = (parts[1] || '').toLowerCase();

  if (clientPrefixes.includes(top) || (parts.length === 1 && clientShorts.includes(top))) {
    return { tier: WS_CLIENT, isLife: false, label: 'client' };
  }
  if (top === 'personal') {
    if (!sub || lifeSubs.includes(sub)) {
      return { tier: WS_PERSONAL, isLife: true, label: 'personal' };
    }
    if (toolSubs.includes(sub)) {
      return { tier: WS_TOOL, isLife: false, label: 'tool' };
    }
    // personal 下未登记子目录默认按个人生活处理
    return { tier: WS_PERSONAL, isLife: true, label: 'personal' };
  }
  if (lifeSubs.includes(top)) {
    return { tier: WS_PERSONAL, isLife: true, label: 'personal' };
  }
  return { tier: WS_TOOL, isLife: false, label: 'tool' };
}

/**
 * 从「下一步」或 eta 文本提取预计耗时（分钟）。
 * 与 lib/attention_core.py::need_minutes 口径一致：
 * 念头=5，标很费脑=15，半路卡住(⚡)=1，解析「约 N 分钟/小时」，缺省=UNKNOWN_MINUTES(5)。
 */
export function parseEtaMinutes(etaText = '', nextText = '', { zap = false, costHeavy = false, isNote = false } = {}) {
  if (isNote) return UNKNOWN_MINUTES;
  if (costHeavy) return 15;
  if (zap) return 1;
  const src = `${etaText || ''} ${nextText || ''}`;
  const m = /约\s*(\d{1,3})\s*(分钟|小时)/.exec(src);
  if (m) {
    const val = Number(m[1]);
    if (Number.isFinite(val) && val > 0) {
      return m[2] === '小时' ? val * 60 : val;
    }
  }
  return UNKNOWN_MINUTES;
}

/**
 * 「等我动手」主队列排序键（13 元组，与 Python lib/order_policy.py::wait_key 一一对应）。
 */
export function waitKey(it, { now, workTime, minutes = null, lead = BADGE_LEAD_SEC } = {}) {
  const pin = Boolean(it.pinned ?? it.pin ?? it._pin);
  const note = Boolean(it.isNote ?? it.is_note ?? it._isnote);
  const life = Boolean(it.isLife ?? it.life ?? it._life);
  const focus = Boolean(it.star ?? it.focus ?? it._focus);
  const awaited = Boolean(it.awaited ?? it._awaited);
  const dlRaw = it.dueTs ?? it.dl ?? it._dl;
  const hasDl = typeof dlRaw === 'number' && Number.isFinite(dlRaw) && dlRaw > 0 && !note;
  const due = hasDl && (dlRaw - now) <= lead;
  const dueRank = due ? (dlRaw < now ? 0 : 1) : 2;
  const dueTs = due ? dlRaw : 0;
  const wsTierRaw = it.wsTier ?? it.ws_tier ?? it._ws_tier;
  const wsTier = typeof wsTierRaw === 'number' && Number.isFinite(wsTierRaw) ? wsTierRaw : WS_TOOL;
  const mins = num(minutes ?? it.minutes ?? it.etaMinutes, UNKNOWN_MINUTES);
  const pinSeen = num(it.pinnedAt ?? it.pinseen ?? it._pinseen, 0);
  const since = num(it.since ?? it._since ?? it.updatedAt, 0) || now;
  const key = String(it.id ?? it.key ?? it._key ?? '');

  return [
    pin ? 0 : 1,
    due ? 0 : 1,
    dueRank,
    dueTs,
    focus ? 0 : 1,
    note ? 1 : 0,
    awaited ? 0 : 1,
    workTime ? (life ? 1 : 0) : (life ? 0 : 1),
    wsTier,
    mins,
    -pinSeen,
    since,
    key,
  ];
}

/**
 * 折叠段各自独立的排序键（与 Python lib/order_policy.py::fold_key 一一对应）。
 */
export function foldKey(group, it, { now } = {}) {
  const g = group === 'wait' ? 'ext' : group === 'defer' ? 'parked' : group;
  const pin = Boolean(it.pinned ?? it.pin ?? it._pin);
  const since = num(it.since ?? it._since ?? it.waitSince ?? it.updatedAt, 0);
  const key = String(it.id ?? it.key ?? it._key ?? '');

  if (g === 'ext') {
    const blocked = Boolean(it.waitBlocked ?? it._wait_blocked);
    return [pin ? 0 : 1, blocked ? 0 : 1, since || now, key];
  }
  if (g === 'parked') {
    const until = num(it.deferUntil ?? it.until ?? it._until, 0);
    return [until > 0 ? 0 : 1, until > 0 ? until : (since || now), key];
  }
  if (g === 'sunk') {
    return [since || now, key];
  }
  if (group === 'closing') {
    return it.isBlank ? [1, 0, since || now, key] : [0, pin ? 0 : 1, -since, key];
  }
  if (g === 'maybe') {
    const unread = it.unread !== undefined ? Boolean(it.unread) : (it._unread !== undefined ? Boolean(it._unread) : (it.seen === false));
    return [unread ? 0 : 1, pin ? 0 : 1, -since, key];
  }
  if (g === 'ai') {
    const elapsedMin = num(it.aiElapsedMin, since > 0 ? Math.max(0, Math.floor((now - since) / 60)) : 0);
    return [elapsedMin >= LONG_RUNNING_MIN ? 0 : 1, since || now, key];
  }
  if (g === 'glance' || g === 'unknown') {
    return [pin ? 0 : 1, -since, key];
  }
  return [0, key];
}

export function compareTuples(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    if (a[i] === b[i]) continue;
    if (typeof a[i] === 'string' || typeof b[i] === 'string') {
      const sa = String(a[i]);
      const sb = String(b[i]);
      return sa < sb ? -1 : 1;
    }
    return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

const SEG_ORDER = { me: 0, glance: 1, ai: 2, wait: 3, defer: 4, closing: 5, unknown: 6 };

/**
 * 按分段分别用对应规则排序，保持每段内部顺序严格受控。
 */
export function sortTasksBySegment(tasks, { now, workTime, lead } = {}) {
  const effectiveNow = num(now, Date.now() / 1000);
  const effectiveWork = typeof workTime === 'boolean' ? workTime : isWorkTime(effectiveNow);
  const effectiveLead = num(lead, todayLead(effectiveNow));

  return [...tasks].sort((a, b) => {
    const sa = SEG_ORDER[a.seg] ?? 9;
    const sb = SEG_ORDER[b.seg] ?? 9;
    if (sa !== sb) return sa - sb;
    if (a.seg === 'me') {
      return compareTuples(
        waitKey(a, { now: effectiveNow, workTime: effectiveWork, minutes: a.etaMinutes, lead: effectiveLead }),
        waitKey(b, { now: effectiveNow, workTime: effectiveWork, minutes: b.etaMinutes, lead: effectiveLead }),
      );
    }
    return compareTuples(
      foldKey(a.seg, a, { now: effectiveNow }),
      foldKey(b.seg, b, { now: effectiveNow }),
    );
  });
}
