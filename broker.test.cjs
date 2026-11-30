'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { ClipboardBroker, BrokerError, PLACEHOLDER } = require('./broker.cjs');

let now = 0;
function makeBroker() {
  now = 0;
  return new ClipboardBroker({ clock: () => now });
}

// 与资料约定同形的合成资料（与 demo 的内容不同，测试自带数据）。
function loadRecords() {
  const read = (name) => JSON.parse(readFileSync(join(__dirname, 'records', name), 'utf8'));
  return { selections: read('selections.json'), destinations: read('destinations.json'), transfers: read('transfers.json') };
}

function registerScenario(broker) {
  const { selections, destinations } = loadRecords();
  const [source, revision, asset] = selections;
  broker.registerSource(source);
  broker.registerAsset(asset);
  for (const target of destinations) broker.registerTarget(target);
  return { source, revision, asset };
}

// 开启时全公开的双片段双附件源：用于先交付、后收紧的场景。
function registerPublicAssetSource(broker) {
  broker.registerSource({
    id: 'src-asset',
    revision: 1,
    parts: [
      { id: 'open', scope: 'public', plain: 'open text', asset: 'a-open' },
      { id: 'other', scope: 'public', plain: 'other text', asset: 'a-other' },
    ],
  });
  broker.registerAsset({ id: 'a-open', scope: 'public', media: 'text/plain', content: 'open file' });
  broker.registerAsset({ id: 'a-other', scope: 'public', media: 'text/plain', content: 'other file' });
  broker.registerTarget({ id: 'asset-board', scopes: ['public'], formats: ['plain', 'asset'], allowsPlaceholder: true });
}

test('源编辑器登记选择区间、版次与各段保护范围（不回正文）', () => {
  const broker = makeBroker();
  const { source } = registerScenario(broker);
  const view = broker.describeSource('source-1');
  assert.equal(view.revision, source.revision);
  assert.deepEqual(view.parts.map((part) => part.range), [[0, 1], [1, 2], [2, 3]]);
  assert.deepEqual(view.parts.map((part) => part.scope), ['public', 'staff', 'public']);
  assert.deepEqual(view.parts.find((part) => part.id === 'diagram').representations, ['plain', 'asset']);
  assert.ok(!JSON.stringify(view).includes('synthetic contact'));
});

test('目标未发起正式粘贴前，任何正文都拿不到；发起时必须说明用途、对象和类型', () => {
  const broker = makeBroker();
  registerScenario(broker);
  const { copyId } = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 20 });
  assert.throws(
    () => broker.openPaste({ targetId: 'bulletin', copyId, purpose: '', object: '公告板', formats: ['plain'], idempotencyKey: 'k1' }),
    /用途/,
  );
  assert.throws(
    () => broker.openPaste({ targetId: 'bulletin', copyId, purpose: '公告', object: '', formats: ['plain'], idempotencyKey: 'k2' }),
    /对象/,
  );
  assert.throws(
    () => broker.openPaste({ targetId: 'bulletin', copyId, purpose: '公告', object: '公告板', formats: [], idempotencyKey: 'k3' }),
    /类型/,
  );
  assert.throws(
    () => broker.openPaste({ targetId: 'bulletin', copyId, purpose: '公告', object: '公告板', formats: ['plain'] }),
    /幂等键/,
  );
});

test('公开目标取 plain 与 rich 时，内部段在两种表示中一致遮蔽，附件引用不泄漏', () => {
  const broker = makeBroker();
  registerScenario(broker);
  const { copyId } = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 20 });
  const opened = broker.openPaste({
    targetId: 'bulletin',
    copyId,
    purpose: '课程公告',
    object: '公告板',
    formats: ['plain', 'rich'],
    idempotencyKey: 'b1',
  });
  assert.deepEqual(opened.plan.map((entry) => entry.disposition), ['mask', 'mask']);
  assert.deepEqual(opened.plan[0].maskedPartIds, ['phone']);

  const plain = broker.read(opened.sessionId, 'plain', { targetId: 'bulletin' });
  const rich = broker.read(opened.sessionId, 'rich', { targetId: 'bulletin' });
  assert.deepEqual(plain.parts.map((part) => part.value), ['North gate walk', PLACEHOLDER, 'Gate map']);
  // rich 只含有该表示的片段；内部段同样落到中性占位
  assert.deepEqual(rich.parts.map((part) => part.value), ['<b>North gate walk</b>', PLACEHOLDER]);
  // 同一次经准许内容：版次与来源一致，遮蔽段落一致
  for (const payload of [plain, rich]) {
    assert.equal(payload.revision, 1);
    assert.equal(payload.sourceId, 'source-1');
    assert.ok(!JSON.stringify(payload).includes('synthetic contact 0100'));
    assert.ok(!JSON.stringify(payload).includes('map-card')); // 未申请 asset，绝不附带文件引用
  }
});

