export const AGENT_NAMES = Object.freeze({
  claude: 'Claude', 'claude-agent-teams': 'Claude Agent Teams', codex: 'Codex',
  antigravity: 'Antigravity', pi: 'Pi', grok: 'Grok', opencode: 'OpenCode',
  opencode2: 'OpenCode 2', copilot: 'GitHub Copilot', cursor: 'Cursor',
  gemini: 'Gemini', droid: 'Droid', aider: 'Aider', kilo: 'Kilo', omp: 'OMP',
  kimi: 'Kimi', 'qwen-code': 'Qwen', hermes: 'Hermes', openclaude: 'OpenClaude',
  dsh: 'DeepSeek', dsb: 'DeepSeek',
});

export function normalizeAgentId(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export function sessionAgents(record) {
  const agent = normalizeAgentId(record.provider);
  return { agent, selectedAgent: normalizeAgentId(record.stagedTargetSelection?.agent) || agent };
}

export function engineLabels(raw, displayNames = {}) {
  const agent = normalizeAgentId(raw);
  if (!agent) return ['', '', ''];
  const name = (Object.hasOwn(displayNames, agent) && displayNames[agent])
    || (Object.hasOwn(AGENT_NAMES, agent) && AGENT_NAMES[agent]) || agent;
  return [name, agent === 'antigravity' ? 'AGY' : name, agent];
}
