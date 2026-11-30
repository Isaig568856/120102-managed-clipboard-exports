# 混合剪贴内容的隔离与跨工具转交

本地资料供登记核对使用。姓名、机构、设备、工作负载与证据引用均为合成代号。每份 JSON 为对象数组，`id` 在对应文件内唯一。时间用相对分钟表示。资格到期分钟不计入有效时段，记录时间和实际发生时间按各自字段读取。

- `records/selections.json` 存放多段选择、版次及等价表示。
- `records/destinations.json` 存放目标能力、受众和用途。
- `records/transfers.json` 存放准备区、类型读取及授权收回顺序。

各来源如何对应见 [资料约定](资料约定.md)。

使用 Node.js 22.23.4，无需安装第三方依赖。在项目目录运行：

```sh
npm test
npm run inventory
npm run demo
```

登记索引列出每份资料的原编号。通过 `npm run inventory -- --source <来源名>` 只查看指定资料，可用 `--directory` 指定另一份相同格式的资料目录。

## 本地剪贴转交服务

`broker.cjs` 在资料约定之上实现可执行的转交裁决，纯内存、无网络依赖。源编辑器只登记资料并创建**临时复制**；正文不主动推送，目标端发起正式粘贴并声明用途、对象与可接收类型后，服务才逐表示裁决交付内容。

### 角色与对象

| 对象 | 说明 |
| --- | --- |
| 来源 `registerSource` | 多段资料，每段带 `scope` 保护范围与 `plain`/`rich`/`asset` 表示；`describeSource` 只报选择区间、版次、范围与表示类型，不回正文。 |
| 附件 `registerAsset` | 片段 `asset` 字段引用的文件，带独立保护范围与媒体类型。 |
| 版次 `publishRevision` | 更正某个片段并提升 `revision`；旧复制标记 `superseded`，已建传递钉住旧版，新粘贴必须基于新复制。 |
| 目标 `registerTarget` | 声明 `scopes` 资格、`formats` 能力与是否允许占位（同时接受 `allowsPlaceholder` 与资料记录的 `allows_placeholder`）。 |
| 临时复制 `createCopy` | 源片段在创建时刻的不可变快照，带相对分钟 TTL，半开区间 `[createdAt, expiresAt)`。 |
| 粘贴会话 `openPaste` | 目标发起、绑定目标与幂等键；开启时即钉住版次、快照与逐格式裁决。 |

### 裁决规则（与需求逐条对应）

1. **临时复制不交付**：`createCopy` 只产生快照编号；没有 `openPaste` 声明用途、对象、类型与幂等键，任何正文都取不到。
2. **多表示同源**：同一会话的 `plain`/`rich`/`asset` 载荷都带同一 `sourceId` 与 `revision`；重复读取返回钉住结果，不产生第二次交付。
3. **遮蔽一致**：受限段位在该目标可接收的每种表示中都落到同一中性占位 `[遮蔽]`；未申请的表示（含附件引用）绝不附带。
4. **不兼容可见**：目标不允许占位、或 `asset` 混含无法逐段遮蔽的受限片段、或富文本含 `b`/`em` 之外标记时，开启计划即返回 `incompatible` 与原因，读取被拒，原件不泄漏。
5. **收紧收回**：`restrictPart`/`restrictAsset`（按 `scopeRank` 判定收紧方向，默认 `public < staff`）只影响**尚未发送**的读取与暂存，标记 `withdrawn` 并写审查事件；已发送内容不回退，放宽也不扩大旧会话。
6. **版次钉住**：更正后旧会话仍读旧版内容，旧复制上的新粘贴返回 `source-superseded`；新复制上的新会话才携带新版。
7. **目标隔离**：会话与 `targetId` 绑定，其它目标读取、暂存或落地均返回 `session-target-mismatch`。
8. **两阶段粘贴**：`stage` 只进目标准备区，`canComplete` 核对原粘贴是否仍可完成，`commit` 落地；任一份暂存被撤回或会话到期则拒绝落地，要求基于当前资料重新发起，避免两版信息拼到同一对象。同幂等键重试返回原会话。
9. **公开审查**：`review()` 只追加类型（`formats`）、用途（`purpose`）、处置（`disposition`）与编号/时间；正文、对象声明、附件内容从事件创建起就不写入。

### 快速上手

```js
const { ClipboardBroker } = require('./broker.cjs');
const broker = new ClipboardBroker({ clock: () => 0 }); // 时钟可注入，便于按相对分钟演练
broker.registerSource({ id: 's', revision: 1, parts: [/* ... */] });
broker.registerTarget({ id: 't', scopes: ['public'], formats: ['plain'], allowsPlaceholder: true });
const { copyId } = broker.createCopy({ sourceId: 's', ttlMinutes: 30 });
const paste = broker.openPaste({ targetId: 't', copyId, purpose: '公告', object: '公告板', formats: ['plain'], idempotencyKey: 'k1' });
broker.read(paste.sessionId, 'plain', { targetId: 't' });      // 直接读取
broker.stage(paste.sessionId, 'plain', { targetId: 't' });     // 或两阶段：先准备区
broker.commit(paste.sessionId, { targetId: 't' });             // 再落地
broker.review();                                                // 公开审查（无正文）
```

`demo.cjs` 使用一组与 `records/` 不同的新合成课程片段，按相对分钟走完整链路：登记 → 复制 → 三个能力不同的目标 → 收紧收回 → 版次更正 → 准备区重试 → 到期 → 公开审查泄漏自检。`broker.test.cjs` 含 20 个测试，其中最后一个回放 `records/transfers.json` 的登记顺序，验证服务语义与离线资料一致。