test('不支持占位的公开目标遇到受保护段位时为可见的不兼容，且不泄漏原件', () => {
  const broker = makeBroker();
  registerScenario(broker);
  const { copyId } = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 20 });
  const opened = broker.openPaste({
    targetId: 'ticker',
    copyId,
    purpose: '滚动条',
    object: '大厅屏',
    formats: ['plain'],
    idempotencyKey: 't1',
  });
  assert.equal(opened.plan[0].disposition, 'incompatible');
  assert.throws(() => broker.read(opened.sessionId, 'plain', { targetId: 'ticker' }), (error) => {
    assert.ok(error instanceof BrokerError);
    assert.equal(error.code, 'incompatible-representation');
    return true;
  });
  assert.ok(!JSON.stringify(broker.review()).includes('synthetic contact 0100'));
});

test('asset 表示无法逐段遮蔽：混含受限片段时直接不兼容，不在暗处附带原件', () => {
  const broker = makeBroker();
  broker.registerSource({
    id: 'src-mixed',
    revision: 1,
    parts: [
      { id: 'open', scope: 'public', plain: 'open text', asset: 'a-open' },
      { id: 'secret', scope: 'staff', plain: 'secret text', asset: 'a-secret' },
    ],
  });
  broker.registerAsset({ id: 'a-open', scope: 'public', media: 'text/plain', content: 'open file' });
  broker.registerAsset({ id: 'a-secret', scope: 'staff', media: 'text/plain', content: 'secret file' });
  broker.registerTarget({ id: 'asset-board', scopes: ['public'], formats: ['plain', 'asset'], allowsPlaceholder: true });
  const { copyId } = broker.createCopy({ sourceId: 'src-mixed', ttlMinutes: 20 });
  const opened = broker.openPaste({
    targetId: 'asset-board',
    copyId,
    purpose: '对外材料',
    object: '展示屏',
    formats: ['asset', 'plain'],
    idempotencyKey: 'a1',
  });
  assert.deepEqual(opened.plan.map((entry) => entry.disposition), ['incompatible', 'mask']);
  assert.equal(opened.plan[0].reason, 'asset-cannot-mask');
  assert.throws(() => broker.read(opened.sessionId, 'asset', { targetId: 'asset-board' }), /不可发/);
  // plain 走占位路径，内部附件内容绝不随任何已发表示出现
  const plain = broker.read(opened.sessionId, 'plain', { targetId: 'asset-board' });
  assert.ok(!JSON.stringify(plain).includes('secret file'));
  assert.ok(!JSON.stringify(plain).includes('a-secret'));
});

test('有资格的内部目标可经 asset 读取完整附件，且各表示同源', () => {
  const broker = makeBroker();
  registerScenario(broker);
  const { copyId } = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 20 });
  const opened = broker.openPaste({
    targetId: 'archive',
    copyId,
    purpose: '内部归档',
    object: '档案柜',
    formats: ['asset', 'rich', 'plain'],
    idempotencyKey: 'a2',
  });
  assert.ok(opened.plan.every((entry) => entry.disposition === 'deliver'));
  const assetPayload = broker.read(opened.sessionId, 'asset', { targetId: 'archive' });
  assert.deepEqual(assetPayload.parts, [{ id: 'diagram', value: { ref: 'map-card', media: 'text/plain', content: 'Gate sketch north' } }]);
  const richPayload = broker.read(opened.sessionId, 'rich', { targetId: 'archive' });
  assert.equal(richPayload.revision, assetPayload.revision);
});

