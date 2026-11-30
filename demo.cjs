'use strict';

// 完整演练：源编辑器 -> 剪贴服务 -> 两个能力不同的目标 -> 公开审查。
// 所有姓名、路线、联系方式、附件均为新合成代号，与 records/ 中的登记资料不同。
// 运行：npm run demo

const { ClipboardBroker, BrokerError, PLACEHOLDER } = require('./broker.cjs');

let clock = 0;
const broker = new ClipboardBroker({ clock: () => clock });
const line = (title) => console.log(`\n=== ${title} ===`);
const show = (value) => console.log(JSON.stringify(value, null, 2));
const tryCall = (label, fn) => {
  try {
    const result = fn();
    console.log(`[允许] ${label}`);
    return result;
  } catch (error) {
    if (error instanceof BrokerError) {
      console.log(`[拒绝] ${label} -> ${error.code}：${error.message}`);
      return null;
    }
    throw error;
  }
};

// ---- 1. 源编辑器登记：选择区间、资料版次、各段保护范围 -------------------
line('1. 源编辑器登记合成课程说明（版次 1）');
broker.registerSource({
  id: 'course-c17',
  revision: 1,
  parts: [
    { id: 'assembly', scope: 'public', plain: '集合点：梧桐苑北门', rich: '<b>集合点：梧桐苑北门</b>' },
    { id: 'hotline', scope: 'staff', plain: '值守专线：合成号 55-0117', rich: '<em>值守专线：合成号 55-0117</em>' },
    { id: 'route-card', scope: 'public', plain: '踏勘路线卡', asset: 'asset-route-c17' },
  ],
});
broker.registerAsset({ id: 'asset-route-c17', scope: 'public', media: 'text/plain', content: '合成路线：北门-环廊-梧桐台（演习代号 C17）' });
show(broker.describeSource('course-c17'));

// ---- 2. 登记两个能力不同的目标 + 一个无占位能力的目标 --------------------
line('2. 登记目标：公告板（public/plain+rich/可占位）、内部档案柜（含 staff/含 asset）、滚动条（public/仅 plain/不可占位）');
broker.registerTarget({ id: 'bulletin-c17', scopes: ['public'], formats: ['plain', 'rich'], allowsPlaceholder: true });
broker.registerTarget({ id: 'archive-c17', scopes: ['public', 'staff'], formats: ['plain', 'rich', 'asset'], allowsPlaceholder: true });
broker.registerTarget({ id: 'ticker-c17', scopes: ['public'], formats: ['plain'], allowsPlaceholder: false });

// ---- 3. 临时复制（30 分钟有效，半开区间） --------------------------------
line('3. 源侧创建临时复制：正文不主动推送，等待目标发起正式粘贴');
const copy = broker.createCopy({ sourceId: 'course-c17', partIds: ['assembly', 'hotline', 'route-card'], ttlMinutes: 30, at: clock });
show(copy);

// ---- 4. 公告板发起正式粘贴：声明用途、对象、类型；两表示同源遮蔽 ----------
line('4. 公开目标公告板粘贴 plain+rich：内部段在两种表示中一致遮蔽，未申请的附件引用不出现');
const bulletinPaste = broker.openPaste({
  targetId: 'bulletin-c17',
  copyId: copy.copyId,
  purpose: '活动课程公告',
  object: '社区公告板 B-2',
  formats: ['plain', 'rich'],
  idempotencyKey: 'bulletin-first',
  at: clock,
});
show(bulletinPaste);
const bulletinPlain = broker.read(bulletinPaste.sessionId, 'plain', { targetId: 'bulletin-c17', at: clock });
const bulletinRich = broker.read(bulletinPaste.sessionId, 'rich', { targetId: 'bulletin-c17', at: clock });
show(bulletinPlain);
show(bulletinRich);

// ---- 5. 内部档案柜独立粘贴：具备 staff 与 asset 资格，先取 plain ----------
line('5. 内部目标档案柜独立粘贴 asset+plain：受保护段按其资格原文交付（asset 读取留到第 7 节演示收紧）');
const archivePaste = broker.openPaste({
  targetId: 'archive-c17',
  copyId: copy.copyId,
  purpose: '排班内部归档',
  object: '值班档案柜 D-5',
  formats: ['asset', 'plain'],
  idempotencyKey: 'archive-first',
  at: clock,
});
show(broker.read(archivePaste.sessionId, 'plain', { targetId: 'archive-c17', at: clock }));

