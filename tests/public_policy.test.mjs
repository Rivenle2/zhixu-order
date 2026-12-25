import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSnapshot, createPaths, inferIdeaFolder, loadWorkspaceProfile, normalizeWaitChannel, mutateUserAction } from '../src/board.mjs';
import { classifyWorkspace, parseWorkspaceRules, WS_CLIENT, WS_PERSONAL, WS_TOOL } from '../src/order_policy.mjs';
import { executePromoteIdea, readWorkspaceSettings } from '../src/worker.mjs';
import { assertCleanReleaseText } from '../src/release_scan.mjs';

test('公共默认规则只提供通用分类', () => {
  assert.deepEqual(parseWorkspaceRules(), {
    clientPrefixes: [], clientShorts: [], toolSubs: ['tools', 'scripts', 'docs'],
    lifeSubs: ['life', 'trips', 'people', 'gear', 'games'],
  });
  assert.equal(classifyWorkspace('/dev/personal/tools').tier, WS_TOOL);
  assert.equal(classifyWorkspace('/dev/personal/gear').tier, WS_PERSONAL);
  assert.equal(classifyWorkspace('/dev/client-a').tier, WS_TOOL);
  assert.equal(normalizeWaitChannel('lark'), '飞书');
  assert.equal(normalizeWaitChannel('custom'), 'custom');
});

test('设置接受逗号、中文逗号、换行或数组', () => {
  assert.deepEqual(parseWorkspaceRules('Client-A， client-b, client-a\nclient-c').clientPrefixes,
    ['client-a', 'client-b', 'client-c']);
  assert.deepEqual(parseWorkspaceRules({ toolWorkspaceNames: ['scripts', 'docs，tools'] }).toolSubs,
    ['scripts', 'docs', 'tools']);
});

test('Orca 设置覆盖本地排序维度，保留其他规则并应用到看板', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zhixu-profile-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const paths = createPaths(home, {});
  assert.deepEqual(loadWorkspaceProfile(paths), {});
  fs.mkdirSync(paths.attDir, { recursive: true });
  fs.writeFileSync(paths.workspaceProfileFile, JSON.stringify({
    clientPrefixes: ['client-a'],
    clientShorts: ['client-short'],
    toolSubs: ['custom-tools'],
    lifeSubs: ['custom-life'],
    ideaRules: [{ pattern: '[' }, { pattern: '周报', relPath: 'reports' }],
  }));
  const pluginSettings = { clientWorkspacePrefixes: 'client-b，client-c' };
  const profile = loadWorkspaceProfile(paths, pluginSettings);
  const rules = parseWorkspaceRules(profile);
  assert.equal(classifyWorkspace('/dev/client-a', '', '/dev', rules).tier, WS_TOOL);
  assert.equal(classifyWorkspace('/dev/client-b', '', '/dev', rules).tier, WS_CLIENT);
  assert.equal(classifyWorkspace('/dev/personal/custom-tools', '', '/dev', rules).tier, WS_TOOL);
  assert.equal(classifyWorkspace('/dev/custom-life', '', '/dev', rules).tier, WS_PERSONAL);
  assert.equal(inferIdeaFolder({ title: '写周报' }, paths, profile), path.join(paths.devDir, 'reports'));
  assert.equal(classifyWorkspace('/dev/client-short', '', '/dev', rules).tier, WS_CLIENT);
  assert.equal(classifyWorkspace('/dev/.worktrees/client-b/topic', '', '/dev', rules).tier, WS_CLIENT);
  assert.equal(classifyWorkspace('/dev/.worktrees/checkout/topic', '', '/dev', rules, { name: 'client-b' }).tier, WS_CLIENT);
  const cleared = parseWorkspaceRules(loadWorkspaceProfile(paths, { toolWorkspaceNames: '', clientWorkspacePrefixes: '' }));
  assert.deepEqual(cleared.toolSubs, []);
  assert.deepEqual(cleared.clientPrefixes, []);
  assert.deepEqual(cleared.clientShorts, ['client-short']);
  fs.mkdirSync(paths.devDir);
  const now = Date.parse('2026-12-25T10:00:00+08:00') / 1000;
  const workspace = path.join(paths.devDir, 'client-b');
  const snapshot = buildSnapshot(paths, {
    pluginSettings,
    workspaces: [{ id: 'w', name: 'client-b', path: workspace }],
    liveAgents: [{
      orcaSessionId: 'example', agent: 'codex', state: 'done',
      worktreeId: `w::${workspace}`, title: '准备资料', updatedAt: now * 1000,
      lastAssistantMessage: '待我决策｜资料已查齐\n下一步：选一张图',
    }],
  }, now);
  assert.equal(snapshot.tasks.find(task => task.id === 'orca_example').wsTier, WS_CLIENT);
  assert.deepEqual(snapshot.ideaWorkspaces, [
    { name: 'dev', path: paths.devDir },
    { name: 'client-b', path: workspace },
  ]);
});

