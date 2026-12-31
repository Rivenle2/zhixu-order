import { engineLabels, normalizeAgentId, sessionAgents } from './agent_identity.mjs';
import { extractSearchSnippet, scoreTextMatch, tokenizeQuery } from './search.mjs';
import { sameWorkspace } from './workspace_id.mjs';
/**
 * Orca 本地状态库只读适配层（严格只读、增量序号追赶、结构自检与优雅降级）。
 *
 * 读取四个本机 WAL 数据库（绝不使用 immutable=1，不锁写）：
 * 1. agent-session-domain.db：原生结构化聊天标签页、回合时间、悬空问题卡/审批卡、完整末条正文、上下文 token。
 * 2. profiles/local-default/profile-state.db：当前活跃工作区、同工作区当前选中标签页、已查看确认时间。
 * 3. orchestration.db：原生多智能体编排与在跑工作者（dispatch_contexts / worker_dispatches / runs / worker_presence / remote_dispatches）。
 * 4. agent-hooks/last-status.db：终端 Agent 状态钩子落库记录（与官方 agent.status.changed 互补）。
 *
 * 驱动自动探测优先级：bun:sqlite -> node:sqlite -> 单一常驻轻量只读 Python 守护（零每轮冷启动）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PY_DAEMON_SCRIPT = path.resolve(__dirname, '../scripts/sqlite_ro_daemon.py');

const CHAT_REQUIRED_TABLES = {
  agent_session_tabs: ['tab_id', 'session_id', 'position'],
  agent_session_records: ['session_id', 'record_json'],
  journal_chat_state: ['session_id', 'workspace_id', 'epoch', 'last_sequence', 'last_activity_at'],
  journal_items: ['session_id', 'epoch', 'item_id', 'sequence', 'root', 'kind', 'lifecycle_state', 'assistant_prose', 'turn_marker', 'context_window', 'payload_json'],
  journal_submission_attempts: ['session_id', 'submitted_at', 'accepted_sequence', 'current'],
};

const VAULT_SEARCH_TABLES = {
  sessions: ['id', 'agent', 'session_id', 'title', 'cwd', 'updated_at', 'resume_command'],
  messages: ['id', 'session_row_id', 'role', 'ts'],
  messages_fts_content: ['id', 'c0', 'c1'],
};

const vaultLike = (column, pattern) => String.raw`${column} LIKE ${pattern} ESCAPE '\'`;
const vaultMetadataMatch = pattern => '(' + ['s.title', 's.cwd']
  .map(column => vaultLike(`COALESCE(${column}, '')`, pattern)).join(' OR ') + ')';
const vaultMessageMatch = pattern => '(' + ['f.c0', 'f.c1']
  .map(column => vaultLike(column, pattern)).join(' OR ') + ')';
const vaultVisibleSession = `LOWER(s.agent) <> 'hermes'
  AND COALESCE(s.cwd, '') NOT LIKE '/tmp/%'
  AND COALESCE(s.cwd, '') NOT LIKE '/private/tmp/%'
  AND COALESCE(s.cwd, '') NOT LIKE '/var/folders/%'
  AND COALESCE(s.cwd, '') NOT LIKE '/private/var/folders/%'
  AND COALESCE(s.cwd, '') NOT LIKE '%/.orca/bots/%'`;
const vaultMessages = `messages m CROSS JOIN messages_fts_content f ON f.id = m.id`;

const PROFILE_REQUIRED_TABLES = {
  profile_state_document_parts_meta: ['domain', 'revision', 'updated_at'],
  profile_state_document_parts: ['domain', 'part_key', 'payload'],
  profile_state_documents: ['domain', 'payload', 'revision', 'updated_at'],
};

const ORCHESTRATION_REQUIRED_TABLES = {
  runs: ['id', 'coordinator_orca_session_id', 'coordinator_orca_session_id_generation', 'consumer_generation'],
  dispatch_contexts: ['id', 'run_id', 'task_id', 'status', 'creator_orca_session_id', 'assignee_orca_session_id', 'completed_at', 'depth'],
  worker_dispatches: ['dispatch_id', 'state', 'created_at'],
};

export function createOrcaDbPaths(homeDir = os.homedir()) {
  const supportDir = path.join(homeDir, 'Library', 'Application Support', 'Orca');
  const profileDir = path.join(supportDir, 'profiles', 'local-default');
  const hooksDir = path.join(supportDir, 'agent-hooks');
  return {
    supportDir,
    profileDir,
    hooksDir,
    chatDb: path.join(supportDir, 'agent-session-domain.db'),
    vaultSearchDb: path.join(supportDir, 'ai-vault', 'session-search.sqlite'),
    profileDb: path.join(profileDir, 'profile-state.db'),
    orchestrationDb: path.join(supportDir, 'orchestration.db'),
    hooksDb: path.join(hooksDir, 'last-status.db'),
  };
}

// 回退只移除正文，提交尝试可能仍标着 current。只有本代仍可见的输入（含中途追加）才算。
function submissionColumn(schema, sidColumn, direct = false) {
  if (direct && !schema.hasSubmissionPayloadJson) return '0 AS last_direct_user_submit_at';
  const payload = "CASE WHEN json_valid(a.payload_json) THEN a.payload_json ELSE '{}' END";
  const userFilter = direct ? `
      AND json_extract(${payload}, '$.origin') = 'client'
      AND COALESCE(json_extract(${payload}, '$.source.kind'), 'user') != 'agent'` : '';
  const steer = schema.hasSteer ? ' OR (a.steer_turn_item_id IS NOT NULL AND ji.item_id = a.steer_turn_item_id)' : '';
  const visible = schema.hasSubmissionItem ? `
      AND EXISTS (SELECT 1 FROM journal_items ji
        WHERE ji.session_id = a.session_id AND ji.epoch = ${schema.hasSubmissionEpoch ? 'a' : 's'}.epoch
          AND ${schema.visibleItem} AND (ji.item_id = a.item_id${steer}))` : '';
  return `(SELECT MAX(a.submitted_at) FROM journal_submission_attempts a
    WHERE a.session_id = ${sidColumn} AND a.current = 1${schema.hasSubmissionEpoch ? ' AND a.epoch = s.epoch' : ''}
      ${visible}${userFilter}) AS ${direct ? 'last_direct_user_submit_at' : 'last_submit_at'}`;
}

function journalColumns(schema, sidColumn) {
  const visible = `ji.session_id = ${sidColumn} AND ji.epoch = s.epoch AND ${schema.visibleItem}`;
  return `s.workspace_id, s.epoch, s.last_sequence, s.last_activity_at,
    ${submissionColumn(schema, sidColumn)},
    ${submissionColumn(schema, sidColumn, true)},
    COALESCE((SELECT MAX(ji.sequence) FROM journal_items ji WHERE ${visible}), 0) AS effective_sequence,
    (SELECT COUNT(*) FROM journal_items ji WHERE ${visible} AND ji.root = 1
      AND ji.kind IN ('question', 'approval') AND ji.lifecycle_state = 'pending') AS pending_card_cnt`;
}

function safeJsonParse(str, fallback = null) {
  if (typeof str !== 'string' || !str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function normalizeSec(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e12 ? n / 1000 : n;
}

/**
 * 解析 SQLite datetime('now')（无时区后缀的 UTC 串）或 ISO-8601 时间戳为 epoch 秒。
 */
export function parseUtcTimestampSec(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw / 1000 : raw;
  }
  const s = String(raw || '').trim();
  if (!s) return 0;
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(s)
    ? `${s.replace(' ', 'T')}Z`
    : s;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) && ms > 0 ? ms / 1000 : 0;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const uuidPattern = (prefix, suffix) => new RegExp(prefix + '(' + UUID + ')' + suffix, 'i');

