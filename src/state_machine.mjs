/**
 * 知序单一状态裁决器（纯函数、零 I/O）。
 *
 * 与知序 Python 核心（lib/live.py + lib/segment.py）共用同一套「两问分开答」真理表：
 * 1. 先问现场（resolveLivePhase）：此刻有没有东西在推进（悬卡 > 报错中断 > 正在跑 > 后台任务 > 安静）。
 * 2. 再问接手（resolveHandoff）：停下后球在谁手上（8 格优先级表，按首末行协议与等待账现算）。
 * 3. 用户意图（完成 / 放一放 / 转等别人回 / 已看过）绑定因果水位（序号 / 提交时刻 / 回合时刻），
 *    只被真实新对话事件推翻，绝不被元数据同步的 updatedAt 误复活。
 */

export const LIVE_PHASE = Object.freeze({
  ASK: 'ask',
  HALTED: 'halted',
  RUNNING: 'running',
  HELD: 'held',
  QUIET: 'quiet',
  UNKNOWN: 'unknown',
});

const STATUS_RE = /^(进行中|待我决策|待我操作|待我验收|待我确认|等[^\s｜|]+回复|已核实|已完成)[｜|](.+)$/;
const NEXT_RE = /^下一步[：:]\s*(.+)$/;
const DUE_RE = /截止\s*(\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2})?)/;
const ETA_RE = /[（(](约\s*[^）)]+)[）)]/;
const SENT_RE = /发出\s*\d{1,2}-\d{1,2}/;
const MACHINE_WAIT_RE = /(跑完|运行完|执行完|构建完|发布完|审查完|同步完|生成完|下载完|回来后|回报|醒来后|触发后|刷新后|定时|子代理|工作者|worker|后台任务)/i;
const MACHINE_ENTITY_WAIT_RE = /^等.{0,12}(工作者|worker|子代理|后台任务|定时)/i;
const ASKED_RE = /(请|帮我|确认|拍板|验收|决定|点选|勾选|拖入|打开|查看|回复我|回我|发给|粘贴|填一下|补一下|扫一下|扫码|登录|授权|批一下|批准|看一下|过目|选择|选一下)/;
const WAIT_OTHER_RE = /^等.{1,16}(回复|回话|回信|确认|反馈|审批|处理|通过|发来|给消息)/;

const HALTED_OUTCOMES = new Set(['failure', 'cancellation', 'interruption', 'unconfirmed', 'error']);
const TIMER_HOLD_KINDS = new Set(['定时唤醒', '定时任务', '后台定时回合']);