test('扫描干净文本并以文件和行号拒绝敏感内容', async () => {
  const simulatedPrivate = /private-company|sample-secret/i;
  assert.doesNotThrow(() => assertCleanReleaseText('README.md', '知序使用本机数据', simulatedPrivate));
  assert.throws(() => assertCleanReleaseText('src/panel.html', '第一行\r\nPrivate-Company', simulatedPrivate),
    /^Error: 发行包检测到禁用内容：src\/panel\.html:2$/);
  for (const line of [String.raw`pr\u0069vate-company`, String.raw`pr\u{69}vate-company`,
    String.raw`pr\x69vate-company`, String.raw`pr\x5cu0069vate-company`]) {
    assert.throws(() => assertCleanReleaseText('src/panel.html', '第一行\n' + line, simulatedPrivate), /panel\.html:2$/);
  }
  // In the source repository, exercise the actual publisher's private rule list too.
  const publisher = new URL('../../scripts/publish_orca_plugin.mjs', import.meta.url);
  if (fs.existsSync(publisher)) {
    const { scanReleaseFile, selectRemoteVersion } = await import(publisher);
    const exampleKey = 'gh' + 'p_' + 'abcdefghijklmnopqrstuvwxyz';
    assert.throws(() => scanReleaseFile('README.md', '示例\n' + exampleKey), /README\.md:2$/);
    assert.doesNotThrow(() => scanReleaseFile('README.md', '知序使用本机数据'));
    assert.throws(() => selectRemoteVersion(['v1.4.2', 'v1.4.24', 'random'], '1.4.19'), /低于远端最高版本/);
    assert.deepEqual(selectRemoteVersion(['v1.4.24', '1.4.24', 'v1.4.9'], '1.4.24'), ['v1.4.24', '1.4.24']);
  }
});

test('新用户没有开发目录，使用当前工作区和默认已安装代理', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zhixu-open-box-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const paths = createPaths(home, {});
  assert.equal(paths.candidateFile, '');
  assert.deepEqual(buildSnapshot(paths).ideaWorkspaces, []);
  const active = path.join(home, 'work');
  fs.mkdirSync(active);
  fs.mkdirSync(paths.attDir, { recursive: true });
  const first = mutateUserAction(paths, 'add_idea', { title: '做一张图' });
  const saved = JSON.parse(fs.readFileSync(paths.userFile, 'utf8'));
  assert.equal(saved.念头[0].folder, undefined);
  const calls = [];
  const res = await executePromoteIdea({
    paths, input: { id: first.id }, currentWorkspace: active, currentAgent: 'missing-agent',
    execFileFn: async (_command, args) => {
      calls.push(args);
      if (args[1] === 'installed') return {
        ok: true, stdout: JSON.stringify({ result: { agents: [{ id: 'available', default: true }] } }),
      };
      return { ok: true, stdout: JSON.stringify({ result: { sessionId: 'new-session' } }) };
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(calls[0], ['agent', 'installed', '--json']);
  assert.ok(calls[1].includes('available'));
  assert.ok(calls[1].includes('path:' + active));
});

test('静态默认值沿用本地配置，显式保存空值可以覆盖', async () => {
  const manifest = { contributes: { settings: [
    { key: 'clientWorkspacePrefixes', default: '' },
    { key: 'toolWorkspaceNames', default: 'tools, scripts, docs' },
  ] } };
  const orca = {
    settings: { get: async () => ({ clientWorkspacePrefixes: '', toolWorkspaceNames: '' }) },
  };
  assert.deepEqual(await readWorkspaceSettings(orca, manifest), { toolWorkspaceNames: '' });
  assert.deepEqual(await readWorkspaceSettings(orca, manifest, new Set(['clientWorkspacePrefixes'])),
    { clientWorkspacePrefixes: '', toolWorkspaceNames: '' });
});

test('指定目录失效时保留灵感，禁止向当前项目启动', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zhixu-missing-target-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const paths = createPaths(home, {});
  fs.mkdirSync(paths.attDir, { recursive: true });
  const active = path.join(home, 'active');
  fs.mkdirSync(active);
  const missing = path.join(home, 'missing');
  const saved = JSON.stringify({ 念头: [
    { id: 'stored', title: '先确认内容', folder: missing },
    { id: 'override', title: '画一张图', folder: active },
  ] });
  fs.writeFileSync(paths.userFile, saved);
  for (const input of [{ id: 'stored', folder: '  ' }, { id: 'override', folder: missing }]) {
    const result = await executePromoteIdea({ paths, input, currentWorkspace: active,
      execFileFn: async () => assert.fail('失效目录不能启动会话'), });
    assert.deepEqual(result, { ok: false, error: '目标目录不存在，请先重新选择目录后再开会话' });
  }
  assert.equal(fs.readFileSync(paths.userFile, 'utf8'), saved);
});