test('版次更正后旧复制上的新粘贴被拒，已开会话钉在旧版次，新复制才是新版', () => {
  const broker = makeBroker();
  const { revision } = registerScenario(broker);
  const first = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 30 });
  const opened = broker.openPaste({
    targetId: 'bulletin',
    copyId: first.copyId,
    purpose: '公告',
    object: '公告板',
    formats: ['plain'],
    idempotencyKey: 'v1',
  });
  broker.publishRevision({ ...revision, id: 'revision-2', source: 'source-1' }); // route 改为 West gate walk，版次 2
  // 已建立的传递仍可读取，且内容仍是旧版
  const payload = broker.read(opened.sessionId, 'plain', { targetId: 'bulletin' });
  assert.equal(payload.parts[0].value, 'North gate walk');
  assert.equal(payload.revision, 1);
  // 旧复制上不得再开新粘贴
  assert.throws(
    () => broker.openPaste({ targetId: 'bulletin', copyId: first.copyId, purpose: '公告', object: '公告板', formats: ['plain'], idempotencyKey: 'v2' }),
    /更正/,
  );
  const second = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 30, at: 5 });
  const opened2 = broker.openPaste({ targetId: 'bulletin', copyId: second.copyId, purpose: '公告', object: '公告板', formats: ['plain'], idempotencyKey: 'v3', at: 5 });
  assert.equal(opened2.revision, 2);
  assert.equal(broker.read(opened2.sessionId, 'plain', { targetId: 'bulletin', at: 5 }).parts[0].value, 'West gate walk');
});

test('一种表示已取、另一种未取时权限收紧：未发部分收回，已发不扩大也不回退', () => {
  const broker = makeBroker();
  registerPublicAssetSource(broker);
  const { copyId } = broker.createCopy({ sourceId: 'src-asset', ttlMinutes: 30 });
  const opened = broker.openPaste({
    targetId: 'asset-board',
    copyId,
    purpose: '对外材料',
    object: '展示屏',
    formats: ['plain', 'asset'],
    idempotencyKey: 'r1',
  });
  // 开启时全部公开：两种表示都可发
  assert.deepEqual(opened.plan.map((entry) => entry.disposition), ['deliver', 'deliver']);
  broker.read(opened.sessionId, 'plain', { targetId: 'asset-board', at: 2 });
  broker.restrictAsset('a-open', 'staff', 3); // 尚未发送的 asset 被收紧
  // 已读 plain 保持原样可重复读取（同结果）
  const again = broker.read(opened.sessionId, 'plain', { targetId: 'asset-board', at: 4 });
  assert.equal(again.parts[0].value, 'open text');
  // 尚未发送的 asset 被收回
  assert.throws(() => broker.read(opened.sessionId, 'asset', { targetId: 'asset-board', at: 4 }), /收回/);
  const event = broker.review().find((entry) => entry.kind === 'representation-withdrawn');
  assert.equal(event.disposition, 'withdrawn');
  assert.deepEqual(event.formats, ['asset']);
});

test('片段级收紧同样只收回尚未发送的表示', () => {
  const broker = makeBroker();
  registerScenario(broker);
  const { copyId } = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 30 });
  const opened = broker.openPaste({
    targetId: 'bulletin',
    copyId,
    purpose: '公告',
    object: '公告板',
    formats: ['plain'],
    idempotencyKey: 'p1',
  });
  broker.restrictPart('source-1', 'route', 'staff', 2);
  assert.throws(() => broker.read(opened.sessionId, 'plain', { targetId: 'bulletin', at: 3 }), /收回/);
});