export function cleanMd(s) {
  return String(s || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*`#>_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isNoNextStep(nextLine) {
  const n = String(nextLine || '').trim();
  if (!n) return false;
  return (
    n === '无'
    || n === '无。'
    || n === '可标记为完结'
    || n.startsWith('无（')
    || n.startsWith('无(')
    || n.startsWith('无，')
    || n.startsWith('无；')
    || n.startsWith('下一步可标记为完结')
  );
}

export function classifyHeadFamily(statusWord) {
  const s = String(statusWord || '').trim();
  if (!s) return '';
  if (['待我决策', '待我操作', '待我验收', '待我确认'].includes(s)) return 'me';
  if (s === '进行中') return 'running';
  if (s.startsWith('等') && s.endsWith('回复')) return 'ext';
  if (s === '已完成' || s === '已核实') return 'done';
  return '';
}

export function classifyTailKind(headFamily, nextLine) {
  const nx = String(nextLine || '').trim();
  if (!nx) return 'empty';
  if (isNoNextStep(nx)) return 'none';

  // 明确等机器/工作者/子代理（未带对外发出标记且首行非等同事）：先于等人正则，避免「等工作者回复后汇总」误归等别人回
  if (headFamily !== 'ext' && !SENT_RE.test(nx) && MACHINE_ENTITY_WAIT_RE.test(nx)) return 'task';

  // 先识别明确的等人或已发出句式，避免「进行中｜… + 下一步：等张三回复（发出 12-23）」误判为等后台任务
  const looksLikeExtWait = WAIT_OTHER_RE.test(nx) || SENT_RE.test(nx) || (headFamily === 'ext' && /^等/.test(nx));
  if (looksLikeExtWait) return 'waiting';

  const looksLikeMachineWait = /^等/.test(nx) && (headFamily === 'running' || MACHINE_WAIT_RE.test(nx) || nx.includes('跑完'));
  if (looksLikeMachineWait) return 'task';

  if (ETA_RE.test(nx) || ASKED_RE.test(nx)) return 'asked';

  return 'other';
}

export function parseLastMessage(text) {
  const raw = String(text || '').trim();
  if (!raw) {
    return {
      status: '',
      headFamily: '',
      tailKind: 'empty',
      summary: '',
      next: '',
      eta: '',
      dueText: '',
      explicitDone: false,
    };
  }
  const lines = raw.split(/\r?\n/).map((ln) => ln.trim()).filter(Boolean);
  let status = '';
  let summary = '';
  let nextLine = '';
  let eta = '';
  let dueText = '';

  for (const ln of lines.slice(0, 6)) {
    const m = STATUS_RE.exec(ln);
    if (m) {
      status = m[1].trim();
      summary = cleanMd(m[2]);
      break;
    }
  }
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); i -= 1) {
    const m = NEXT_RE.exec(lines[i]);
    if (m) {
      nextLine = cleanMd(m[1]);
      break;
    }
  }
  if (nextLine) {
    const em = ETA_RE.exec(nextLine);
    if (em) eta = em[1];
    const dm = DUE_RE.exec(nextLine);
    if (dm) dueText = dm[1];
  }
  if (!dueText) {
    const dm = DUE_RE.exec(raw);
    if (dm) dueText = dm[1];
  }
  const headFamily = classifyHeadFamily(status);
  const tailKind = classifyTailKind(headFamily, nextLine);
  const explicitDone = (status === '已完成' || status === '已核实') && isNoNextStep(nextLine);
  return {
    status,
    headFamily,
    tailKind,
    summary,
    next: nextLine || summary || (lines[0] ? cleanMd(lines[0]).slice(0, 90) : ''),
    eta,
    dueText,
    explicitDone,
  };
}

/**
 * 后台是否「正有东西在干活」（不含约好以后才响的定时）。
 */
export function hasWorkingBackground(holds) {
  if (!Array.isArray(holds) || holds.length === 0) return false;
  return holds.some((h) => h && !TIMER_HOLD_KINDS.has(h));
}

/**
 * 第一问：此刻有没有东西在推进（现场相）。
 * 优先级严格与 lib/live.py 对齐：ASK > HALTED > RUNNING > HELD > QUIET。
 * 注意：Antigravity 等原生聊天弹问询卡时回合仍处于 open，所以 ASK 必须先于 RUNNING。
 */
export function resolveLivePhase(facts = {}) {
  if (facts.sourceUnknown) {
    return {
      phase: LIVE_PHASE.UNKNOWN,
      zap: false,
      holds: [],
      pendingCardKind: '',
      pendingCardCount: 0,
      reason: String(facts.unknownReason || '来源暂无法确认'),
    };
  }

  const holds = Array.from(new Set((facts.holds || []).filter(Boolean)));
  const pendingCards = Array.isArray(facts.pendingCards) ? facts.pendingCards : [];
  const terminalState = String(facts.terminalState || '').toLowerCase();
  const stopSignal = facts.stopSignal && typeof facts.stopSignal === 'object' ? facts.stopSignal : null;
  const lastTurnState = String(facts.lastTurnState || '').toLowerCase();
  const lastTurnOutcome = String(facts.lastTurnOutcome || '').toLowerCase();
  const latestTurnLifecycle = String(facts.latestTurnLifecycle || '').toLowerCase();

  const submitAtSec = Number(facts.lastSubmitAtSec) || 0;
  const settledAtSec = Number(facts.lastTurnSettledAtSec) || 0;
  const turnAnchorSec = Math.max(submitAtSec, settledAtSec);

  // 1. 悬卡 / 审批（按每张卡片独立身份计数）
  const hasStopPerm = stopSignal?.kind === 'permission'
    && (turnAnchorSec <= 0 || (Number(stopSignal.at) || 0) >= turnAnchorSec - 2);
  const hasTerminalAsk = ['blocked', 'waiting', 'permission'].includes(terminalState);
  if (pendingCards.length > 0 || hasTerminalAsk || hasStopPerm) {
    const firstKind = pendingCards[0]?.kind || (hasStopPerm ? 'approval' : 'question');
    const kindLabel = firstKind === 'approval' ? '待批权限' : '待答问题卡';
    return {
      phase: LIVE_PHASE.ASK,
      zap: true,
      holds,
      pendingCardKind: firstKind,
      pendingCardCount: Math.max(pendingCards.length, 1),
      reason: pendingCards.length > 1 ? `悬着 ${pendingCards.length} 张交互卡（${kindLabel}）` : kindLabel,
    };
  }

  // 2. 正在运行（已提交未出字 / 回合 open / 终端 working）
  //    注意：先判断是否有新一轮已经开始（比如中断/报错之后用户重新发了消息），
  //    若有新提交或新回合 open，不应被上一轮的 interrupted/failure 盖住！
  const hasPendingSubmission = submitAtSec > 0 && submitAtSec > settledAtSec + 0.5;
  const isTurnRunning = Boolean(
    facts.hasOpenTurn
    || lastTurnState === 'open'
    || latestTurnLifecycle === 'running'
    || terminalState === 'working'
    || hasPendingSubmission
  );

  // 仅当回合不是正在跑时，检查是否异常中止（报错、取消、打断）
  const stopSigNewerThanTurn = Boolean(
    stopSignal
    && ['failure', 'interrupt'].includes(stopSignal.kind)
    && (Number(stopSignal.at) || 0) >= turnAnchorSec - 2
  );
  const turnHalted = Boolean(
    !isTurnRunning && (
      HALTED_OUTCOMES.has(lastTurnOutcome)
      || latestTurnLifecycle === 'interrupted'
      || stopSigNewerThanTurn
    )
  );

  if (turnHalted) {
    let reason = '回合中断或出错';
    if (lastTurnOutcome === 'cancellation' || latestTurnLifecycle === 'interrupted' || stopSignal?.kind === 'interrupt') {
      reason = '已手动停止或中断';
    } else if (lastTurnOutcome === 'failure' || stopSignal?.kind === 'failure') {
      reason = '执行出错，需要查看';
    }
    return {
      phase: LIVE_PHASE.HALTED,
      zap: false,
      holds,
      pendingCardKind: '',
      pendingCardCount: 0,
      reason,
    };
  }

  if (isTurnRunning) {
    const waitingFirstToken = hasPendingSubmission && !facts.hasOpenTurn && lastTurnState !== 'open';
    return {
      phase: LIVE_PHASE.RUNNING,
      zap: false,
      holds,
      pendingCardKind: '',
      pendingCardCount: 0,
      reason: waitingFirstToken ? '已发送，等待响应' : '回合进行中',
    };
  }

  // 4. 前台停了，后台还有活（live_work / 定时唤醒 / 未结束子代理）
  if (holds.length > 0) {
    return {
      phase: LIVE_PHASE.HELD,
      zap: false,
      holds,
      pendingCardKind: '',
      pendingCardCount: 0,
      reason: `后台还活着：${holds.join('、')}`,
    };
  }

  return {
    phase: LIVE_PHASE.QUIET,
    zap: false,
    holds: [],
    pendingCardKind: '',
    pendingCardCount: 0,
    reason: '已停下',
  };
}

/**
 * 第二问：停下后球在谁手上（与 lib/segment.py handoff 8 格优先级表完全对齐）。
 */
export function resolveHandoff(parsed, ctx = {}) {
  const head = parsed?.headFamily || '';
  const tail = parsed?.tailKind || 'empty';
  const waits = Array.isArray(ctx.waits) ? ctx.waits : [];
  const unsent = Boolean(ctx.unsent);
  const holds = Array.isArray(ctx.holds) ? ctx.holds : [];
  const isManualWait = Boolean(ctx.isManualWait);
  const activeWorkerCount = Number(ctx.activeWorkerCount) || 0;

  // 第 1 格：明写交给他的（话术没发、首行待他、末行要他做）→ 等我（后台还在跑也一样）
  if (unsent || head === 'me' || tail === 'asked') {
    return {
      seg: 'me',
      reason: unsent ? '话术还没发出' : (head === 'me' ? '首行写待我处理' : '末行写要我动手'),
      unverifiedWait: false,
    };
  }
  // 第 2 格：首行写等某某回复 → 等别人回
  if (head === 'ext') {
    const verified = waits.length > 0 || isManualWait;
    return {
      seg: 'wait',
      reason: verified ? '首行写等对方回复' : '等别人回（未核实）',
      unverifiedWait: !verified,
    };
  }
  // 第 3 格：末行写等任务跑完我接着 → 后台还活着（含定时）归 AI，没了归我
  if (tail === 'task') {
    return holds.length > 0
      ? { seg: 'ai', reason: `等后台：${holds.join('、')}`, unverifiedWait: false }
      : { seg: 'me', reason: '后台已结束，会话未接着', unverifiedWait: false };
  }
  // 第 4 格：等待账上有未结等待或用户手动移入等别人回 → 等别人回
  if (waits.length > 0 || isManualWait) {
    return { seg: 'wait', reason: waits.length > 0 ? '等待账有未结等待' : '手动移入等别人回', unverifiedWait: false };
  }
  // 第 5 格：末行明确写无 → 完结待收
  if (tail === 'none' || parsed?.explicitDone) {
    return { seg: 'closing', reason: '下一步是无', unverifiedWait: false };
  }
  // 第 6 格：末行写等人 → 等别人回
  if (tail === 'waiting') {
    return { seg: 'wait', reason: '末行写等对方回复', unverifiedWait: true };
  }
  // 第 7 格：后台正有东西在干活且首行没说已完成（或名下有明确在跑的编排工作者）→ AI 在做
  if (hasWorkingBackground(holds) && (head !== 'done' || activeWorkerCount > 0)) {
    return { seg: 'ai', reason: `后台干活中：${holds.join('、')}`, unverifiedWait: false };
  }
  // 第 8 格：兜底
  if (head === 'done' && !parsed?.next) {
    return { seg: 'glance', reason: '已完成待看一眼', unverifiedWait: false };
  }
  return { seg: 'me', reason: '已收尾，待核对后续', unverifiedWait: false };
}

/**
 * 因果水位校验：判断用户意图（完成 / 放一放 / 手动等别人回 / 已看过）此刻是否依然有效。
 * 规则：
 * - 若有真实活跃态（正在跑 / 悬卡），非 seen 意图立刻失效（用户已经发了消息或弹了卡）。
 * - 若意图记录带因果水位（seq / submitAt / turnAt），仅当会话出现更新的真实提交或回合时才失效；
 *   元数据同步刷新 updatedAt 绝不会让意图误失效。
 * - 若为旧版只带 at 的记录，与真实对话时间（max(turnAtSec, lastSubmitAtSec)）比较，不与 record.updatedAt 比较。
 */
export function isUserIntentValid(rec, facts, { kind = 'generic', nowSec = Date.now() / 1000 } = {}) {
  if (!rec || typeof rec !== 'object') return false;

  if (kind === 'defer') {
    const untilTs = Number(rec.until) || 0;
    if (untilTs > 0 && nowSec >= untilTs) return false;
  }

  const liveActive = Boolean(
    facts?.hasOpenTurn
    || String(facts?.lastTurnState || '').toLowerCase() === 'open'
    || (Array.isArray(facts?.pendingCards) && facts.pendingCards.length > 0)
    || ['working', 'blocked', 'waiting', 'permission'].includes(String(facts?.terminalState || '').toLowerCase())
  );

  // 对于 完成 / 放一放 / 手动等别人回：只要新一轮已经开工或弹卡，意图自动让位给真实进展
  if (kind !== 'seen' && liveActive) {
    // 若是用户刚刚点完结但还没关闭，仅当开工/提交晚于点操作才算复活；
    // 如果没有 submitAt/turnAt，只要正在跑就尊重现场
    const recSubmit = Number(rec.submitAt) || 0;
    const recTurn = Number(rec.turnAt) || 0;
    const curSubmit = Number(facts?.lastSubmitAtSec) || 0;
    const curTurn = Number(facts?.turnAtSec) || 0;
    if (kind === 'done' && recSubmit > 0 && curSubmit <= recSubmit + 0.5 && curTurn <= recTurn + 0.5) {
      // 用户明确在运行中点了完结且之后无新提交，保持完结
      return true;
    }
    return false;
  }

  const curSubmit = Number(facts?.lastSubmitAtSec) || 0;
  const curTurn = Number(facts?.turnAtSec) || 0;
  const curSeq = Number(facts?.lastSequence) || 0;

  const hasCausalWatermark = (
    typeof rec.seq === 'number' && rec.seq > 0
    || typeof rec.submitAt === 'number' && rec.submitAt > 0
    || typeof rec.turnAt === 'number' && rec.turnAt > 0
  );

  if (hasCausalWatermark) {
    if (typeof rec.submitAt === 'number' && rec.submitAt > 0 && curSubmit > rec.submitAt + 0.5) {
      return false;
    }
    if (typeof rec.turnAt === 'number' && rec.turnAt > 0 && curTurn > rec.turnAt + 0.5) {
      return false;
    }
    // 只有当 turnAt 没记录时才退用 seq（避免元数据写非对话事件导致抖动）
    if (!(typeof rec.turnAt === 'number' && rec.turnAt > 0) && typeof rec.seq === 'number' && rec.seq > 0 && curSeq > rec.seq) {
      return false;
    }
    return true;
  }

  // 兼容旧版只存 at 的记录：只与真实对话时刻（提交 / 回合）比较，绝不用易被元数据刷新的 record.updatedAt
  const recAt = Number(rec.at) || 0;
  const convAt = Math.max(curSubmit, curTurn, Number(facts?.fallbackConvAtSec) || 0);
  return recAt >= convAt - 2;
}

/**
 * 汇总裁决一条会话的最终分组与展示信息。
 */
export function resolveSessionDecision(facts, parsed, ctx = {}) {
  const live = resolveLivePhase(facts);

  if (live.phase === LIVE_PHASE.UNKNOWN) {
    return {
      seg: 'unknown',
      phase: live.phase,
      zap: false,
      reason: live.reason,
      pendingCardKind: '',
      pendingCardCount: 0,
      holds: [],
      unverifiedWait: false,
    };
  }

  // 放一放：在未到期且未被新提交/新回合推翻时生效；中断/报错后用户主动点击「稍后再说」同样尊重本人意图
  // 仅悬卡（ASK）或正在运行（RUNNING）优先让位给实时状态
  if (ctx.isDeferred && live.phase !== LIVE_PHASE.ASK && live.phase !== LIVE_PHASE.RUNNING) {
    return {
      seg: 'defer',
      phase: live.phase,
      zap: false,
      reason: '已放一放',
      pendingCardKind: '',
      pendingCardCount: 0,
      holds: live.holds,
      unverifiedWait: false,
    };
  }

  // 手动移入等别人回：只要未被新提交/新回合推翻，一律尊重本人意图（即使首行写「待我…」或末行要动手）
  // 仅悬卡（ASK）或正在运行（RUNNING）优先让位给实时状态
  if (ctx.isManualWait && live.phase !== LIVE_PHASE.ASK && live.phase !== LIVE_PHASE.RUNNING) {
    return {
      seg: 'wait',
      phase: live.phase,
      zap: false,
      reason: '手动移入等别人回',
      pendingCardKind: '',
      pendingCardCount: 0,
      holds: live.holds,
      unverifiedWait: false,
    };
  }

  if (live.phase === LIVE_PHASE.ASK) {
    return {
      seg: 'me',
      phase: live.phase,
      zap: true,
      reason: live.reason,
      pendingCardKind: live.pendingCardKind,
      pendingCardCount: live.pendingCardCount,
      holds: live.holds,
      unverifiedWait: false,
    };
  }

  if (live.phase === LIVE_PHASE.HALTED) {
    return {
      seg: 'me',
      phase: live.phase,
      zap: false,
      reason: live.reason,
      pendingCardKind: '',
      pendingCardCount: 0,
      holds: live.holds,
      unverifiedWait: false,
    };
  }

  if (live.phase === LIVE_PHASE.RUNNING) {
    return {
      seg: 'ai',
      phase: live.phase,
      zap: false,
      reason: live.reason,
      pendingCardKind: '',
      pendingCardCount: 0,
      holds: live.holds,
      unverifiedWait: false,
    };
  }

  // 用户显式点过「拿回等我 / 捞回」（且之后没有新的回合/推迟/完结）：
  // 覆盖「下一步：无（待完结）」或自动归 wait，让会话真正回到「等我动手」
  if (ctx.isPulledBack && !ctx.isManualWait) {
    return {
      seg: 'me',
      phase: live.phase,
      zap: false,
      reason: '已拿回等我',
      pendingCardKind: '',
      pendingCardCount: 0,
      holds: live.holds,
      unverifiedWait: false,
    };
  }

  // HELD 或 QUIET → 走统一 8 格接手表
  const handoff = resolveHandoff(parsed, {
    waits: ctx.waits,
    unsent: ctx.unsent,
    holds: live.holds,
    isManualWait: ctx.isManualWait,
    activeWorkerCount: ctx.activeWorkerCount,
  });
  return {
    seg: handoff.seg,
    phase: live.phase,
    zap: false,
    reason: handoff.reason,
    pendingCardKind: '',
    pendingCardCount: 0,
    holds: live.holds,
    unverifiedWait: handoff.unverifiedWait,
  };
}
