import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { compareSemver, resolveUpdateNotice } from '../src/update_notice.mjs';
import { createUpdateNoticeState, resolveOwnPluginKey } from '../src/worker.mjs';

const currentVersion = '1.4.19';
const changelog = { releases: [
  { version: '1.4.5', headline: '旧版功能', highlights: ['排序', '筛选', '第四条', '第五条'] },
  { version: '1.4.19', date: '2026-12-25', headline: '工作区排序', highlights: ['排序', '设置'] },
  { version: '1.4.20', headline: '后续版本', highlights: ['稍后发布'] },
  { version: '1.4.2', headline: '已经看过', highlights: ['旧内容'] },
] };

test('首次安装静默登记，重复启动和降级时不提醒', () => {
  for (const [lastSeenVersion, shouldPersistSeen] of [['', currentVersion], [currentVersion, null], ['1.5.0', null]]) {
    assert.deepEqual(resolveUpdateNotice({ currentVersion, lastSeenVersion, changelog }),
      { notice: null, shouldPersistSeen });
  }
});

test('跨版本按数值排序，只合并未读更新且最多四条', () => {
  assert.equal(compareSemver('v1.4.19', '1.4.2'), 1);
  assert.equal(compareSemver('v1.4.19', '1.4.19'), 0);
  assert.equal(compareSemver('1.4.19-rc.2', '1.4.19-rc.11'), -1);
  assert.deepEqual(resolveUpdateNotice({ currentVersion, lastSeenVersion: '1.4.2', changelog }), {
    shouldPersistSeen: null,
    notice: {
      fromVersion: '1.4.2', version: currentVersion, date: '2026-12-25',
      headline: '工作区排序', highlights: ['排序', '设置', '筛选', '第四条'],
    },
  });
});

test('关闭写入 Orca 与本地文件，重启后不再出现', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhixu-notice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seenFile = path.join(dir, 'seen.json');
  const storageKey = 'zhixu.lastSeenVersion';
  const values = new Map([[storageKey, '1.4.2']]);
  const storage = {
    get: async key => values.get(key),
    set: async (key, value) => { values.set(key, value); },
  };
  const options = { storage, seenFile, currentVersion, changelog };
  const state = createUpdateNoticeState(options);
  await state.ready;
  assert.equal(state.notice.version, currentVersion);
  assert.equal(await state.dismiss('1.4.2'), false);
  assert.equal(await state.dismiss(currentVersion), true);
  assert.equal(state.notice, null);
  assert.equal(values.get(storageKey), currentVersion);
  assert.equal(JSON.parse(fs.readFileSync(seenFile, 'utf8')).version, currentVersion);

  const restarted = createUpdateNoticeState({ ...options, storage: { get() { throw new Error('离线'); } } });
  await restarted.ready;
  assert.equal(restarted.notice, null);
});

test('首次安装在没有 Orca 存储时写入本地', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhixu-first-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seenFile = path.join(dir, 'seen.json');
  const state = createUpdateNoticeState({ seenFile, currentVersion, changelog });
  await state.ready;
  assert.equal(state.notice, null);
  assert.equal(JSON.parse(fs.readFileSync(seenFile, 'utf8')).version, currentVersion);
});

test('插件标识依次取宿主、安装目录、命令缓存及本地兜底', async () => {
  let calls = 0;
  const execFileAsync = async (_cmd, args) => {
    calls++;
    assert.deepEqual(args, ['plugin', 'list', '--json']);
    return { stdout: JSON.stringify({ result: { plugins: [
      { pluginKey: 'local.zhixu-order', status: 'idle' },
      { pluginKey: 'publisher.zhixu-order', status: 'running' },
    ] } }) };
  };
  const dir = path.join(os.tmpdir(), 'lookup-fixture');
  const options = { pluginDir: path.join(dir, 'plugins', 'other-owner.zhixu-order'), execFileAsync };
  assert.equal(await resolveOwnPluginKey({ pluginKey: 'native.zhixu-order' }, options), 'native.zhixu-order');
  assert.equal(await resolveOwnPluginKey({}, options), 'other-owner.zhixu-order');
  assert.equal(calls, 0);
  const development = { ...options, pluginDir: path.join(dir, 'development') };
  assert.equal(await resolveOwnPluginKey({}, development), 'publisher.zhixu-order');
  assert.equal(await resolveOwnPluginKey({}, development), 'publisher.zhixu-order');
  assert.equal(calls, 1);
  assert.equal(await resolveOwnPluginKey({}, {
    pluginDir: path.join(dir, 'missing'), execFileAsync: async () => { throw new Error('离线'); },
  }), 'local.zhixu-order');
});

test('侧栏转义更新文案，点击后立即隐藏且调用持久化入口', async () => {
  const panel = fs.readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');
  const take = (start, end) => panel.slice(panel.indexOf(start), panel.indexOf(end));
  const board = { updateNotice: {
    version: currentVersion, headline: '<img src=x onerror=alert(1)>', highlights: ['<script>示例</script>'],
  } };
  const calls = [];
  let renders = 0;
  const { renderUpdateNotice, toggleUpdateNotice, dismissUpdateNotice } = runInNewContext(
    take('function esc(', 'function flashMoved(') + take('let expandedUpdateVersion', 'function renderNowSections(')
      + '\n({ renderUpdateNotice, toggleUpdateNotice, dismissUpdateNotice })',
    {
      board,
      render: () => { renders++; },
      req: async (name, input) => { calls.push([name, input.version]); return { ok: true }; },
    },
  );
  assert.match(renderUpdateNotice(board.updateNotice), /&lt;img/);
  assert.doesNotMatch(renderUpdateNotice(board.updateNotice), /<img|<li>/);
  toggleUpdateNotice({ target: { closest: () => null } });
  assert.match(renderUpdateNotice(board.updateNotice), /<li>&lt;script&gt;示例&lt;\/script&gt;<\/li>/);
  await dismissUpdateNotice({ stopPropagation() {} });
  assert.equal(renderUpdateNotice(board.updateNotice), '');
  assert.equal(renders, 2);
  assert.deepEqual(calls, [['zhixu.dismiss_update_notice', currentVersion]]);
});