test('收紧后重新发起粘贴取得新准许：有资格目标在新会话可读，旧会话仍被收回', () => {
  const broker = makeBroker();
  registerPublicAssetSource(broker);
  broker.registerTarget({ id: 'internal-board', scopes: ['public', 'staff'], formats: ['plain', 'asset'], allowsPlaceholder: true });
  const { copyId } = broker.createCopy({ sourceId: 'src-asset', ttlMinutes: 30 });
  const opened = broker.openPaste({
    targetId: 'internal-board',
    copyId,
    purpose: '归档',
    object: '档案柜',
    formats: ['asset'],
    idempotencyKey: 'n1',
  });
  broker.restrictAsset('a-open', 'staff', 3);
  assert.throws(() => broker.read(opened.sessionId, 'asset', { targetId: 'internal-board', at: 4 }), /收回/);
  const renewed = broker.openPaste({
    targetId: 'internal-board',
    copyId,
    purpose: '归档（收紧后重取）',
    object: '档案柜',
    formats: ['asset'],
    idempotencyKey: 'n2',
    at: 4,
  });
  assert.notEqual(renewed.sessionId, opened.sessionId);
  assert.equal(broker.read(renewed.sessionId, 'asset', { targetId: 'internal-board', at: 4 }).parts[0].value.ref, 'a-open');
});

test('范围变化不会扩大已建传递：开启后放宽资格，旧会话仍按原裁决且不新增内容', () => {
  const broker = makeBroker();
  registerPublicAssetSource(broker);
  broker.restrictAsset('a-open', 'staff', 0);
  const { copyId } = broker.createCopy({ sourceId: 'src-asset', ttlMinutes: 30 });
  const opened = broker.openPaste({
    targetId: 'asset-board',
    copyId,
    purpose: '对外材料',
    object: '展示屏',
    formats: ['plain'],
    idempotencyKey: 'w1',
  });
  // 即使之后附件放宽，旧 plain 会话也不会因此多出任何内容（其裁决在开启时固定）
  broker.restrictAsset('a-open', 'public', 5);
  const payload = broker.read(opened.sessionId, 'plain', { targetId: 'asset-board', at: 6 });
  assert.ok(!JSON.stringify(payload).includes('a-open'));
  assert.ok(!JSON.stringify(payload).includes('a-other'));
  assert.equal(payload.parts.length, 2);
});

test('独立目标不能借用另一个目标已打开的粘贴', () => {
  const broker = makeBroker();
  registerScenario(broker);
  const { copyId } = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 20 });
  const opened = broker.openPaste({
    targetId: 'bulletin',
    copyId,
    purpose: '公告',
    object: '公告板',
    formats: ['plain'],
    idempotencyKey: 'x1',
  });
  assert.throws(() => broker.read(opened.sessionId, 'plain', { targetId: 'archive' }), /借用/);
  assert.throws(() => broker.stage(opened.sessionId, 'plain', { targetId: 'archive' }), /借用/);
});

test('准备区重试先核对原粘贴；撤回导致无法完成时拒绝落地，避免两版拼接', () => {
  const broker = makeBroker();
  registerPublicAssetSource(broker);
  const { copyId } = broker.createCopy({ sourceId: 'src-asset', ttlMinutes: 30 });
  const opened = broker.openPaste({
    targetId: 'asset-board',
    copyId,
    purpose: '对外材料',
    object: '展示屏',
    formats: ['asset'],
    idempotencyKey: 's1',
  });
  broker.stage(opened.sessionId, 'asset', { targetId: 'asset-board', at: 2 });
  // 只写入准备区时重试：应能核对并完成原粘贴
  assert.deepEqual(broker.canComplete(opened.sessionId, { targetId: 'asset-board', at: 3 }), { ok: true, reasons: [], revision: 1 });
  broker.restrictAsset('a-open', 'staff', 4);
  // 同键重开返回同一会话，不会偷偷开新版；已暂存的 asset 被标记收回
  const reopened = broker.openPaste({
    targetId: 'asset-board',
    copyId,
    purpose: '对外材料',
    object: '展示屏',
    formats: ['asset'],
    idempotencyKey: 's1',
    at: 5,
  });
  assert.equal(reopened.sessionId, opened.sessionId);
  assert.deepEqual(broker.canComplete(opened.sessionId, { targetId: 'asset-board', at: 6 }), { ok: false, reasons: ['withdrawn:asset'], revision: 1 });
  assert.throws(() => broker.commit(opened.sessionId, { targetId: 'asset-board', at: 6 }), /无法完成/);

  // 干净的两阶段：新复制新会话，落地成功且 commit 幂等
  const fresh = broker.createCopy({ sourceId: 'src-asset', ttlMinutes: 30, at: 7 });
  const opened2 = broker.openPaste({ targetId: 'asset-board', copyId: fresh.copyId, purpose: '补材料', object: '展示屏', formats: ['plain'], idempotencyKey: 's2', at: 7 });
  broker.stage(opened2.sessionId, 'plain', { targetId: 'asset-board', at: 7 });
  assert.deepEqual(broker.commit(opened2.sessionId, { targetId: 'asset-board', at: 8 }), {
    committed: true,
    sessionId: opened2.sessionId,
    revision: 1,
    formats: ['plain'],
  });
  assert.deepEqual(broker.commit(opened2.sessionId, { targetId: 'asset-board', at: 9 }), { committed: true, idempotent: true, sessionId: opened2.sessionId, revision: 1 });
});