line('5b. 独立目标互不借用：公告板不能读取档案柜打开的粘贴会话');
tryCall('公告板借用档案柜会话', () => broker.read(archivePaste.sessionId, 'plain', { targetId: 'bulletin-c17', at: clock }));

// ---- 6. 无占位能力的滚动条：不兼容必须可见，原件不随任何表示泄漏 ----------
line('6. 滚动条不能表达遮罩段位：开启时即可见 incompatible，拒绝读取且不返回原件');
const tickerPaste = broker.openPaste({
  targetId: 'ticker-c17',
  copyId: copy.copyId,
  purpose: '大厅滚动提示',
  object: '大厅屏 T-1',
  formats: ['plain'],
  idempotencyKey: 'ticker-first',
  at: clock,
});
show(tickerPaste);
tryCall('滚动条强行读取 plain', () => broker.read(tickerPaste.sessionId, 'plain', { targetId: 'ticker-c17', at: clock }));

// ---- 7. 权限收紧：已读不回退，未读收回 ----------------------------------
line('7. 第 8 分钟附件收紧为 staff：档案柜已取的 plain 不回退，尚未发送的 asset 被收回；重新取得准许后才可再读');
const archivePlainFirst = broker.read(archivePaste.sessionId, 'plain', { targetId: 'archive-c17', at: clock });
console.log(`[允许] 收紧前档案柜先取 plain，片段数=${archivePlainFirst.parts.length}；asset 暂不读取`);
clock = 8;
broker.restrictAsset('asset-route-c17', 'staff', clock);
const archiveAgain = broker.read(archivePaste.sessionId, 'plain', { targetId: 'archive-c17', at: clock });
console.log(`[允许] 档案柜重复读取已发 plain（钉住结果），片段数=${archiveAgain.parts.length}`);
tryCall('档案柜在旧会话读取尚未发送的 asset（已收回）', () => broker.read(archivePaste.sessionId, 'asset', { targetId: 'archive-c17', at: clock }));
// 公告板若尝试新开 asset 粘贴：能力与资格双重不可得
tryCall('公告板新开 asset 粘贴', () => broker.openPaste({
  targetId: 'bulletin-c17',
  copyId: copy.copyId,
  purpose: '活动课程公告',
  object: '社区公告板 B-2',
  formats: ['asset'],
  idempotencyKey: 'bulletin-asset',
  at: clock,
}));
// 重新发起粘贴即取得新准许：档案柜具备 staff 资格，新会话可合法读取
const archiveRenewed = broker.openPaste({
  targetId: 'archive-c17',
  copyId: copy.copyId,
  purpose: '排班内部归档（收紧后重取）',
  object: '值班档案柜 D-5',
  formats: ['asset'],
  idempotencyKey: 'archive-renewed',
  at: clock,
});
const renewedAsset = tryCall('新会话读取收紧后的附件', () => broker.read(archiveRenewed.sessionId, 'asset', { targetId: 'archive-c17', at: clock }));
show(renewedAsset);

// ---- 8. 版次更正：旧会话钉旧版，旧复制上的新粘贴被拒 --------------------
line('8. 第 12 分钟源更正集合点（版次 2）：已建传递保持版次 1，新粘贴必须基于新复制');
clock = 12;
broker.publishRevision({
  id: 'revision-c17-2',
  source: 'course-c17',
  revision: 2,
  replace: 'assembly',
  plain: '集合点：梧桐苑南门（雨备）',
  rich: '<b>集合点：梧桐苑南门（雨备）</b>',
});
const oldPayload = broker.read(bulletinPaste.sessionId, 'plain', { targetId: 'bulletin-c17', at: clock });
console.log(`[允许] 公告板旧会话仍读版次 ${oldPayload.revision}：${oldPayload.parts[0].value}`);
tryCall('在旧复制上开新粘贴', () => broker.openPaste({
  targetId: 'bulletin-c17',
  copyId: copy.copyId,
  purpose: '活动课程公告（更正版）',
  object: '社区公告板 B-2',
  formats: ['plain'],
  idempotencyKey: 'bulletin-revised-on-old',
  at: clock,
}));
const copy2 = broker.createCopy({ sourceId: 'course-c17', ttlMinutes: 30, at: clock });
const bulletin2 = broker.openPaste({
  targetId: 'bulletin-c17',
  copyId: copy2.copyId,
  purpose: '活动课程公告（更正版）',
  object: '社区公告板 B-2',
  formats: ['plain'],
  idempotencyKey: 'bulletin-revised',
  at: clock,
});
show(broker.read(bulletin2.sessionId, 'plain', { targetId: 'bulletin-c17', at: clock }));