test('更新卡仅头部切换详情，箭头随展开状态更新并恢复焦点，无明细时只保留确认', () => {
  const panel = fs.readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');
  const take = (start, end) => panel.slice(panel.indexOf(start), panel.indexOf(end));
  const notice = { version: 'v1.4.34', headline: '新功能', highlights: ['说明'] };
  const focused = [];
  const { renderUpdateNotice, toggleUpdateNotice } = runInNewContext(
    take('function esc(', 'function flashMoved(') + take('let expandedUpdateVersion', 'function renderNowSections(')
      + '\n({ renderUpdateNotice, toggleUpdateNotice })',
    {
      board: { updateNotice: notice }, render() {},
      document: { getElementById: id => ({ focus: opts => focused.push([id, opts.preventScroll]) }) },
    },
  );
  const collapsed = renderUpdateNotice(notice);
  assert.match(collapsed, /class="update-main" onclick="toggleUpdateNotice\(event\)"/);
  assert.match(collapsed, /class="update-version">v1\.4\.34</);
  assert.match(collapsed, /class="task-exp-btn" aria-expanded="false" aria-label="展开更新详情" title="展开更新详情"/);
  assert.doesNotMatch(collapsed, /update-details|>展开<|>收起</);
  toggleUpdateNotice({ target: { closest: selector => selector === '#update-toggle' } });
  const expanded = renderUpdateNotice(notice);
  assert.match(expanded, /class="task-exp-btn open" aria-expanded="true" aria-label="收起更新详情" title="收起更新详情"/);
  assert.match(expanded, /class="update-headline"[^>]*>新功能<\/div>\s*<\/div>\s*<div class="update-details">/);
  assert.doesNotMatch(expanded, /class="update-banner[^"]*" onclick/);
  toggleUpdateNotice({ target: { closest: () => null } });
  assert.equal(renderUpdateNotice(notice), collapsed);
  assert.deepEqual(focused, [['update-toggle', true]]);

  notice.highlights = [];
  const plain = renderUpdateNotice(notice);
  assert.doesNotMatch(plain, /toggleUpdateNotice|update-toggle|update-details/);
  assert.match(plain, /onclick="dismissUpdateNotice\(event\)">知道了</);
});

test('识别安装内容目录，CLI 失败后可恢复并按内容标识查找', async () => {
  const dir = path.join(os.tmpdir(), 'lookup-content-fixture');
  const hash = 'a'.repeat(64);
  assert.equal(await resolveOwnPluginKey({}, {
    pluginDir: path.join(dir, 'plugins', 'publisher.zhixu-order', hash),
    execFileAsync: async () => { assert.fail('安装目录可直接解析'); },
  }), 'publisher.zhixu-order');
  let calls = 0;
  const options = {
    pluginDir: path.join(dir, 'unpacked', hash),
    execFileAsync: async () => {
      if (++calls === 1) throw new Error('暂时离线');
      return { stdout: JSON.stringify({ result: { plugins: [
        { pluginKey: 'local.zhixu-order', status: 'running' },
        { pluginKey: 'publisher.zhixu-order', source: { contentHash: hash } },
      ] } }) };
    },
  };
  assert.equal(await resolveOwnPluginKey({}, options), 'local.zhixu-order');
  assert.equal(await resolveOwnPluginKey({}, options), 'publisher.zhixu-order');
  assert.equal(await resolveOwnPluginKey({}, options), 'publisher.zhixu-order');
  assert.equal(calls, 2);
});

test('并发确认复用落盘，其他实例收到存储通知后同步收起', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhixu-notice-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let seen = '1.4.2';
  let writes = 0;
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const storage = {
    get: async () => seen,
    set: async (_key, version) => {
      writes++;
      await gate;
      seen = version;
    },
  };
  const options = { storage, currentVersion, changelog };
  const first = createUpdateNoticeState({ ...options, seenFile: path.join(dir, 'first.json') });
  let refreshed = 0;
  const second = createUpdateNoticeState({ ...options, seenFile: path.join(dir, 'second.json'),
    onCleared: () => { refreshed++; }, });
  await Promise.all([first.ready, second.ready]);
  const change = { key: 'zhixu.lastSeenVersion' };
  await second.syncSeen(change);
  assert.equal(second.notice.version, currentVersion);

  const pending = first.dismiss(currentVersion);
  assert.equal(first.dismiss(currentVersion), pending);
  unblock();
  assert.equal(await pending, true);
  seen = '1.4.20';
  await second.syncSeen({ key: 'other' });
  assert.equal(second.notice.version, currentVersion);
  await second.syncSeen(change);
  await second.syncSeen(change);
  assert.equal(second.notice, null);
  assert.equal(await second.dismiss(currentVersion), true);
  assert.equal(writes, 1);
  assert.equal(refreshed, 1);
});