test('相对分钟半开区间：到期分钟起复制与会话失效', () => {
  const broker = makeBroker();
  registerScenario(broker);
  const { copyId, expiresAt } = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 10 });
  const opened = broker.openPaste({ targetId: 'bulletin', copyId, purpose: '公告', object: '公告板', formats: ['plain'], idempotencyKey: 'e1', at: 0 });
  now = expiresAt - 1;
  assert.ok(broker.read(opened.sessionId, 'plain', { targetId: 'bulletin' }));
  now = expiresAt; // 到期分钟不计入有效时段
  assert.throws(() => broker.read(opened.sessionId, 'plain', { targetId: 'bulletin' }), /到期/);
  assert.throws(
    () => broker.openPaste({ targetId: 'bulletin', copyId, purpose: '公告', object: '公告板', formats: ['plain'], idempotencyKey: 'e2' }),
    /到期/,
  );
  // 同键重试也不能在到期后拿回看似可用的会话视图
  assert.throws(
    () => broker.openPaste({ targetId: 'bulletin', copyId, purpose: '公告', object: '公告板', formats: ['plain'], idempotencyKey: 'e1' }),
    /到期/,
  );
});

test('幂等键绑定单次复制：同键指向另一份复制时报冲突，不会复用旧会话', () => {
  const broker = makeBroker();
  registerScenario(broker);
  const first = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 20 });
  const opened = broker.openPaste({ targetId: 'bulletin', copyId: first.copyId, purpose: '公告', object: '公告板', formats: ['plain'], idempotencyKey: 'idem' });
  const second = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 20, at: 1 });
  assert.throws(
    () => broker.openPaste({ targetId: 'bulletin', copyId: second.copyId, purpose: '公告', object: '公告板', formats: ['plain'], idempotencyKey: 'idem', at: 1 }),
    /幂等键已绑定另一次复制/,
  );
  // 同键同复制仍返回原会话
  const same = broker.openPaste({ targetId: 'bulletin', copyId: first.copyId, purpose: '公告', object: '公告板', formats: ['plain'], idempotencyKey: 'idem', at: 1 });
  assert.equal(same.sessionId, opened.sessionId);
});

test('富文本只允许 b/em 静态标记，未知标签或属性不可透传', () => {
  const broker = makeBroker();
  assert.throws(
    () => broker.registerSource({
      id: 'src-x',
      revision: 1,
      parts: [{ id: 'p1', scope: 'public', plain: 'hello', rich: '<b class="x">hello</b>' }],
    }),
    /未允许标记/,
  );
  const broker2 = makeBroker();
  broker2.registerSource({ id: 'src-y', revision: 1, parts: [{ id: 'p1', scope: 'public', plain: 'ok' }] });
  broker2.registerTarget({ id: 't', scopes: ['public'], formats: ['rich'], allowsPlaceholder: true });
  const { copyId } = broker2.createCopy({ sourceId: 'src-y', ttlMinutes: 5 });
  assert.throws(
    () => broker2.openPaste({ targetId: 't', copyId, purpose: 'p', object: 'o', formats: ['rich'], idempotencyKey: 'h1' }),
    /不含 rich 表示/,
  );
});