// ---- 9. 两阶段粘贴：只进准备区 -> 核对 -> 落地；撤回后拒绝两版拼接 --------
line('9. 准备区两阶段：暂存后核对原粘贴；收紧导致无法完成时拒绝落地，重试不拼新版');
clock = 15;
const staging = broker.openPaste({
  targetId: 'archive-c17',
  copyId: copy2.copyId,
  purpose: '更正版归档',
  object: '值班档案柜 D-5',
  formats: ['plain', 'asset'],
  idempotencyKey: 'archive-stage',
  at: clock,
});
broker.stage(staging.sessionId, 'plain', { targetId: 'archive-c17', at: clock });
console.log(`[允许] plain 进入准备区；核对结果：${JSON.stringify(broker.canComplete(staging.sessionId, { targetId: 'archive-c17', at: clock }))}`);
// 片段级收紧：route-card 降为 staff。档案柜虽含 staff 资格，但该会话开启时钉住的是 public 裁决，
// 范围变化不得扩大或改写已建传递——尚未发送的 asset 引用按收紧动作收回。
broker.restrictPart('course-c17', 'route-card', 'staff', clock);
tryCall('档案柜再暂存 asset（片段资格已收紧，引用收回）', () => broker.stage(staging.sessionId, 'asset', { targetId: 'archive-c17', at: clock }));
console.log(`[核对] 重试前检查：${JSON.stringify(broker.canComplete(staging.sessionId, { targetId: 'archive-c17', at: clock }))}`);
tryCall('落地被撤回的准备区', () => broker.commit(staging.sessionId, { targetId: 'archive-c17', at: clock }));
const reopened = broker.openPaste({
  targetId: 'archive-c17',
  copyId: copy2.copyId,
  purpose: '更正版归档',
  object: '值班档案柜 D-5',
  formats: ['plain', 'asset'],
  idempotencyKey: 'archive-stage', // 同幂等键：返回原会话，不另开新版
  at: clock,
});
console.log(`[核对] 同键重试返回原会话：${reopened.sessionId === staging.sessionId}`);

// 干净的两阶段：新复制重新走完整落地
const copy3 = broker.createCopy({ sourceId: 'course-c17', ttlMinutes: 30, at: clock });
const clean = broker.openPaste({
  targetId: 'archive-c17',
  copyId: copy3.copyId,
  purpose: '更正版归档重发',
  object: '值班档案柜 D-5',
  formats: ['plain'],
  idempotencyKey: 'archive-clean',
  at: clock,
});
broker.stage(clean.sessionId, 'plain', { targetId: 'archive-c17', at: clock });
show(broker.commit(clean.sessionId, { targetId: 'archive-c17', at: clock }));

// ---- 10. 到期演示（半开区间） -------------------------------------------
line('10. 到期：到 30 分钟时第一份复制失效，到期分钟不计入有效时段');
clock = 30;
tryCall('对已到期复制开粘贴', () => broker.openPaste({
  targetId: 'bulletin-c17',
  copyId: copy.copyId,
  purpose: '迟到的公告',
  object: '社区公告板 B-2',
  formats: ['plain'],
  idempotencyKey: 'late',
  at: clock,
}));

// ---- 11. 公开审查：只显示类型、用途与处置 --------------------------------
line('11. 公开审查日志（无正文、无对象、无附件内容、无占位外原文）');
const review = broker.review();
show(review);

const secrets = ['梧桐苑', '55-0117', '环廊', '雨备', 'B-2', 'D-5', 'T-1', 'asset-route-c17'];
const leaked = secrets.filter((secret) => JSON.stringify(review).includes(secret));
line('审查泄漏核对');
console.log(leaked.length === 0 ? '[通过] 公开审查不含任何受保护原文、对象代号或附件引用' : `[失败] 泄漏：${leaked.join(', ')}`);
console.log(`\n演练结束：共 ${review.length} 条公开审查事件，占位标记为「${PLACEHOLDER}」。`);