function readHtmlSessionMeta(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return '';
    const buffer = Buffer.alloc(8192);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const head = buffer.toString('utf8', 0, bytes)
      .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      .replace(/<(script|style|textarea|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
    for (const [tag] of head.matchAll(/<[a-z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
      const attrs = new Map(Array.from(tag.matchAll(/\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=\x60<>]+))/g),
        ([, key, double, single, bare]) => [key.toLowerCase(), double ?? single ?? bare]));
      const meta = /^<meta[\s>]/i.test(tag) && attrs.get('name')?.toLowerCase() === 'orca-session-id'
        ? attrs.get('content') : '';
      const id = [attrs.get('data-orca-session'), meta].find((value) => value && uuidPattern('^', '$').test(value));
      if (id) return id;
    }
  } catch {
    // 文件暂不可读时仍可用路径关联。
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return '';
}

export function extractSessionHintsFromHtmlUrl(rawUrl, { readHeadMeta = false } = {}) {
  if (typeof rawUrl !== 'string') return null;
  let url;
  try { url = new URL(rawUrl); } catch { return null; }
  const exact = (uuid, source, filePath = '') => ({
    kind: 'exact_uuid', uuid: uuid.toLowerCase(), source, url: rawUrl, filePath,
  });
  if (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && url.port === '8765') {
    const match = url.pathname.match(uuidPattern('^/__orca_session__/v1/', '(?:/|$)'));
    return match ? exact(match[1], 'orca_bridge') : null;
  }
  if (url.protocol !== 'file:' || !/^file:\/\//i.test(rawUrl)) return null;
  let filePath;
  try { filePath = fileURLToPath(url); } catch { return null; }
  if (!path.isAbsolute(filePath) || !/\.html?$/i.test(filePath)) return null;
  const resume = filePath.match(uuidPattern('/\\.claude/resume/', '\\.html$'));
  if (resume) return exact(resume[1], 'resume', filePath);
  const brain = filePath.match(uuidPattern('/agy-sessions/[^/]+/brain/', '/(?:[^/]+/)*[^/]+\\.html?$'));
  if (brain) return exact(brain[1], 'agy_brain', filePath);
  const shouldRead = typeof readHeadMeta === 'function' ? readHeadMeta(filePath) : readHeadMeta;
  const id = shouldRead ? readHtmlSessionMeta(filePath) : '';
  if (id) return exact(id, 'html_meta', filePath);
  return { kind: 'local_html_file', filePath, url: rawUrl };
}

function sessionNativeIds(adoptedId, record) {
  const chain = Array.isArray(record.providerHandleChain) ? record.providerHandleChain : [];
  return [...new Set([adoptedId, ...chain.map((entry) => entry?.handle?.nativeId)]
    .map((id) => String(id || '').trim()).filter(Boolean))];
}

// 展示名可被用户修改，原生历史索引仍可能只认提供方标题。
function searchSessionRecord(row) {
  const sid = String(row.session_id || '');
  const rec = safeJsonParse(row.record_json, {}) || {};
  const { title, providerTitle } = sessionTitles(rec);
  const tsMs = Math.max(Number(rec.updatedAt || 0) || 0, Number(rec.lastTurn?.at || 0) || 0);
  const wsId = String(rec.location?.workspaceId || '');
  const wsPath = sessionWsPath(wsId, rec);
  const chain = Array.isArray(rec.providerHandleChain) ? rec.providerHandleChain : [];
  const chainNativeId = chain.length ? String(chain[chain.length - 1]?.handle?.nativeId || '') : '';
  return {
    sessionId: sid,
    nativeId: String(row.adopted_native_id || chainNativeId || ''),
    nativeIds: sessionNativeIds(row.adopted_native_id, rec),
    ...sessionAgents(rec),
    title,
    providerTitle,
    workspaceId: wsId,
    wsPath,
    isBot: isBotRecord(rec, wsPath),
    lastDirectUserSubmitAtSec: normalizeSec(row.last_direct_user_submit_at),
    lastTurnAtSec: normalizeSec(rec.lastTurn?.at),
    lastAssistantMessage: String(rec.lastTurn?.reply || ''),
    updatedAt: tsMs,
  };
}

function sessionTitles(rec) {
  const raw = rec.providerConversationTitle;
  const providerTitle = String(typeof raw === 'string' ? raw : raw?.title || '').trim();
  const title = String(rec.conversationName || '').trim() || providerTitle;
  return { title, providerTitle: providerTitle !== title ? providerTitle : '' };
}

function sessionWsPath(wsId, rec) {
  return wsId.includes('::') ? wsId.split('::').slice(1).join('::') : String(rec.cwd || rec.launchDirectory || '');
}

function isBotRecord(rec, wsPath = '') {
  const botContext = rec?.botContextKeys;
  return [rec?.launchDirectory, rec?.cwd, wsPath].some((value) => String(value || '').includes('/.orca/bots/'))
    || Boolean(botContext && typeof botContext === 'object' && !Array.isArray(botContext) && Object.keys(botContext).length);
}

function sessionLookupResult(row) {
  const rec = safeJsonParse(row.record_json, {}) || {};
  const { title, providerTitle } = sessionTitles(rec);
  const workspaceId = String(rec.location?.workspaceId || row.workspace_id || '');
  const wsPath = sessionWsPath(workspaceId, rec);
  return {
    sessionId: String(row.session_id),
    nativeId: String(row.adopted_native_id || sessionNativeIds('', rec).at(-1) || ''),
    title: title || '未命名会话',
    ...(providerTitle ? { providerTitle } : {}),
    workspaceId,
    wsPath,
    isBot: isBotRecord(rec, wsPath),
    ...sessionAgents(rec),
    isOpen: Boolean(row.is_open),
  };
}

function isFileWrite(row) {
  if (row.kind === 'diff') return true;
  const payload = safeJsonParse(row.payload_json, {});
  const body = payload?.body || payload;
  const names = [body?.name, body?.toolName, body?.tool_name, body?.tool, body?.function?.name,
    body?.toolCall?.name, body?.toolCall?.toolName, body?.toolCall?.function?.name, body?.tool_call?.name];
  if (names.some((name) => /(?:^|[.:/])(?:write_file|edit_file|apply_patch|write|edit|diff)$/i.test(String(name || '')))) return true;
  const command = body?.command || body?.arguments?.command || body?.input?.command;
  return typeof command === 'string' && /^(?:apply_patch|write_file|edit_file)\s/.test(command.trimStart());
}

function htmlPathMatcher(filePath, rawUrl) {
  const url = String(rawUrl || '').split(/[?#]/, 1)[0];
  const encodedPath = url.replace(/^file:\/\/[^/]*/i, '');
  const needles = [...new Set([filePath, url, encodedPath].filter(Boolean))];
  const matches = (text) => needles.some((needle) => {
    const value = String(text || '');
    let start = -1;
    while ((start = value.indexOf(needle, start + 1)) !== -1) {
      const before = value[start - 1];
      const end = start + needle.length;
      const after = value[end];
      if ((!before || /[\s"'\x60(<\[=:：，。]/.test(before))
        && (!after || /[\s"'\x60)>\]?#,，。;；:：]/.test(after)
          || (after === '.' && (end + 1 === value.length || /\s/.test(value[end + 1]))))) return true;
    }
    return false;
  });
  const matchesPayload = (value) => {
    if (typeof value === 'string') return matches(value);
    return Boolean(value && typeof value === 'object' && Object.values(value).some(matchesPayload));
  };
  return { url, needles, matches, matchesPayload };
}

export function extractAssistantText(payloadJson) {
  const parsed = safeJsonParse(payloadJson, null);
  const body = parsed?.body || parsed;
  if (!body || typeof body !== 'object') return '';
  if (typeof body.text === 'string' && body.text.trim()) return body.text.trim();
  if (Array.isArray(body.blocks)) {
    const parts = [];
    for (const blk of body.blocks) {
      if (blk && typeof blk === 'object' && blk.type === 'text' && typeof blk.text === 'string') {
        parts.push(blk.text);
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

export function extractContextUsage(payloadJson) {
  const parsed = safeJsonParse(payloadJson, null);
  const cu = parsed?.body?.contextUsage || parsed?.contextUsage;
  if (!cu || typeof cu !== 'object') return { totalTokens: 0, windowTokens: 0 };
  const used = cu.used;
  const usage = used?.usage || cu.usage || {};
  const tokenCount = value => Number.isFinite(value) && value >= 0 ? value : 0;
  const usageTokens = tokenCount(usage.inputTokens)
    + tokenCount(usage.cacheReadInputTokens)
    + tokenCount(usage.cacheCreationInputTokens);
  const reportedUsed = tokenCount(used?.usedTokens) || tokenCount(cu.usedTokens);
  const totalTokens = reportedUsed || tokenCount(usageTokens);
  const windowTokens = tokenCount(cu.window?.tokens) || tokenCount(used?.windowTokens) || tokenCount(cu.windowTokens);
  return { totalTokens, windowTokens };
}

export function extractSessionIdFromTabId(tabId) {
  const s = String(tabId || '').trim();
  if (!s) return '';
  if (s.startsWith('structured-agent-session-')) {
    const rest = s.slice('structured-agent-session-'.length);
    return rest.split(':')[0] || '';
  }
  if (s.startsWith('agent-session:')) {
    return s.slice('agent-session:'.length).split(':')[0] || '';
  }
  return '';
}

/**
 * 统一只读 SQLite 引擎抽象：支持 bun:sqlite、node:sqlite 与常驻 Python 兜底。
 */
export class ReadOnlySqliteDriver {
  constructor({ pythonBin = '/usr/bin/python3', preferDriver = 'auto' } = {}) {
    this.pythonBin = pythonBin;
    this.preferDriver = preferDriver;
    this.kind = null; // 'bun' | 'node' | 'python'
    this.mod = null;
    this.conns = new Map(); // dbPath -> { ino, db }
    this.pyProc = null;
    this.pyRl = null;
    this.pyPending = new Map();
    this.pyNextId = 1;
  }

  async init() {
    if (this.kind) return this.kind;
    if (this.preferDriver === 'auto' || this.preferDriver === 'bun') {
      try {
        const mod = await import('bun:sqlite');
        if (mod?.Database) {
          this.kind = 'bun';
          this.mod = mod;
          return this.kind;
        }
      } catch {}
    }
    if (this.preferDriver === 'auto' || this.preferDriver === 'node') {
      try {
        const mod = await import('node:sqlite');
        if (mod?.DatabaseSync) {
          this.kind = 'node';
          this.mod = mod;
          return this.kind;
        }
      } catch {}
    }
    this.kind = 'python';
    return this.kind;
  }

  _getNativeConn(dbPath) {
    const st = fs.statSync(dbPath);
    const cached = this.conns.get(dbPath);
    if (cached && cached.ino === st.ino) return cached.db;
    if (cached) {
      try { cached.db.close(); } catch {}
      this.conns.delete(dbPath);
    }
    let db;
    if (this.kind === 'bun') {
      db = new this.mod.Database(dbPath, { readonly: true });
      try { db.exec('PRAGMA busy_timeout = 80; PRAGMA query_only = ON;'); } catch {}
    } else {
      db = new this.mod.DatabaseSync(dbPath, { readOnly: true });
      try { db.exec('PRAGMA busy_timeout = 80; PRAGMA query_only = ON;'); } catch {}
    }
    this.conns.set(dbPath, { ino: st.ino, db });
    return db;
  }

  _ensurePythonProc() {
    if (this.pyProc && !this.pyProc.killed && this.pyProc.exitCode === null) return;
    const proc = spawn(this.pythonBin, ['-B', PY_DAEMON_SCRIPT], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const msg = safeJsonParse(line, null);
      if (!msg || !this.pyPending.has(msg.id)) return;
      const { resolve, reject } = this.pyPending.get(msg.id);
      this.pyPending.delete(msg.id);
      if (msg.ok) resolve(msg.rows || []);
      else reject(new Error(msg.error || 'sqlite_ro_daemon_error'));
    });
    proc.on('exit', () => {
      for (const { reject } of this.pyPending.values()) {
        reject(new Error('sqlite_ro_daemon_exited'));
      }
      this.pyPending.clear();
      this.pyProc = null;
      this.pyRl = null;
    });
    this.pyProc = proc;
    this.pyRl = rl;
  }

  async all(dbPath, sql, params = []) {
    await this.init();
    if (!fs.existsSync(dbPath)) {
      throw Object.assign(new Error(`db_missing:${dbPath}`), { code: 'ENOENT' });
    }
    if (this.kind === 'bun' || this.kind === 'node') {
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const db = this._getNativeConn(dbPath);
          const stmt = db.prepare(sql);
          return stmt.all(...params) || [];
        } catch (err) {
          lastErr = err;
          const msg = String(err?.message || '');
          // 数据库文件被重建/轮换或短暂忙锁：清理句柄并短暂重试
          if (attempt < 2 && (msg.includes('SQLITE_BUSY') || msg.includes('SQLITE_LOCKED') || msg.includes('disk I/O') || msg.includes('database schema has changed'))) {
            const cached = this.conns.get(dbPath);
            if (cached) {
              try { cached.db.close(); } catch {}
              this.conns.delete(dbPath);
            }
            await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
            continue;
          }
          break;
        }
      }
      throw lastErr;
    }

    this._ensurePythonProc();
    const id = this.pyNextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pyPending.has(id)) {
          this.pyPending.delete(id);
          reject(new Error('sqlite_ro_timeout'));
        }
      }, 2500);
      this.pyPending.set(id, {
        resolve: (rows) => { clearTimeout(timer); resolve(rows); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      try {
        this.pyProc.stdin.write(`${JSON.stringify({ id, db: dbPath, sql, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pyPending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    for (const { db } of this.conns.values()) {
      try { db.close(); } catch {}
    }
    this.conns.clear();
    if (this.pyProc) {
      try { this.pyProc.stdin.write(`${JSON.stringify({ id: 0, op: 'close' })}\n`); } catch {}
      try { this.pyProc.kill(); } catch {}
      this.pyProc = null;
    }
    if (this.pyRl) {
      try { this.pyRl.close(); } catch {}
      this.pyRl = null;
    }
  }
}

export class OrcaNativeStore {
  constructor(dbPaths = createOrcaDbPaths(), options = {}) {
    this.paths = dbPaths;
    this.driver = new ReadOnlySqliteDriver(options);
    this.schemaVerified = { chat: null, profile: null, orchestration: null, vaultSearch: null };
    this.htmlPathCache = new Map();
    this.sessionCache = new Map(); // sessionId -> { watermark, detail }
    this.profileCache = { wsRev: -1, uiRev: -1, settingsRev: -1, value: null };
  }

  async verifySchema(dbPath, requiredSpec) {
    if (!fs.existsSync(dbPath)) {
      return { ok: false, reason: 'db_missing', missing: [path.basename(dbPath)] };
    }
    try {
      const tables = await this.driver.all(
        dbPath,
        "SELECT name FROM sqlite_master WHERE type='table'",
      );
      const tableSet = new Set(tables.map((r) => String(r.name)));
      const missing = [];
      for (const [tbl, cols] of Object.entries(requiredSpec)) {
        if (!tableSet.has(tbl)) {
          missing.push(`table:${tbl}`);
          continue;
        }
        const info = await this.driver.all(dbPath, `PRAGMA table_info("${tbl}")`);
        const colSet = new Set(info.map((c) => String(c.name)));
        for (const col of cols) {
          if (!colSet.has(col)) missing.push(`${tbl}.${col}`);
        }
      }
      if (missing.length > 0) {
        return { ok: false, reason: 'schema_mismatch', missing };
      }
      return { ok: true, reason: '', missing: [] };
    } catch (err) {
      return { ok: false, reason: `schema_probe_error:${err?.message || err}`, missing: [] };
    }
  }

  async ensureChatSchema() {
    if (this.schemaVerified.chat?.ok) return this.schemaVerified.chat;
    const res = await this.verifySchema(this.paths.chatDb, CHAT_REQUIRED_TABLES);
    if (res.ok) {
      try {
        const cols = await this.driver.all(this.paths.chatDb, 'PRAGMA table_info("journal_submission_attempts")');
        const items = await this.driver.all(this.paths.chatDb, 'PRAGMA table_info("journal_items")');
        res.visibleItem = items.some(({ name }) => name === 'hidden') ? 'ji.hidden = 0' : '1';
        res.hasSteer = cols.some(({ name }) => name === 'steer_turn_item_id');
        res.hasSubmissionEpoch = cols.some(({ name }) => name === 'epoch');
        res.hasSubmissionItem = cols.some(({ name }) => name === 'item_id');
        res.hasSubmissionPayloadJson = cols.some(({ name }) => name === 'payload_json');
      } catch (err) {
        return { ok: false, reason: `chat_schema_probe_error:${err?.message || err}`, missing: [] };
      }
    }
    this.schemaVerified.chat = res;
    return res;
  }

  async ensureProfileSchema() {
    if (this.schemaVerified.profile?.ok) return this.schemaVerified.profile;
    const res = await this.verifySchema(this.paths.profileDb, PROFILE_REQUIRED_TABLES);
    this.schemaVerified.profile = res;
    return res;
  }

  async ensureVaultSearchSchema() {
    if (!this.paths.vaultSearchDb) return { ok: false };
    if (this.schemaVerified.vaultSearch?.ok) return this.schemaVerified.vaultSearch;
    const { ok } = await this.verifySchema(this.paths.vaultSearchDb, VAULT_SEARCH_TABLES);
    this.schemaVerified.vaultSearch = { ok };
    return this.schemaVerified.vaultSearch;
  }

  async ensureOrchestrationSchema() {
    if (this.schemaVerified.orchestration?.ok) return this.schemaVerified.orchestration;
    if (!this.paths.orchestrationDb || !fs.existsSync(this.paths.orchestrationDb)) {
      return { ok: false, reason: 'db_missing', missing: ['orchestration.db'] };
    }
    const base = await this.verifySchema(this.paths.orchestrationDb, ORCHESTRATION_REQUIRED_TABLES);
    if (!base.ok) {
      this.schemaVerified.orchestration = base;
      return base;
    }
    try {
      const [tables, dcCols, runCols] = await Promise.all([
        this.driver.all(this.paths.orchestrationDb, "SELECT name FROM sqlite_master WHERE type='table'"),
        this.driver.all(this.paths.orchestrationDb, 'PRAGMA table_info("dispatch_contexts")'),
        this.driver.all(this.paths.orchestrationDb, 'PRAGMA table_info("runs")'),
      ]);
      const tableSet = new Set(tables.map((r) => String(r.name)));
      const dcColSet = new Set(dcCols.map((c) => String(c.name)));
      const runColSet = new Set(runCols.map((c) => String(c.name)));
      const hasCols = async (tbl, cols) => {
        if (!tableSet.has(tbl)) return false;
        const info = await this.driver.all(this.paths.orchestrationDb, `PRAGMA table_info("${tbl}")`);
        const set = new Set(info.map((c) => String(c.name)));
        return cols.every((c) => set.has(c));
      };
      const [hasPresence, hasUndecidedGone, hasRemoteDispatches, hasTasks, hasTaskTitle] = await Promise.all([
        hasCols('worker_presence', ['dispatch_id', 'presence']),
        hasCols('undecided_gone_workers', ['dispatch_id']),
        hasCols('remote_dispatches', ['dispatch_id', 'run_id', 'task_id', 'status', 'worker_state', 'task_settled_here', 'created_at', 'creator_orca_session_id', 'creator_pane_key']),
        hasCols('tasks', ['id', 'status']),
        hasCols('tasks', ['display_name', 'task_title']),
      ]);
      const res = {
        ...base,
        hasPresence,
        hasUndecidedGone,
        hasRemoteDispatches,
        hasTasks,
        hasTaskTitle,
        hasCreatorPaneKey: dcColSet.has('creator_pane_key'),
        hasAssigneePaneKey: dcColSet.has('assignee_pane_key'),
        hasDispatchedAt: dcColSet.has('dispatched_at'),
        hasCoordPaneKey: runColSet.has('coordinator_pane_key'),
      };
      this.schemaVerified.orchestration = res;
      return res;
    } catch (err) {
      const fail = { ok: false, reason: `orchestration_schema_error:${err?.message || err}`, missing: [] };
      this.schemaVerified.orchestration = fail;
      return fail;
    }
  }

  /**
   * 只读查询 Orca 原生编排库（orchestration.db）里正在运行的工作者（本地 + 远端），
   * 按发起方会话编号（creator_orca_session_id / runs.coordinator_orca_session_id）及终端窗格归组。
   * 编排库缺失时优雅返回空映射，不触发降级告警。
   */
  async readActiveOrchestrationWorkers() {
    const empty = { ok: true, available: false, bySessionId: {}, byPaneKey: {}, workersBySessionId: {}, workersByPaneKey: {} };
    if (!this.paths.orchestrationDb || !fs.existsSync(this.paths.orchestrationDb)) {
      return empty;
    }
    const schema = await this.ensureOrchestrationSchema();
    if (!schema.ok) {
      return { ...empty, ok: false, reason: schema.reason };
    }

    try {
      const localSql = `SELECT
          dc.id AS dispatch_id,
          dc.run_id,
          dc.task_id,
          dc.status AS dispatch_status,
          dc.creator_orca_session_id,
          dc.assignee_orca_session_id,
          ${schema.hasCreatorPaneKey ? 'dc.creator_pane_key' : 'NULL AS creator_pane_key'},
          ${schema.hasAssigneePaneKey ? 'dc.assignee_pane_key' : 'NULL AS assignee_pane_key'},
          dc.depth,
          wd.state AS worker_state,
          ${schema.hasDispatchedAt ? 'COALESCE(dc.dispatched_at, wd.created_at, dc.created_at)' : 'COALESCE(wd.created_at, dc.created_at)'} AS started_at,
          r.coordinator_orca_session_id,
          r.coordinator_orca_session_id_generation,
          r.consumer_generation,
          ${schema.hasCoordPaneKey ? 'r.coordinator_pane_key' : 'NULL AS coordinator_pane_key'},
          ${schema.hasPresence ? 'wp.presence AS worker_presence' : 'NULL AS worker_presence'},
          ${schema.hasTasks && schema.hasTaskTitle ? 'COALESCE(t.display_name, t.task_title) AS task_title' : 'NULL AS task_title'}
        FROM dispatch_contexts dc
        INNER JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
        LEFT JOIN runs r ON r.id = dc.run_id
        ${schema.hasPresence ? 'LEFT JOIN worker_presence wp ON wp.dispatch_id = dc.id' : ''}
        ${schema.hasTasks ? 'LEFT JOIN tasks t ON t.id = dc.task_id' : ''}
        WHERE dc.status IN ('pending', 'dispatched')
          AND dc.completed_at IS NULL
          AND wd.state IN ('starting', 'ready', 'stopping')
          ${schema.hasTasks ? "AND COALESCE(t.status, 'dispatched') NOT IN ('completed', 'failed')" : ''}
          ${schema.hasPresence ? "AND COALESCE(wp.presence, 'working') != 'gone'" : ''}
          ${schema.hasUndecidedGone ? 'AND NOT EXISTS (SELECT 1 FROM undecided_gone_workers ug WHERE ug.dispatch_id = dc.id)' : ''}`;

      const identitiesSql = `SELECT creator_orca_session_id, assignee_orca_session_id,
          ${schema.hasCreatorPaneKey ? 'creator_pane_key' : 'NULL AS creator_pane_key'},
          ${schema.hasAssigneePaneKey ? 'assignee_pane_key' : 'NULL AS assignee_pane_key'},
          ${schema.hasDispatchedAt ? 'COALESCE(dispatched_at, created_at)' : 'created_at'} AS dispatch_at,
          status IN ('pending', 'dispatched') AND completed_at IS NULL AS active
        FROM dispatch_contexts
        WHERE COALESCE(assignee_orca_session_id, '') != ''
          ${schema.hasAssigneePaneKey ? "OR COALESCE(assignee_pane_key, '') != ''" : ''}`;
      const queries = [this.driver.all(this.paths.orchestrationDb, localSql),
        this.driver.all(this.paths.orchestrationDb, identitiesSql)];
      if (schema.hasRemoteDispatches) {
        const remoteSql = `SELECT
            rd.dispatch_id,
            rd.run_id,
            rd.task_id,
            rd.status AS dispatch_status,
            rd.creator_orca_session_id,
            NULL AS assignee_orca_session_id,
            rd.creator_pane_key,
            NULL AS assignee_pane_key,
            1 AS depth,
            COALESCE(rd.worker_state, 'starting') AS worker_state,
            rd.created_at AS started_at,
            r.coordinator_orca_session_id,
            r.coordinator_orca_session_id_generation,
            r.consumer_generation,
            ${schema.hasCoordPaneKey ? 'r.coordinator_pane_key' : 'NULL AS coordinator_pane_key'},
            NULL AS worker_presence,
            ${schema.hasTasks && schema.hasTaskTitle ? 'COALESCE(t.display_name, t.task_title) AS task_title' : 'NULL AS task_title'},
            1 AS is_remote
          FROM remote_dispatches rd
          LEFT JOIN runs r ON r.id = rd.run_id
          ${schema.hasTasks ? 'LEFT JOIN tasks t ON t.id = rd.task_id' : ''}
          WHERE rd.task_settled_here = 0
            AND rd.status IN ('pending', 'dispatched')
            AND COALESCE(rd.worker_state, 'starting') IN ('starting', 'ready', 'stopping')
            ${schema.hasTasks ? "AND COALESCE(t.status, 'dispatched') NOT IN ('completed', 'failed')" : ''}`;
        queries.push(this.driver.all(this.paths.orchestrationDb, remoteSql));
      }

      const [localRows, identities, remoteRows = []] = await Promise.all(queries);
      const bySessionId = {};
      const byPaneKey = {};
      const seenBySid = new Map();
      const seenByPane = new Map();

      const addWorker = (bucketMap, seenMap, ownerKey, item) => {
        if (!ownerKey) return;
        let seen = seenMap.get(ownerKey);
        if (!seen) {
          seen = new Set();
          seenMap.set(ownerKey, seen);
        }
        if (seen.has(item.dispatchId)) return;
        seen.add(item.dispatchId);
        let entry = bucketMap[ownerKey];
        if (!entry) {
          entry = { count: 0, startedAtSec: 0, workers: [] };
          bucketMap[ownerKey] = entry;
        }
        entry.count += 1;
        if (item.startedAtSec > 0 && (entry.startedAtSec === 0 || item.startedAtSec < entry.startedAtSec)) {
          entry.startedAtSec = item.startedAtSec;
        }
        entry.workers.push(item);
      };

      for (const row of [...(localRows || []), ...(remoteRows || [])]) {
        const dispatchId = String(row.dispatch_id || '').trim();
        if (!dispatchId) continue;
        const assigneeSid = String(row.assignee_orca_session_id || '').trim();
        const creatorSid = String(row.creator_orca_session_id || '').trim();
        const assigneePane = String(row.assignee_pane_key || '').trim();
        const creatorPane = String(row.creator_pane_key || '').trim();
        // 排除自记账行（creator 与 assignee 相同不是真实委派，session 与 pane 都不计入）
        if ((creatorSid && assigneeSid && creatorSid === assigneeSid)
            || (creatorPane && assigneePane && creatorPane === assigneePane)) {
          continue;
        }
        const depth = Number(row.depth);
        const coordSid = String(row.coordinator_orca_session_id || '').trim();
        const coordGenValid = row.coordinator_orca_session_id_generation != null
          && row.consumer_generation != null
          && Number(row.coordinator_orca_session_id_generation) === Number(row.consumer_generation);

        let ownerSid = '';
        if (creatorSid) {
          ownerSid = creatorSid;
        } else if (depth === 1 && coordSid && coordGenValid && (!assigneeSid || coordSid !== assigneeSid)) {
          ownerSid = coordSid;
        }

        const coordPane = depth === 1 ? String(row.coordinator_pane_key || '').trim() : '';
        let ownerPane = creatorPane || coordPane;
        if (ownerPane && assigneePane && ownerPane === assigneePane) ownerPane = '';

        const item = {
          dispatchId,
          taskId: String(row.task_id || ''),
          title: String(row.task_title || '').trim(),
          state: String(row.worker_state || '').toLowerCase(),
          presence: String(row.worker_presence || '').toLowerCase(),
          startedAtSec: parseUtcTimestampSec(row.started_at),
          remote: Boolean(row.is_remote),
        };
        if (ownerSid) addWorker(bySessionId, seenBySid, ownerSid, item);
        if (ownerPane) addWorker(byPaneKey, seenByPane, ownerPane, item);
      }

      const workersBySessionId = Object.create(null);
      const workersByPaneKey = Object.create(null);
      for (const row of identities) {
        const creatorSessionId = String(row.creator_orca_session_id || '').trim().toLowerCase();
        const assigneePane = String(row.assignee_pane_key || '').trim();
        const creatorPane = String(row.creator_pane_key || '').trim();
        const assigneeSid = String(row.assignee_orca_session_id || extractSessionIdFromTabId(assigneePane)).trim().toLowerCase();
        if ((creatorSessionId && creatorSessionId === assigneeSid)
            || (creatorPane && creatorPane === assigneePane)) continue;

        const latestDispatchAtSec = normalizeSec(row.dispatch_at) || parseUtcTimestampSec(row.dispatch_at);
        const mergeIdentity = (map, key) => {
          if (!key) return;
          const previous = map[key];
          if (previous && previous.latestDispatchAtSec > latestDispatchAtSec) {
            previous.hasActiveDispatch ||= Boolean(row.active);
          } else {
            map[key] = { latestDispatchAtSec, creatorSessionId,
              hasActiveDispatch: Boolean(previous?.hasActiveDispatch || row.active) };
          }
        };
        mergeIdentity(workersBySessionId, assigneeSid);
        const panePrefix = assigneePane.startsWith('agent-session:') ? '' : assigneePane.split(':')[0];
        for (const pane of new Set([assigneePane, panePrefix])) {
          mergeIdentity(workersByPaneKey, pane);
        }
      }
      return { ok: true, available: true, bySessionId, byPaneKey,
        workersBySessionId: { ...workersBySessionId }, workersByPaneKey: { ...workersByPaneKey } };
    } catch (err) {
      this.schemaVerified.orchestration = null;
      return { ...empty, ok: false, reason: `orchestration_db_read_error:${err?.message || err}` };
    }
  }

  /**
   * 增量追赶读取全部打开的 Orca 原生结构化聊天会话。
   * 缓存按原始序号、代次、悬卡数刷新。用户操作只比较仍可见的序号。
   */
  async readStructuredChats() {
    const schema = await this.ensureChatSchema();
    if (!schema.ok) {
      return { ok: false, degraded: true, reason: schema.reason, missing: schema.missing, sessions: [], cacheHits: 0, cacheMisses: 0 };
    }

    try {
      const rows = await this.driver.all(
        this.paths.chatDb,
        `SELECT
           t.session_id,
           t.tab_id,
           t.position,
           r.record_json,
           r.adopted_native_id,
           ${journalColumns(schema, 't.session_id')}
         FROM agent_session_tabs t
         LEFT JOIN agent_session_records r ON r.session_id = t.session_id
         LEFT JOIN journal_chat_state s ON s.session_id = t.session_id
         ORDER BY t.position ASC`,
      );

      const openIds = new Set();
      let cacheHits = 0;
      let cacheMisses = 0;
      const sessions = [];

      for (const row of rows) {
        const sid = String(row.session_id || '');
        if (!sid) continue;
        openIds.add(sid);

        const rec = safeJsonParse(row.record_json, {}) || {};
        const lastTurn = rec.lastTurn && typeof rec.lastTurn === 'object' ? rec.lastTurn : {};
        const epoch = String(row.epoch || '');
        const lastSequence = Number(row.last_sequence) || 0;
        const lastSubmitAtSec = normalizeSec(row.last_submit_at);
        const lastTurnAtSec = normalizeSec(lastTurn.at);
        const lastActivityAtSec = normalizeSec(row.last_activity_at);

        const pendingCardCnt = Number(row.pending_card_cnt) || 0;
        const watermark = `${epoch}|${lastSequence}|${pendingCardCnt}|${lastTurnAtSec}`;
        let detail = null;
        const cached = this.sessionCache.get(sid);
        if (cached && cached.watermark === watermark) {
          detail = cached.detail;
          cacheHits += 1;
        } else {
          detail = await this._readSessionJournalDetail(sid, epoch, schema);
          this.sessionCache.set(sid, { watermark, detail });
          cacheMisses += 1;
        }

        const worktreeId = String(rec.location?.workspaceId || row.workspace_id || '');
        const { title, providerTitle } = sessionTitles(rec);
        const createdAtSec = normalizeSec(rec.createdAt);
        const lastTurnSettledAtSec = lastTurn.state === 'settled'
          ? lastTurnAtSec
          : Math.max(detail.lastCompletedTurnAtSec, 0);

        // 优先用 journal_items 里的完整正文；若尚未落盘则回退 lastTurn.reply
        const lastAssistantMessage = detail.lastAssistantMessage || String(lastTurn.reply || '');

        const paneKey = String(row.tab_id || `structured-agent-session-${sid}`);

        sessions.push({
          orcaSessionId: sid,
          nativeId: String(row.adopted_native_id || ''),
          nativeIds: sessionNativeIds(row.adopted_native_id, rec),
          kind: 'chat',
          source: 'orca_db',
          ...sessionAgents(rec),
          worktreeId,
          workspaceId: worktreeId,
          isBot: isBotRecord(rec, sessionWsPath(worktreeId, rec)),
          paneKey,
          tabId: String(row.tab_id || ''),
          tabPosition: Number(row.position) || 0,
          title: title || '未命名会话',
          providerTitle,
          lastAssistantMessage,
          createdAtSec,
          lastTurnAtSec,
          lastTurnSettledAtSec,
          lastSubmitAtSec,
          lastDirectUserSubmitAtSec: normalizeSec(row.last_direct_user_submit_at),
          lastActivityAtSec,
          lastSequence,
          effectiveSequence: Number(row.effective_sequence) || 0,
          epoch,
          pendingCards: detail.pendingCards,
          lastColleagueReplyAtSec: detail.lastColleagueReplyAtSec,
          totalTokens: detail.totalTokens,
          windowTokens: detail.windowTokens,
          updatedAt: Math.max(lastActivityAtSec, lastTurnAtSec, lastSubmitAtSec) * 1000,
        });
      }

      // 清理已关闭标签页的缓存，防止内存堆积
      for (const oldSid of this.sessionCache.keys()) {
        if (!openIds.has(oldSid)) this.sessionCache.delete(oldSid);
      }

      return { ok: true, degraded: false, reason: '', missing: [], sessions, cacheHits, cacheMisses };
    } catch (err) {
      // 重置 schema 校验以便下次重试
      this.schemaVerified.chat = null;
      return {
        ok: false,
        degraded: true,
        reason: `chat_db_read_error:${err?.message || err}`,
        missing: [],
        sessions: [],
        cacheHits: 0,
        cacheMisses: 0,
      };
    }
  }

  async _readSessionJournalDetail(sessionId, epoch, schema) {
    if (!epoch) {
      return {
        pendingCards: [],
        lastCompletedTurnAtSec: 0,
        lastAssistantMessage: '',
        totalTokens: 0,
        windowTokens: 0,
        lastColleagueReplyAtSec: 0,
      };
    }

    // 桥接直送和 RL 转交都由程序投递，标题【…同事来信…】。本人输入或自检正文提到这几个字都不算回信。
    const relayText = `ltrim(CASE WHEN json_valid(ji.payload_json) THEN COALESCE(json_extract(ji.payload_json, '$.body.text'),
      json_extract(ji.payload_json, '$.body.blocks[0].text'), '') ELSE '' END)`;
    const canReadRelay = schema.hasSubmissionPayloadJson && schema.hasSubmissionItem && schema.hasSubmissionEpoch;
    const [pendingRows, turnRows, ctxRows, proseRows, relayRows] = await Promise.all([
      this.driver.all(
        this.paths.chatDb,
        `SELECT item_id, kind, sequence
           FROM journal_items ji
          WHERE session_id = ? AND epoch = ? AND ${schema.visibleItem} AND root = 1
            AND kind IN ('question', 'approval')
            AND lifecycle_state = 'pending'
          ORDER BY sequence DESC`,
        [sessionId, epoch],
      ),
      this.driver.all(
        this.paths.chatDb,
        `SELECT turn_completed_at
           FROM journal_items ji
          WHERE session_id = ? AND epoch = ? AND ${schema.visibleItem} AND turn_marker = 1 AND turn_completed_at > 0
          ORDER BY sequence DESC, sequence_index DESC
          LIMIT 1`,
        [sessionId, epoch],
      ),
      this.driver.all(
        this.paths.chatDb,
        `SELECT payload_json
           FROM journal_items ji
          WHERE session_id = ? AND epoch = ? AND ${schema.visibleItem} AND (context_window != 0 OR turn_marker = 1)
          ORDER BY sequence DESC, sequence_index DESC
          LIMIT 8`,
        [sessionId, epoch],
      ),
      this.driver.all(
        this.paths.chatDb,
        `SELECT payload_json
           FROM journal_items ji
          WHERE session_id = ? AND epoch = ? AND ${schema.visibleItem} AND assistant_prose = 1
          ORDER BY sequence DESC, sequence_index DESC
          LIMIT 1`,
        [sessionId, epoch],
      ),
      canReadRelay ? this.driver.all(
        this.paths.chatDb,
        `SELECT a.submitted_at
           FROM journal_submission_attempts a
           JOIN journal_items ji ON ji.session_id = a.session_id AND ji.epoch = a.epoch AND ji.item_id = a.item_id
          WHERE a.session_id = ? AND a.epoch = ? AND a.current = 1 AND ${schema.visibleItem}
            AND json_extract(CASE WHEN json_valid(a.payload_json) THEN a.payload_json ELSE '{}' END, '$.origin') = 'host'
            AND ji.payload_json LIKE '%同事来信%' AND ${relayText} LIKE '【%'
            AND instr(${relayText}, '同事来信') BETWEEN 1 AND instr(${relayText}, '】')
          ORDER BY a.submitted_at DESC
          LIMIT 1`,
        [sessionId, epoch],
      ) : [],
    ]);

    const pendingCards = pendingRows.map(r => ({
      itemId: String(r.item_id), kind: String(r.kind), sequence: Number(r.sequence) || 0,
    }));
    const lastCompletedTurnAtSec = normalizeSec(turnRows[0]?.turn_completed_at);
    let totalTokens = 0;
    let windowTokens = 0;
    for (const row of ctxRows) {
      const usage = extractContextUsage(row.payload_json);
      if (!totalTokens && usage.totalTokens > 0) {
        totalTokens = usage.totalTokens;
        windowTokens = usage.windowTokens || windowTokens;
      } else if (!windowTokens) {
        windowTokens = usage.windowTokens;
      }
      if (totalTokens && windowTokens) break;
    }
    const lastAssistantMessage = proseRows?.[0]?.payload_json ? extractAssistantText(proseRows[0].payload_json) : '';

    return {
      pendingCards,
      lastCompletedTurnAtSec,
      lastAssistantMessage,
      totalTokens,
      windowTokens,
      lastColleagueReplyAtSec: normalizeSec(relayRows[0]?.submitted_at),
    };
  }

  /**
   * 读取 Orca 界面状态库（profile-state.db）：当前激活工作区、当前分组真实选中的标签页、以及各会话的已查看确认时刻。
   * 通过 revision 号判断是否需要重读，未变化时直接命中内存缓存。
   */
  async readProfileFocus() {
    const schema = await this.ensureProfileSchema();
    if (!schema.ok) {
      return {
        ok: false,
        degraded: true,
        reason: schema.reason,
        activeWorktreeId: '',
        focusedSessionId: '',
        acknowledgedBySessionId: {},
        acknowledgedByPanePrefix: {},
        openTabSessionIds: [],
        openTabWorktreeBySessionId: {},
        openTabIds: [],
        openTabWorktreeByTabId: {},
        tabSlotBySessionId: {},
        tabSlotByTabId: {},
        hasTabGroupsData: false,
        activeGroupRecentTabIds: [],
        activeBrowserTab: null,
      };
    }

    try {
      const [wsMetaRows, uiMetaRows, settingsMetaRows] = await Promise.all([
        this.driver.all(
          this.paths.profileDb,
          "SELECT revision FROM profile_state_document_parts_meta WHERE domain = 'workspaceSession' LIMIT 1",
        ),
        this.driver.all(
          this.paths.profileDb,
          "SELECT revision FROM profile_state_documents WHERE domain = 'ui' LIMIT 1",
        ),
        this.driver.all(
          this.paths.profileDb,
          "SELECT revision FROM profile_state_documents WHERE domain = 'settings' LIMIT 1",
        ),
      ]);

      const wsRev = Number(wsMetaRows?.[0]?.revision ?? -1);
      const uiRev = Number(uiMetaRows?.[0]?.revision ?? -1);
      const settingsRev = Number(settingsMetaRows?.[0]?.revision ?? -1);
      if (
        this.profileCache.value
        && this.profileCache.wsRev === wsRev
        && this.profileCache.uiRev === uiRev
        && this.profileCache.settingsRev === settingsRev
      ) {
        return { ...this.profileCache.value, cacheHit: true };
      }

      const [partRows, uiDocRows, settingsDocRows] = await Promise.all([
        this.driver.all(
          this.paths.profileDb,
          `SELECT part_key, payload
             FROM profile_state_document_parts
            WHERE domain = 'workspaceSession'
              AND (
                part_key = '["activeWorktreeId"]'
                OR part_key = '["activeWorkspaceKey"]'
                OR part_key LIKE '["activeGroupIdByWorktree",%'
                OR part_key LIKE '["tabGroups",%'
                OR part_key LIKE '["activeTabTypeByWorktree",%'
              )`,
        ),
        this.driver.all(
          this.paths.profileDb,
          "SELECT payload FROM profile_state_documents WHERE domain = 'ui' LIMIT 1",
        ),
        this.driver.all(
          this.paths.profileDb,
          "SELECT payload FROM profile_state_documents WHERE domain = 'settings' LIMIT 1",
        ),
      ]);

      let activeWorktreeId = '';
      let activeWorkspaceKey = '';
      const activeGroupByWs = new Map();
      const tabGroupsByWs = new Map();
      const activeTabTypeByWs = new Map();

      for (const row of partRows) {
        const keyArr = safeJsonParse(row.part_key, null);
        const val = safeJsonParse(row.payload, null);
        if (!Array.isArray(keyArr) || keyArr.length === 0) continue;
        if (keyArr[0] === 'activeWorktreeId' && typeof val === 'string') {
          activeWorktreeId = val;
        } else if (keyArr[0] === 'activeWorkspaceKey' && typeof val === 'string') {
          activeWorkspaceKey = val;
        } else if (keyArr[0] === 'activeGroupIdByWorktree' && keyArr[1] && typeof val === 'string') {
          activeGroupByWs.set(String(keyArr[1]), val);
        } else if (keyArr[0] === 'tabGroups' && keyArr[1] && Array.isArray(val)) {
          tabGroupsByWs.set(String(keyArr[1]), val);
        } else if (keyArr[0] === 'activeTabTypeByWorktree' && keyArr[1] && typeof val === 'string') {
          activeTabTypeByWs.set(String(keyArr[1]), val);
        }
      }

      if (!activeWorktreeId && activeWorkspaceKey) {
        if (activeWorkspaceKey.startsWith('worktree:')) activeWorktreeId = activeWorkspaceKey.slice('worktree:'.length);
        else if (activeWorkspaceKey.startsWith('folder:')) activeWorktreeId = activeWorkspaceKey;
      }

      let activeTabId = '';
      let focusedSessionId = '';
      let activeGroupRecentTabIds = [];
      const activeTabByWorktree = {};
      const activeGroupTabOrderByWorktree = {};
      const activeGroupCountByWorktree = {};
      const openTabSessionIdSet = new Set();
      const openTabWorktreeBySessionId = {};
      const tabSlotBySessionId = {};
      const openTabIdSet = new Set();
      const openTabWorktreeByTabId = {};
      const tabSlotByTabId = {};

      for (const [wsKey, groups] of tabGroupsByWs.entries()) {
        const gid = activeGroupByWs.get(wsKey);
        const targetGroup = (gid ? groups.find((g) => g && g.id === gid) : null) || groups[0];
        activeGroupTabOrderByWorktree[wsKey] = Array.isArray(targetGroup?.tabOrder) ? targetGroup.tabOrder : [];
        activeGroupCountByWorktree[wsKey] = groups.length;
        const tid = targetGroup?.activeTabId ? String(targetGroup.activeTabId) : '';
        if (tid) activeTabByWorktree[wsKey] = tid;
        if (sameWorkspace(wsKey, activeWorktreeId)) {
          if (Array.isArray(targetGroup?.recentTabIds)) activeGroupRecentTabIds = targetGroup.recentTabIds;
          activeTabId = tid;
          focusedSessionId = extractSessionIdFromTabId(tid);
        }
        const activeGid = targetGroup?.id ? String(targetGroup.id) : '';
        for (const g of groups || []) {
          if (!g || typeof g !== 'object') continue;
          const groupId = String(g.id || '');
          const isActiveGroup = groups.length <= 1 || groupId === activeGid;
          const order = Array.isArray(g.tabOrder) ? g.tabOrder : [];
          for (let idx = 0; idx < order.length; idx += 1) {
            const rawTid = String(order[idx] || '').trim();
            const slot = {
              worktreeId: wsKey,
              groupId,
              isActiveGroup,
              index: idx,
              groupCount: groups.length,
            };
            if (rawTid) {
              openTabIdSet.add(rawTid);
              openTabWorktreeByTabId[rawTid] = wsKey;
              tabSlotByTabId[rawTid] = slot;
            }
            const tabSid = extractSessionIdFromTabId(rawTid);
            if (tabSid) {
              openTabSessionIdSet.add(tabSid);
              openTabWorktreeBySessionId[tabSid] = wsKey;
              tabSlotBySessionId[tabSid] = slot;
            }
          }
          if (g.activeTabId) {
            const rawActTid = String(g.activeTabId || '').trim();
            if (rawActTid) {
              openTabIdSet.add(rawActTid);
              openTabWorktreeByTabId[rawActTid] = wsKey;
            }
            const actSid = extractSessionIdFromTabId(rawActTid);
            if (actSid) {
              openTabSessionIdSet.add(actSid);
              openTabWorktreeBySessionId[actSid] = wsKey;
            }
          }
        }
      }

      const settingsDoc = safeJsonParse(settingsDocRows?.[0]?.payload, {}) || {};
      const kb = settingsDoc.keybindings && typeof settingsDoc.keybindings === 'object' ? settingsDoc.keybindings : null;
      const hasDefaultTabIndexShortcut = !(kb && Object.prototype.hasOwnProperty.call(kb, 'tab.selectByIndex') && kb['tab.selectByIndex'] != null);

      const acknowledgedBySessionId = {};
      const acknowledgedByPanePrefix = {};
      const uiDoc = safeJsonParse(uiDocRows?.[0]?.payload, {}) || {};
      const ackMap = uiDoc.acknowledgedAgentsByPaneKey;
      if (ackMap && typeof ackMap === 'object') {
        for (const [paneKey, rawTs] of Object.entries(ackMap)) {
          const sec = normalizeSec(rawTs);
          if (!sec) continue;
          const sid = extractSessionIdFromTabId(paneKey);
          if (sid && sec > (acknowledgedBySessionId[sid] || 0)) {
            acknowledgedBySessionId[sid] = sec;
          }
          const prefix = String(paneKey || '').trim().split(':')[0] || '';
          if (prefix && sec > (acknowledgedByPanePrefix[prefix] || 0)) {
            acknowledgedByPanePrefix[prefix] = sec;
          }
        }
      }

      const activeTabType = activeTabTypeByWs.get(activeWorktreeId) || '';
      const activeBrowserTab = !focusedSessionId && activeWorktreeId && (activeTabType === 'browser' || activeTabId)
        ? await this._readActiveBrowserTab(activeWorktreeId, activeTabId, activeTabType)
        : null;
      const result = {
        ok: true,
        degraded: false,
        reason: '',
        wsRev,
        uiRev,
        settingsRev,
        activeWorktreeId,
        activeTabId,
        activeTabType,
        activeGroupRecentTabIds,
        activeBrowserTab,
        focusedSessionId,
        activeTabByWorktree,
        activeGroupTabOrderByWorktree,
        activeGroupCountByWorktree,
        openTabSessionIds: Array.from(openTabSessionIdSet),
        openTabWorktreeBySessionId,
        tabSlotBySessionId,
        openTabIds: Array.from(openTabIdSet),
        openTabWorktreeByTabId,
        tabSlotByTabId,
        hasDefaultTabIndexShortcut,
        hasTabGroupsData: tabGroupsByWs.size > 0,
        acknowledgedBySessionId,
        acknowledgedByPanePrefix,
        cacheHit: false,
      };
      this.profileCache = { wsRev, uiRev, settingsRev, value: result };
      return result;
    } catch (err) {
      this.schemaVerified.profile = null;
      return {
        ok: false,
        degraded: true,
        reason: `profile_db_read_error:${err?.message || err}`,
        activeWorktreeId: '',
        focusedSessionId: '',
        acknowledgedBySessionId: {},
        acknowledgedByPanePrefix: {},
        openTabSessionIds: [],
        openTabWorktreeBySessionId: {},
        openTabIds: [],
        openTabWorktreeByTabId: {},
        tabSlotBySessionId: {},
        tabSlotByTabId: {},
        hasTabGroupsData: false,
        activeGroupRecentTabIds: [],
        activeBrowserTab: null,
      };
    }
  }

  async readBrowserTabById(worktreeId, tabId) {
    return this._readActiveBrowserTab(worktreeId, tabId, '');
  }

  async _readActiveBrowserTab(worktreeId, tabId, tabType) {
    if (tabType && tabType !== 'browser') return null;
    try {
      const keys = ['unifiedTabs', 'browserTabsByWorktree', 'activeBrowserTabIdByWorktree']
        .map((key) => JSON.stringify([key, worktreeId]));
      const rows = await this.driver.all(this.paths.profileDb, `
        SELECT part_key, payload FROM profile_state_document_parts
         WHERE domain = 'workspaceSession' AND part_key IN (?, ?, ?)`, keys);
      const parts = new Map(rows.map((row) => [row.part_key, safeJsonParse(row.payload, null)]));
      const unified = parts.get(keys[0]);
      const tab = tabId && Array.isArray(unified) ? unified.find((item) => item?.id === tabId) : null;
      if (tab && tab.contentType !== 'browser') return null;
      const browserTabId = tab?.entityId || (tabType === 'browser' ? parts.get(keys[2]) : '');
      const browsers = parts.get(keys[1]);
      const browser = browserTabId && Array.isArray(browsers)
        ? browsers.find((item) => item?.id === browserTabId) : null;
      if (!browser) return null;
      const pageId = browser.activePageId || '';
      let page = null;
      if (pageId) {
        const pages = await this.driver.all(this.paths.profileDb, `
          SELECT payload FROM profile_state_document_parts WHERE domain = 'workspaceSession' AND part_key = ?`,
        [JSON.stringify(['browserPagesByWorkspace', browserTabId])]);
        const entries = safeJsonParse(pages[0]?.payload, null);
        if (Array.isArray(entries)) page = entries.find((item) => item?.id === pageId);
      }
      return { tabId, browserTabId, pageId, worktreeId,
        url: page?.url || browser.url || '', title: page?.title || browser.title || '' };
    } catch {
      return null;
    }
  }

  async readOpenBrowserPages() {
    const rows = await this.driver.all(this.paths.profileDb, `
      SELECT part_key, payload FROM profile_state_document_parts
       WHERE domain = 'workspaceSession' AND (
         part_key LIKE '["tabGroups",%' OR part_key LIKE '["unifiedTabs",%'
         OR part_key LIKE '["browserTabsByWorktree",%' OR part_key LIKE '["browserPagesByWorkspace",%'
       )`);
    const parts = new Map();
    for (const row of rows) {
      const key = safeJsonParse(row.part_key);
      const entries = safeJsonParse(row.payload);
      if (key?.length === 2 && Array.isArray(entries)) parts.set(JSON.stringify(key), entries);
    }
    const read = (key, id) => parts.get(JSON.stringify([key, id])) || [];
    const pages = [];
    for (const [key, browsers] of parts) {
      const [kind, worktreeId] = JSON.parse(key);
      if (kind !== 'browserTabsByWorktree') continue;
      const openTabIds = new Set(read('tabGroups', worktreeId)
        .flatMap((group) => group?.tabOrder || []));
      const unifiedByEntity = new Map(read('unifiedTabs', worktreeId)
        .filter((tab) => tab?.contentType === 'browser' && openTabIds.has(tab.id))
        .map((tab) => [tab.entityId, tab]));
      for (const browser of browsers) {
        const browserTabId = browser?.id;
        const unified = unifiedByEntity.get(browserTabId);
        if (!browserTabId || !unified) continue;
        const entries = read('browserPagesByWorkspace', browserTabId);
        const pageIds = Array.isArray(browser.pageIds) ? new Set(browser.pageIds) : null;
        const current = entries.filter((page) => page?.id && (!pageIds || pageIds.has(page.id)));
        if (!current.length && browser.activePageId && (!pageIds || pageIds.size === 1)) {
          current.push({ id: browser.activePageId, url: browser.url, title: browser.title });
        }
        for (const page of current) {
          pages.push({ worktreeId, unifiedTabId: unified.id, browserTabId, pageId: page.id,
            url: page.url || '', title: page.title || '', isPinned: unified.isPinned === true,
            pageCount: pageIds?.size || current.length });
        }
      }
    }
    return pages;
  }

  async readSessionAllKnownIds(sessionId) {
    const rows = await this.driver.all(this.paths.chatDb, `
      SELECT session_id, adopted_native_id, record_json FROM agent_session_records
       WHERE session_id = ? COLLATE NOCASE`, [sessionId]);
    const ids = rows.flatMap((row) => [row.session_id,
      ...sessionNativeIds(row.adopted_native_id, safeJsonParse(row.record_json) || {})]);
    return new Set([sessionId, ...ids].filter(Boolean).map((id) => String(id).toLowerCase()));
  }

  async didSessionReferenceHtmlPath(sessionId, filePath, rawUrl, lastAssistantMessage) {
    if (!sessionId || !filePath) return false;
    const { needles, matches, matchesPayload } = htmlPathMatcher(filePath, rawUrl);
    if (matches(lastAssistantMessage) || matches(this.sessionCache.get(sessionId)?.detail?.lastAssistantMessage)) return true;
    const rows = await this.driver.all(this.paths.chatDb, `
      SELECT kind, assistant_prose, payload_json FROM journal_items
       WHERE session_id = ? AND hidden = 0
         AND ((root = 1 AND assistant_prose = 1) OR kind IN ('tool-call', 'diff'))
         AND (${needles.map(() => 'instr(payload_json, ?) > 0').join(' OR ')})`,
    [sessionId, ...needles.map((needle) => JSON.stringify(needle).slice(1, -1))]);
    return rows.some((row) => row.assistant_prose
      ? matches(extractAssistantText(row.payload_json))
      : isFileWrite(row) && matchesPayload(safeJsonParse(row.payload_json)));
  }

  async findSessionByAnyId(idOrNativeId) {
    const id = String(idOrNativeId || '').trim();
    if (!id) return null;
    try {
      const select = `
        SELECT r.session_id, r.adopted_native_id, r.record_json, s.workspace_id,
               EXISTS(SELECT 1 FROM agent_session_tabs t WHERE t.session_id = r.session_id) AS is_open
          FROM agent_session_records r LEFT JOIN journal_chat_state s ON s.session_id = r.session_id`;
      const direct = await this.driver.all(this.paths.chatDb, select + `
         WHERE r.session_id = ? COLLATE NOCASE OR r.adopted_native_id = ? COLLATE NOCASE
         ORDER BY (r.session_id = ? COLLATE NOCASE) DESC, is_open DESC, r.session_id LIMIT 1`, [id, id, id]);
      if (direct.length) return sessionLookupResult(direct[0]);
      const chain = await this.driver.all(this.paths.chatDb, select + `
         WHERE EXISTS(SELECT 1 FROM json_each(
           CASE WHEN json_valid(r.record_json) THEN r.record_json ELSE '{}' END, '$.providerHandleChain'
         ) h WHERE json_extract(h.value, '$.handle.nativeId') = ? COLLATE NOCASE)
         ORDER BY is_open DESC, r.session_id LIMIT 2`, [id]);
      return chain.length === 1 ? sessionLookupResult(chain[0]) : null;
    } catch {
      return null;
    }
  }

  async findOpenSessionReferencingHtmlPath(filePath, rawUrl, {
    activeWorktreeId = '', recentTabIds = [], openSessions = [],
  } = {}) {
    if (!filePath) return null;
    const { url, needles, matches } = htmlPathMatcher(filePath, rawUrl);
    const recency = (session) => Math.max(
      recentTabIds.lastIndexOf(session.tabId),
      recentTabIds.lastIndexOf(session.sessionId),
      recentTabIds.lastIndexOf('structured-agent-session-' + session.sessionId),
      recentTabIds.lastIndexOf('agent-session:' + session.sessionId),
    );
    const best = (sessions) => sessions.sort((a, b) =>
      Number(sameWorkspace(b.workspaceId, activeWorktreeId)) - Number(sameWorkspace(a.workspaceId, activeWorktreeId))
      || recency(b) - recency(a) || b.lastSequence - a.lastSequence)[0] || null;
    const memory = openSessions.filter((s) => s && s.kind !== 'terminal' && !s.tabClosed)
      .map((s) => ({ ...s, sessionId: s.orcaSessionId || s.sessionId, workspaceId: s.workspaceId || s.worktreeId || '',
        lastSequence: Number(s.lastSequence) || 0, isOpen: true }))
      .filter((s) => s.sessionId && matches(s.lastAssistantMessage));
    if (memory.length) return { ...best(memory), matchKind: 'assistant_prose' };

    try {
      const rows = await this.driver.all(this.paths.chatDb, `
        SELECT r.session_id, r.adopted_native_id, r.record_json, t.tab_id, 1 AS is_open,
               s.workspace_id, s.epoch, s.last_sequence
          FROM agent_session_tabs t
          JOIN journal_chat_state s ON s.session_id = t.session_id
          JOIN agent_session_records r ON r.session_id = t.session_id
         ORDER BY r.session_id, t.tab_id`);
      const key = JSON.stringify([filePath, url, activeWorktreeId, recentTabIds,
        rows.map((row) => [row.session_id, row.tab_id, row.workspace_id, row.epoch, row.last_sequence])]);
      const cached = this.htmlPathCache.get(key);
      if (cached && Date.now() < cached.expiresAt) return cached.value;
      const findRows = (predicate, needlesToFind, params = []) => this.driver.all(this.paths.chatDb, `
        SELECT j.session_id, j.kind, j.payload_json
          FROM agent_session_tabs t
          JOIN journal_chat_state s ON s.session_id = t.session_id
          JOIN journal_items j ON j.session_id = t.session_id AND j.epoch = s.epoch
         WHERE j.hidden = 0 AND ` + predicate + `
           AND (` + needlesToFind.map(() => 'instr(j.payload_json, ?) > 0').join(' OR ') + ')',
        [...params, ...needlesToFind.map((needle) => JSON.stringify(needle).slice(1, -1))]);
      const prose = await findRows("j.root = 1 AND j.message_role = 'assistant' AND j.command_entry = 0 AND j.assistant_prose = 1", needles);
      const proseIds = new Set(prose.filter((row) => matches(extractAssistantText(row.payload_json))).map((row) => row.session_id));
      const candidates = rows.map((row) => ({
        ...sessionLookupResult(row), tabId: row.tab_id, lastSequence: Number(row.last_sequence) || 0,
      }));
      let value = best(candidates.filter((session) => proseIds.has(session.sessionId)));
      if (value) {
        value = { ...value, matchKind: 'assistant_prose' };
      } else if (activeWorktreeId) {
        const workspaceSessions = candidates.filter((session) => sameWorkspace(session.workspaceId, activeWorktreeId));
        const workspaceIds = [...new Set(workspaceSessions.map((session) => session.sessionId))];
        if (workspaceIds.length) {
          const tools = await findRows(
            "j.kind IN ('tool-call', 'diff') AND t.session_id IN (" + workspaceIds.map(() => '?').join(', ') + ')',
            [filePath], workspaceIds,
          );
          const writtenIds = new Set(tools.filter((row) =>
            matches(row.payload_json) && isFileWrite(row)).map((row) => row.session_id));
          value = writtenIds.size === 1
            ? { ...workspaceSessions.find((session) => writtenIds.has(session.sessionId)), matchKind: 'file_write' }
            : null;
        }
      }
      if (this.htmlPathCache.size >= 32) this.htmlPathCache.delete(this.htmlPathCache.keys().next().value);
      this.htmlPathCache.set(key, { expiresAt: Date.now() + 15000, value });
      return value;
    } catch {
      return null;
    }
  }

  /**
   * 读取已关闭的非后台会话。非正数窗口用于不限时间的历史浏览。
   */
  async readRecentClosedChats(archiveWindowSec = 7 * 86400, limit = 40, offset = 0, beforeMs = Infinity) {
    const schema = await this.ensureChatSchema();
    if (!schema.ok) return { ok: false, sessions: [] };
    try {
      const cutoffMs = archiveWindowSec > 0 ? Date.now() - archiveWindowSec * 1000 : 0;
      const rows = await this.driver.all(
        this.paths.chatDb,
        `SELECT
           r.session_id,
           r.record_json,
           r.adopted_native_id,
           ${submissionColumn(schema, 'r.session_id', true)}
         FROM agent_session_records r
         LEFT JOIN journal_chat_state s ON s.session_id = r.session_id
         LEFT JOIN agent_session_tabs t ON t.session_id = r.session_id
         LEFT JOIN agent_session_background b ON b.session_id = r.session_id
         WHERE t.session_id IS NULL AND b.session_id IS NULL
         ORDER BY MAX(
           COALESCE(json_extract(r.record_json, '$.updatedAt'), 0),
           COALESCE(json_extract(r.record_json, '$.lastTurn.at'), 0)
         ) DESC, r.session_id ASC
         ${cutoffMs ? 'LIMIT ?' : ''}`,
        cutoffMs ? [Math.max((limit + offset) * 2, 60)] : [],
      );
      const out = [];
      let skipped = 0;
      for (const row of rows) {
        const record = searchSessionRecord(row);
        if (!record.sessionId || !record.title || !record.updatedAt || record.updatedAt < cutoffMs
          || record.updatedAt >= beforeMs) continue;
        if (skipped < offset) { skipped++; continue; }
        out.push(record);
        if (out.length >= limit) break;
      }
      return { ok: true, sessions: out };
    } catch {
      return { ok: false, sessions: [] };
    }
  }

  async searchAllChats({ query = '', tokens = tokenizeQuery(query), limit = 60, agentDisplayNames } = {}) {
    const schema = await this.ensureChatSchema();
    const allRenamedById = new Map();
    if (!schema.ok) return { ok: false, sessions: [], allRenamedById };
    try {
      const rows = await this.driver.all(this.paths.chatDb, `
        SELECT r.session_id, r.record_json, r.adopted_native_id,
          b.session_id IS NOT NULL AS background,
          ${submissionColumn(schema, 'r.session_id', true)}
        FROM agent_session_records r
        LEFT JOIN journal_chat_state s ON s.session_id = r.session_id
        LEFT JOIN agent_session_background b ON b.session_id = r.session_id`, []);
      const matches = [];
      for (const row of rows) {
        const session = searchSessionRecord(row);
        session.background = Boolean(row.background);
        for (const id of [session.sessionId, ...session.nativeIds]) {
          if (id) allRenamedById.set(id.toLowerCase(), session);
        }
        if (session.background || !session.title) continue;
        const score = scoreTextMatch({
          ...session, summary: session.lastAssistantMessage,
          engine: engineLabels(session.agent, agentDisplayNames)[0],
          selectedEngine: engineLabels(session.selectedAgent, agentDisplayNames)[0],
        }, tokens, query);
        if (score) matches.push({ session, score });
      }
      matches.sort((a, b) => b.score - a.score || b.session.updatedAt - a.session.updatedAt);
      const sessions = matches.slice(0, limit).map(({ session }) => ({
        ...session, snippet: extractSearchSnippet(session.lastAssistantMessage, tokens),
      }));
      return { ok: true, sessions, allRenamedById };
    } catch {
      return { ok: false, sessions: [], allRenamedById };
    }
  }

  async searchVaultIndex({ tokens = [], limit = 60, bodyFallback = false, recentBodySessions = 2000 } = {}) {
    if (!tokens.length) return { ok: true, hits: [] };
    if (!(await this.ensureVaultSearchSchema()).ok) return { ok: false, hits: [] };
    const phraseTokens = [...tokens].sort((a, b) => b.length - a.length);
    const patterns = phraseTokens.map(token => '%' + token.replace(/[\\%_]/g, '\\$&') + '%');
    const maxHits = Math.min(60, Math.max(1, Math.trunc(Number(limit) || 60)));
    const recentLimit = Math.max(1, Math.trunc(Number(recentBodySessions) || 2000));
    // The first phase has no date cutoff. The body-only pass bounds the number of transcripts it scans.
    const sources = bodyFallback ? `
      recent AS MATERIALIZED (
        SELECT s.* FROM sessions s WHERE ${vaultVisibleSession}
        ORDER BY s.updated_at DESC, s.id DESC LIMIT ?
      ),
      candidates AS MATERIALIZED (
        SELECT s.*, 0 AS title_match FROM recent s
        WHERE EXISTS (SELECT 1 FROM ${vaultMessages}
          WHERE m.session_row_id = s.id AND m.role IN ('user','assistant') AND ${vaultMessageMatch('(SELECT pattern FROM terms LIMIT 1)')})
      )` : `
      title_hits AS MATERIALIZED (
        SELECT s.*, 1 AS title_match FROM sessions s
        WHERE ${vaultVisibleSession}
          AND NOT EXISTS (SELECT 1 FROM terms t WHERE NOT ${vaultLike('s.title', 't.pattern')})
        ORDER BY s.updated_at DESC, s.id DESC LIMIT 60
      ),
      metadata_hits AS MATERIALIZED (
        SELECT s.*, 0 AS title_match FROM sessions s
        WHERE ${vaultVisibleSession}
          AND s.id NOT IN (SELECT id FROM title_hits)
          AND EXISTS (SELECT 1 FROM terms t WHERE ${vaultMetadataMatch('t.pattern')})
        ORDER BY s.updated_at DESC, s.id DESC LIMIT 80
      ),
      candidates AS (SELECT * FROM title_hits UNION ALL SELECT * FROM metadata_hits)`;
    try {
      const rows = await this.driver.all(this.paths.vaultSearchDb, `
        WITH terms(pattern) AS (VALUES ${patterns.map(() => '(?)').join(', ')}),
        ${sources},
        matches AS MATERIALIZED (
          SELECT s.* FROM candidates s
          WHERE s.title_match = 1 OR NOT EXISTS (
            SELECT 1 FROM terms t WHERE NOT ${vaultMetadataMatch('t.pattern')}
              AND NOT EXISTS (
                SELECT 1 FROM ${vaultMessages}
                WHERE m.session_row_id = s.id AND m.role IN ('user','assistant') AND ${vaultMessageMatch('t.pattern')}
              )
          )
          ORDER BY s.title_match DESC, s.updated_at DESC, s.id DESC LIMIT ?
        )
        SELECT s.session_id, s.agent, s.title, s.cwd, s.updated_at, s.resume_command, m.role, m.ts, f.c0, f.c1
        FROM matches s
        LEFT JOIN messages m ON m.id = (
          SELECT m.id FROM ${vaultMessages}
          WHERE m.session_row_id = s.id AND m.role IN ('user','assistant')
            AND EXISTS (SELECT 1 FROM terms t WHERE ${vaultMessageMatch('t.pattern')})
          ORDER BY m.id DESC LIMIT 1
        )
        LEFT JOIN messages_fts_content f ON f.id = m.id
        ORDER BY s.title_match DESC, s.updated_at DESC, s.id DESC`,
        bodyFallback ? [...patterns, recentLimit, maxHits] : [...patterns, maxHits]);
      const hits = rows.map(row => {
        const snippet = extractSearchSnippet(row.c0, tokens) || extractSearchSnippet(row.c1, tokens);
        return {
          sessionId: row.session_id, agent: row.agent, title: row.title, cwd: row.cwd || '',
          updatedAt: row.updated_at, resumeCommand: row.resume_command || '',
          ...(snippet ? { evidence: { snippet, role: row.role, timestamp: row.ts } } : {}),
        };
      });
      return { ok: true, hits };
    } catch {
      return { ok: false, hits: [] };
    }
  }

  /**
   * 按 sessionId 列表直查 agent_session_records + journal_chat_state（无 7 天 / 40 条历史窗口限制），
   * 用于给已关闭标签但仍在「放一放 / 稍后再说」里的 Orca 会话补齐标题、工作区、最后回复与因果水位。
   */
  async readSessionsByIds(sessionIds = []) {
    const ids = Array.from(new Set(
      (Array.isArray(sessionIds) ? sessionIds : [])
        .map((x) => String(x || '').trim())
        .filter((x) => x && !x.startsWith('term-')),
    ));
    if (!ids.length) return { ok: true, sessions: [] };
    const schema = await this.ensureChatSchema();
    if (!schema.ok) return { ok: false, sessions: [] };
    try {
      const placeholders = ids.map(() => '?').join(', ');
      const rows = await this.driver.all(
        this.paths.chatDb,
        `SELECT
           r.session_id,
           r.record_json,
           r.adopted_native_id,
           ${journalColumns(schema, 'r.session_id')}
         FROM agent_session_records r
         LEFT JOIN journal_chat_state s ON s.session_id = r.session_id
         WHERE r.session_id IN (${placeholders})`,
        ids,
      );
      const out = [];
      for (const row of rows) {
        const sid = String(row.session_id || '');
        if (!sid) continue;
        const rec = safeJsonParse(row.record_json, {}) || {};
        const { title, providerTitle } = sessionTitles(rec);
        const lastTurn = rec.lastTurn && typeof rec.lastTurn === 'object' ? rec.lastTurn : {};
        const lastTurnAtSec = normalizeSec(lastTurn.at);
        const lastSubmitAtSec = normalizeSec(row.last_submit_at);
        const lastActivityAtSec = normalizeSec(row.last_activity_at);
        const updatedMs = Math.max(Number(rec.updatedAt || 0) || 0, Number(lastTurn.at || 0) || 0, lastActivityAtSec * 1000);
        const wsId = String(rec.location?.workspaceId || row.workspace_id || '');
        const wsPath = sessionWsPath(wsId, rec);
        const chain = Array.isArray(rec.providerHandleChain) ? rec.providerHandleChain : [];
        const chainNativeId = chain.length ? String(chain[chain.length - 1]?.handle?.nativeId || '') : '';
        // 优先用 journal_items 里的完整正文，避免 lastTurn.reply 200 字截断丢失末行「下一步：无」或「截止」
        const detail = await this._readSessionJournalDetail(sid, row.epoch, schema);
        out.push({
          sessionId: sid,
          orcaSessionId: sid,
          nativeId: String(row.adopted_native_id || chainNativeId || ''),
          nativeIds: sessionNativeIds(row.adopted_native_id, rec),
          ...sessionAgents(rec),
          title,
          providerTitle,
          workspaceId: wsId,
          wsPath,
          isBot: isBotRecord(rec, wsPath),
          ...detail,
          lastAssistantMessage: detail.lastAssistantMessage || String(lastTurn.reply || ''),
          lastTurnAtSec,
          lastTurnSettledAtSec: lastTurn.state === 'settled' ? lastTurnAtSec : detail.lastCompletedTurnAtSec,
          lastSubmitAtSec,
          lastDirectUserSubmitAtSec: normalizeSec(row.last_direct_user_submit_at),
          lastActivityAtSec,
          lastSequence: Number(row.last_sequence) || 0,
          effectiveSequence: Number(row.effective_sequence) || 0,
          pendingCardCount: Number(row.pending_card_cnt) || 0,
          updatedAt: updatedMs,
        });
      }
      return { ok: true, sessions: out };
    } catch {
      return { ok: false, sessions: [] };
    }
  }

  /**
   * 直接从 agent_session_background 读取近期被后台拉起（如同事回信唤醒）但未挂载为打开标签页的原生聊天会话。
   * 用于彻底消除「等别人回关标签后，回信唤醒落入后台表导致侧边栏漏显」的盲区。
   */
  async readBackgroundChats(windowSec = 7 * 86400, limit = 30) {
    const schema = await this.ensureChatSchema();
    if (!schema.ok) return { ok: false, sessions: [] };
    try {
      const cutoffMs = Date.now() - windowSec * 1000;
      const rows = await this.driver.all(
        this.paths.chatDb,
        `SELECT
           b.session_id,
           r.record_json,
           r.adopted_native_id,
           ${journalColumns(schema, 'b.session_id')}
         FROM agent_session_background b
         LEFT JOIN agent_session_tabs t ON t.session_id = b.session_id
         LEFT JOIN agent_session_records r ON r.session_id = b.session_id
         LEFT JOIN journal_chat_state s ON s.session_id = b.session_id
         WHERE t.session_id IS NULL
         ORDER BY MAX(
           COALESCE(s.last_activity_at, 0),
           COALESCE(json_extract(r.record_json, '$.lastTurn.at'), 0),
           COALESCE(json_extract(r.record_json, '$.updatedAt'), 0)
         ) DESC
         LIMIT ?`,
        [limit],
      );
      const out = [];
      for (const row of rows) {
        const sid = String(row.session_id || '');
        if (!sid) continue;
        const rec = safeJsonParse(row.record_json, {}) || {};
        const { title, providerTitle } = sessionTitles(rec);
        if (!title) continue;
        const lastTurn = rec.lastTurn && typeof rec.lastTurn === 'object' ? rec.lastTurn : {};
        const lastTurnAtSec = normalizeSec(lastTurn.at);
        const lastSubmitAtSec = normalizeSec(row.last_submit_at);
        const lastActivityAtSec = normalizeSec(row.last_activity_at);
        const updatedMs = Math.max(Number(rec.updatedAt || 0) || 0, Number(lastTurn.at || 0) || 0, lastActivityAtSec * 1000, lastSubmitAtSec * 1000);
        const pendingCardCnt = Number(row.pending_card_cnt) || 0;
        if (pendingCardCnt === 0 && updatedMs < cutoffMs) continue;
        const wsId = String(rec.location?.workspaceId || row.workspace_id || '');
        const wsPath = sessionWsPath(wsId, rec);
        const chain = Array.isArray(rec.providerHandleChain) ? rec.providerHandleChain : [];
        const chainNativeId = chain.length ? String(chain[chain.length - 1]?.handle?.nativeId || '') : '';
        const detail = await this._readSessionJournalDetail(sid, row.epoch, schema);
        out.push({
          sessionId: sid,
          orcaSessionId: sid,
          nativeId: String(row.adopted_native_id || chainNativeId || ''),
          nativeIds: sessionNativeIds(row.adopted_native_id, rec),
          ...sessionAgents(rec),
          title,
          providerTitle,
          workspaceId: wsId,
          wsPath,
          isBot: isBotRecord(rec, wsPath),
          ...detail,
          lastAssistantMessage: detail.lastAssistantMessage || String(lastTurn.reply || ''),
          lastTurnAtSec,
          lastTurnSettledAtSec: lastTurn.state === 'settled' ? lastTurnAtSec : detail.lastCompletedTurnAtSec,
          lastSubmitAtSec,
          lastDirectUserSubmitAtSec: normalizeSec(row.last_direct_user_submit_at),
          lastActivityAtSec,
          lastSequence: Number(row.last_sequence) || 0,
          effectiveSequence: Number(row.effective_sequence) || 0,
          pendingCardCount: pendingCardCnt,
          updatedAt: updatedMs,
        });
      }
      return { ok: true, sessions: out };
    } catch {
      return { ok: false, sessions: [] };
    }
  }

  /**
   * 1ms 级只读核实某个 structuredSessionId 当前是否已在 Orca 中挂载为打开标签页。
   */
  async isSessionTabOpenState(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return 'closed';
    try {
      const schema = await this.ensureChatSchema();
      if (!schema.ok) return 'unknown';
      const rows = await this.driver.all(
        this.paths.chatDb,
        'SELECT 1 AS open FROM agent_session_tabs WHERE session_id = ? LIMIT 1',
        [sid],
      );
      if (!Array.isArray(rows)) return 'unknown';
      return rows.length > 0 ? 'open' : 'closed';
    } catch {
      return 'unknown';
    }
  }

  async isSessionTabOpen(sessionId) {
    return (await this.isSessionTabOpenState(sessionId)) === 'open';
  }

  /**
   * 可选读取终端钩子落库表（agent-hooks/last-status.db），失败静默返回空数组。
   */
  async readTerminalHookStatuses() {
    if (!fs.existsSync(this.paths.hooksDb)) return [];
    try {
      const rows = await this.driver.all(this.paths.hooksDb, 'SELECT * FROM rows LIMIT 100');
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  }

  close() {
    this.driver.close();
  }
}

/**
 * 用 Orca 界面真实标签栏（profile-state.db 的 tabGroups）过滤 agent_session_tabs 里的幽灵残留行：
 * - 当某工作区被重建或旧标签已关但 agent_session_tabs 未清理时，将其从活跃列表剥离并归入已关闭历史，
 *   防止已关标签页在知序侧栏里反复冒出或被误判为「标签仍在 / 可捞回」。
 * - 仅对上一帧未挂载的新标签保留 3 秒缓冲。
 */
export function partitionStructuredChatsByOpenTabs(chatSessions, profileFocus, nowSec = Date.now() / 1000, prevProfileOpenIds = null) {
  const list = Array.isArray(chatSessions) ? chatSessions : [];
  if (!profileFocus?.ok || !profileFocus?.hasTabGroupsData) {
    return { openSessions: list, orphanedClosed: [] };
  }
  const openSet = new Set(Array.isArray(profileFocus.openTabSessionIds) ? profileFocus.openTabSessionIds : []);
  const openTabIdSet = new Set(Array.isArray(profileFocus.openTabIds) ? profileFocus.openTabIds : []);
  const wsBySid = profileFocus.openTabWorktreeBySessionId || {};
  const wsByTabId = profileFocus.openTabWorktreeByTabId || {};
  const openSessions = [];
  const orphanedClosed = [];

  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const sid = String(s.orcaSessionId || '');
    if (!sid) continue;
    const tabId = String(s.tabId || '').trim();
    const createdAtSec = Number(s.createdAtSec) || 0;
    const wasOpenInPrevUi = Boolean(
      prevProfileOpenIds && (
        prevProfileOpenIds.has(sid) || (Boolean(tabId) && prevProfileOpenIds.has(tabId))
      ),
    );
    const isFreshRace = !wasOpenInPrevUi && createdAtSec > 0 && (nowSec - createdAtSec) < 3;
    const isOpenInUi = openSet.has(sid) || (Boolean(tabId) && openTabIdSet.has(tabId));
    if (isOpenInUi || isFreshRace) {
      const uiWsId = wsBySid[sid] || (tabId ? wsByTabId[tabId] : '');
      openSessions.push(uiWsId && uiWsId !== s.worktreeId ? { ...s, worktreeId: uiWsId, workspaceId: uiWsId } : s);
    } else {
      orphanedClosed.push({
        sessionId: sid,
        nativeId: String(s.nativeId || ''),
        nativeIds: s.nativeIds || [],
        agent: normalizeAgentId(s.agent),
        selectedAgent: normalizeAgentId(s.selectedAgent) || normalizeAgentId(s.agent),
        title: String(s.title || ''),
        workspaceId: String(s.workspaceId || s.worktreeId || ''),
        isBot: Boolean(s.isBot),
        updatedAt: Number(s.updatedAt) || 0,
        paneKey: s.paneKey,
        tabId: s.tabId,
        lastDirectUserSubmitAtSec: s.lastDirectUserSubmitAtSec,
        lastSubmitAtSec: s.lastSubmitAtSec,
        lastTurnAtSec: s.lastTurnAtSec,
        lastAssistantMessage: s.lastAssistantMessage,
        totalTokens: s.totalTokens,
        windowTokens: s.windowTokens,
        lastSequence: s.lastSequence,
        effectiveSequence: s.effectiveSequence,
        pendingCards: s.pendingCards,
        pendingCardCount: s.pendingCards?.length || 0,
      });
    }
  }
  return { openSessions, orphanedClosed };
}