test('公开审查只显示类型、用途与处置，正文、对象与附件内容均不出现', () => {
  const broker = makeBroker();
  registerScenario(broker);
  const { copyId } = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 20 });
  const opened = broker.openPaste({
    targetId: 'bulletin',
    copyId,
    purpose: '课程公告',
    object: '保密对象代号 Z-9',
    formats: ['plain', 'rich'],
    idempotencyKey: 'audit-1',
  });
  broker.read(opened.sessionId, 'plain', { targetId: 'bulletin' });
  broker.read(opened.sessionId, 'rich', { targetId: 'bulletin' });
  const reviewText = JSON.stringify(broker.review());
  for (const secret of ['North gate walk', 'synthetic contact 0100', 'Gate map', 'Gate sketch north', '保密对象代号 Z-9']) {
    assert.ok(!reviewText.includes(secret), `审查泄漏了 ${secret}`);
  }
  const readEvents = broker.review().filter((event) => event.kind === 'representation-read');
  assert.equal(new Set(readEvents.map((event) => Object.keys(event).sort().join(','))).size, 1);
  assert.deepEqual(readEvents[0], {
    id: readEvents[0].id,
    at: 0,
    kind: 'representation-read',
    targetId: 'bulletin',
    copyId,
    sessionId: opened.sessionId,
    formats: ['plain'],
    purpose: '课程公告',
    disposition: 'masked',
  });
});

test('回放 records/transfers.json：粘贴顺序、准备区无落地与授权收回语义一致', () => {
  const broker = makeBroker();
  registerScenario(broker);
  const { transfers } = loadRecords();
  const copy = broker.createCopy({ sourceId: 'source-1', ttlMinutes: 30 });

  // paste: bulletin 先 rich 后 plain，均为遮罩交付
  const paste = transfers.find((entry) => entry.id === 'paste');
  const s1 = broker.openPaste({ targetId: paste.target, copyId: copy.copyId, purpose: '公告', object: '公告板', formats: paste.format_reads, idempotencyKey: 'paste' });
  const rich = broker.read(s1.sessionId, 'rich', { targetId: paste.target });
  const plain = broker.read(s1.sessionId, 'plain', { targetId: paste.target });
  assert.equal(rich.parts.find((part) => part.id === 'phone').value, PLACEHOLDER);
  assert.equal(plain.parts.find((part) => part.id === 'phone').value, PLACEHOLDER);

  // stage-only：只进准备区，无 commit，审查里没有 committed 事件
  const stageOnly = transfers.find((entry) => entry.id === 'stage-only');
  const s2 = broker.openPaste({ targetId: stageOnly.target, copyId: copy.copyId, purpose: '草稿', object: '公告板', formats: [stageOnly.prepared], idempotencyKey: 'stage-only' });
  broker.stage(s2.sessionId, stageOnly.prepared, { targetId: stageOnly.target });
  assert.ok(!broker.review().some((event) => event.kind === 'paste-committed'));
  assert.throws(() => broker.commit(s2.sessionId, { targetId: 'other' }), /借用/);

  // restrict-asset：map-card 收紧为 staff
  const restriction = transfers.find((entry) => entry.id === 'restrict-asset');
  broker.restrictAsset(restriction.asset, restriction.scope, restriction.at);
  assert.equal(broker.assets.get('map-card').scope, 'staff');

  // same-source：archive 在同源上独立开启 asset+rich；它具备 staff 资格，附件仍可合法读取，
  // 内部段 rich 也按其资格原文交付——资格差异由各目标独立会话承载，互不借用。
  const same = transfers.find((entry) => entry.id === 'same-source');
  const s3 = broker.openPaste({ targetId: same.target, copyId: copy.copyId, purpose: '归档', object: '档案柜', formats: same.format_reads, idempotencyKey: 'same-source', at: 12 });
  const assetPayload = broker.read(s3.sessionId, 'asset', { targetId: same.target, at: 12 });
  assert.equal(assetPayload.parts[0].value.ref, 'map-card');
  assert.equal(broker.read(s3.sessionId, 'rich', { targetId: same.target, at: 12 }).parts.find((part) => part.id === 'phone').value, '<em>synthetic contact 0100</em>');
  // 公开目标在收紧后开新粘贴拿不到附件：bulletin 本身无 asset 能力，能力差异在开启时即可见
  assert.throws(
    () => broker.openPaste({ targetId: 'bulletin', copyId: copy.copyId, purpose: '公告', object: '公告板', formats: ['asset'], idempotencyKey: 'blocked', at: 12 }),
    /不接收 asset/,
  );
});
