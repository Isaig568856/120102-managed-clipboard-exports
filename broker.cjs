'use strict';

// 本地剪贴转交服务：源编辑器登记资料，目标端发起正式粘贴时才裁决交付。
// 纯内存实现、无第三方依赖；时间为相对分钟，有效期采用半开区间 [createdAt, expiresAt)。

class BrokerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BrokerError';
    this.code = code;
  }
}

const PLACEHOLDER = '[遮蔽]';
const ALLOWED_RICH_TAGS = new Set(['b', 'em']);
const READABLE_FORMATS = ['plain', 'rich', 'asset'];
// 保护范围由宽到窄；登记未知范围时需经 scopeRank 显式配置，避免误判收紧/放宽方向。
const DEFAULT_SCOPE_RANK = Object.freeze({ public: 0, staff: 1 });

// 富文本只允许 b/em 静态标记，任何属性、其它标签或残留尖括号都不能透传。
function assertRichSafe(value, partId) {
  const residue = value.replace(/<\/?(?:b|em)>/g, '');
  if (residue.includes('<') || residue.includes('>')) {
    throw new BrokerError('unsafe-rich', `片段 ${partId} 的富文本含未允许标记或活动内容`);
  }
}

function hasRepresentation(part, format) {
  if (format === 'asset') return typeof part.asset === 'string';
  return typeof part[format] === 'string';
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

class ClipboardBroker {
  constructor({ clock = () => Math.floor(Date.now() / 60000), scopeRank } = {}) {
    this.clock = clock;
    this.scopeRank = { ...DEFAULT_SCOPE_RANK, ...(scopeRank ?? {}) };
    this.sources = new Map(); // sourceId -> { revision, parts: Map(partId -> part) }
    this.assets = new Map(); // assetId -> { id, scope, media, content }
    this.targets = new Map();
    this.copies = new Map();
    this.sessions = new Map();
    this.events = []; // 只写公开安全字段，从创建起就不含正文
    this.idempotency = new Map(); // targetId#key -> sessionId
    this.counters = { copy: 0, session: 0, event: 0 };
  }

  _at(at) {
    return Number.isInteger(at) ? at : Math.floor(this.clock());
  }

  _emit(at, kind, fields = {}) {
    const allowed = ['targetId', 'copyId', 'sessionId', 'formats', 'purpose', 'disposition', 'reason', 'sourceId', 'revision'];
    const event = { id: `evt-${++this.counters.event}`, at: this._at(at), kind };
    for (const key of allowed) {
      if (fields[key] !== undefined) event[key] = fields[key];
    }
    this.events.push(event);
    return event;
  }

  // ---- 源编辑器侧 -------------------------------------------------------

  registerSource(record) {
    if (this.sources.has(record.id)) throw new BrokerError('duplicate-source', `来源 ${record.id} 已登记`);
    const parts = new Map();
    for (const [index, part] of record.parts.entries()) {
      if (!part?.id || parts.has(part.id)) throw new BrokerError('invalid-part', `来源 ${record.id} 的片段编号无效或重复`);
      if (typeof part.scope !== 'string') throw new BrokerError('invalid-part', `片段 ${part.id} 缺少保护范围`);
      if (!['plain', 'rich', 'asset'].some((format) => hasRepresentation(part, format))) {
        throw new BrokerError('invalid-part', `片段 ${part.id} 没有任何可登记表示`);
      }
      if (typeof part.rich === 'string') assertRichSafe(part.rich, part.id);
      parts.set(part.id, { ...part, index });
    }
    this.sources.set(record.id, { revision: record.revision, parts });
    return this.describeSource(record.id);
  }

  // 更正：发布新版次替换某个片段；旧版次的已建传递不被改写，新粘贴不得再引用旧复制。
  publishRevision(record) {
    const sourceId = record.source;
    const source = this.sources.get(sourceId);
    if (!source) throw new BrokerError('unknown-source', `未知来源 ${sourceId}`);
    if (!Number.isInteger(record.revision) || record.revision <= source.revision) {
      throw new BrokerError('bad-revision', `新版次必须高于当前版次 ${source.revision}`);
    }
    const part = source.parts.get(record.replace);
    if (!part) throw new BrokerError('unknown-part', `来源 ${sourceId} 没有片段 ${record.replace}`);
    const next = { ...part };
    for (const format of ['plain', 'rich', 'asset']) {
      if (record[format] !== undefined) next[format] = record[format];
    }
    if (typeof next.rich === 'string') assertRichSafe(next.rich, next.id);
    source.parts.set(next.id, next);
    source.revision = record.revision;
    for (const copy of this.copies.values()) {
      if (copy.sourceId === sourceId && copy.revision < record.revision) copy.superseded = true;
    }
    this._emit(this.clock(), 'source-revised', { sourceId, revision: record.revision, disposition: 'revised' });
    return this.describeSource(sourceId);
  }

  registerAsset(asset) {
    if (this.assets.has(asset.id)) throw new BrokerError('duplicate-asset', `附件 ${asset.id} 已登记`);
    if (typeof asset.scope !== 'string' || typeof asset.media !== 'string') {
      throw new BrokerError('invalid-asset', `附件 ${asset.id} 缺少保护范围或媒体类型`);
    }
    this.assets.set(asset.id, { ...asset });
  }

  // 报出选择区间、资料版次与各段保护范围（只含类型，不回正文）。
  describeSource(sourceId) {
    const source = this.sources.get(sourceId);
    if (!source) throw new BrokerError('unknown-source', `未知来源 ${sourceId}`);
    return {
      sourceId,
      revision: source.revision,
      parts: [...source.parts.values()].map((part) => ({
        range: [part.index, part.index + 1],
        id: part.id,
        scope: part.scope,
        representations: READABLE_FORMATS.filter((format) => hasRepresentation(part, format)),
      })),
    };
  }

  // ---- 权限收紧 ---------------------------------------------------------

  restrictPart(sourceId, partId, scope, at) {
    const source = this.sources.get(sourceId);
    if (!source?.parts.has(partId)) throw new BrokerError('unknown-part', `未知片段 ${sourceId}/${partId}`);
    const previousScope = source.parts.get(partId).scope;
    this._assertKnownScope(previousScope, scope);
    source.parts.get(partId).scope = scope; // 会话裁决在开启时已快照，放宽不会扩大旧传递
    this._applyTightening({ sourceId, partId, scope }, previousScope, scope, at);
  }

  restrictAsset(assetId, scope, at) {
    const asset = this.assets.get(assetId);
    if (!asset) throw new BrokerError('unknown-asset', `未知附件 ${assetId}`);
    const previousScope = asset.scope;
    this._assertKnownScope(previousScope, scope);
    asset.scope = scope;
    this._applyTightening({ assetId, scope }, previousScope, scope, at);
  }

  _assertKnownScope(...scopes) {
    for (const scope of scopes) {
      if (!Number.isInteger(this.scopeRank[scope])) {
        throw new BrokerError('unknown-scope', `未知保护范围 ${scope}，请在 scopeRank 中登记其宽窄次序`);
      }
    }
  }

  _readTouches(session, format, ref) {
    if (ref.assetId !== undefined) {
      // 附件级收紧：该会话的 asset 读取若引用此附件则受影响。
      return format === 'asset' && session.snapshot.some((part) => part.asset === ref.assetId);
    }
    // 片段级收紧：该会话在对应格式上确实承载该片段时才受影响。
    const part = session.snapshot.find((candidate) => candidate.id === ref.partId);
    return Boolean(part) && hasRepresentation(part, format);
  }

  _applyTightening(ref, previousScope, newScope, at) {
    if (this.scopeRank[newScope] <= this.scopeRank[previousScope]) return; // 非收紧动作不改写已建传递（放宽也不扩大）
    for (const session of this.sessions.values()) {
      if (this._at(at) >= session.expiresAt || session.committed) continue;
      for (const [format, read] of session.reads) {
        if (read.status === 'sent' || read.status === 'withdrawn') continue;
        if (!this._readTouches(session, format, ref)) continue;
        // 会话裁决在开启时已钉住：收紧发生时尚未发送的表示一律收回。
        // 即使目标恰好具备新范围，也须重新发起粘贴取得新准许，旧会话不被改写。
        read.status = 'withdrawn';
        const staged = session.staged.find((entry) => entry.format === format);
        if (staged) staged.status = 'withdrawn';
        this._emit(at, 'representation-withdrawn', {
          targetId: session.targetId,
          copyId: session.copyId,
          sessionId: session.sessionId,
          formats: [format],
          disposition: 'withdrawn',
          reason: 'scope-tightened',
        });
      }
    }
  }

  // ---- 目标登记 ---------------------------------------------------------

  registerTarget(target) {
    if (this.targets.has(target.id)) throw new BrokerError('duplicate-target', `目标 ${target.id} 已登记`);
    if (!Array.isArray(target.scopes) || target.scopes.length === 0) {
      throw new BrokerError('invalid-target', `目标 ${target.id} 缺少资格范围`);
    }
    if (!Array.isArray(target.formats) || target.formats.length === 0) {
      throw new BrokerError('invalid-target', `目标 ${target.id} 缺少可接收类型`);
    }
    this.targets.set(target.id, {
      id: target.id,
      scopes: [...target.scopes],
      formats: [...target.formats],
      // 资料记录用下划线写法，程序化登记可用驼峰写法，两者等价。
      allowsPlaceholder: Boolean(target.allowsPlaceholder ?? target.allows_placeholder),
    });
  }

  // ---- 临时复制 ---------------------------------------------------------

  createCopy({ sourceId, partIds, ttlMinutes, at } = {}) {
    const source = this.sources.get(sourceId);
    if (!source) throw new BrokerError('unknown-source', `未知来源 ${sourceId}`);
    if (!Number.isInteger(ttlMinutes) || ttlMinutes <= 0) {
      throw new BrokerError('invalid-ttl', '临时复制需要正整数有效期（分钟）');
    }
    const selected = partIds ?? [...source.parts.keys()];
    const snapshot = [];
    for (const partId of selected) {
      const part = source.parts.get(partId);
      if (!part) throw new BrokerError('unknown-part', `来源 ${sourceId} 没有片段 ${partId}`);
      snapshot.push(clone(part));
    }
    const now = this._at(at);
    const copy = {
      id: `copy-${++this.counters.copy}`,
      sourceId,
      revision: source.revision,
      partIds: [...selected],
      snapshot,
      createdAt: now,
      expiresAt: now + ttlMinutes, // 到期分钟不计入有效时段
      superseded: false,
    };
    this.copies.set(copy.id, copy);
    const formats = READABLE_FORMATS.filter((format) => snapshot.some((part) => hasRepresentation(part, format)));
    this._emit(now, 'copy-created', { copyId: copy.id, sourceId, revision: copy.revision, formats, disposition: 'created' });
    return { copyId: copy.id, sourceId, revision: copy.revision, partIds: copy.partIds, expiresAt: copy.expiresAt, formats };
  }

  // ---- 正式粘贴（目标发起） ---------------------------------------------

  openPaste({ targetId, copyId, purpose, object, formats, idempotencyKey, at } = {}) {
    if (typeof purpose !== 'string' || !purpose) throw new BrokerError('missing-declaration', '粘贴必须声明用途');
    if (typeof object !== 'string' || !object) throw new BrokerError('missing-declaration', '粘贴必须声明对象');
    if (!Array.isArray(formats) || formats.length === 0) throw new BrokerError('missing-declaration', '粘贴必须声明可接收类型');
    if (typeof idempotencyKey !== 'string' || !idempotencyKey) {
      throw new BrokerError('missing-declaration', '粘贴必须提供幂等键，准备区重试才能核对原粘贴');
    }
    const target = this.targets.get(targetId);
    if (!target) throw new BrokerError('unknown-target', `未知目标 ${targetId}`);

    const copy = this.copies.get(copyId);
    if (!copy) throw new BrokerError('unknown-copy', `未知复制 ${copyId}`);
    const now = this._at(at);
    if (now >= copy.expiresAt) throw new BrokerError('copy-expired', `复制 ${copyId} 已到期`);

    const idemKey = `${targetId}:${idempotencyKey}`;
    const existing = this.idempotency.get(idemKey);
    if (existing) {
      // 同键重试只在指向同一复制时返回同一会话；到期已在上面拦截，不会给出看似可用的视图。
      const old = this.sessions.get(existing);
      if (old.copyId !== copyId) throw new BrokerError('idempotency-mismatch', '幂等键已绑定另一次复制');
      return this._sessionView(old);
    }
    if (copy.superseded) throw new BrokerError('source-superseded', '资料已更正，需基于新版次重新复制后再粘贴');

    for (const format of formats) {
      if (!target.formats.includes(format)) throw new BrokerError('unsupported-format', `目标 ${targetId} 不接收 ${format}`);
      if (!copy.snapshot.some((part) => hasRepresentation(part, format))) {
        throw new BrokerError('unsupported-format', `本次复制不含 ${format} 表示`);
      }
    }

    const sessionId = `paste-${++this.counters.session}`;
    const plan = new Map();
    for (const format of formats) plan.set(format, this._planFormat(format, copy.snapshot, target));
    const session = {
      sessionId,
      targetId,
      copyId,
      sourceId: copy.sourceId,
      revision: copy.revision, // 版次钉住：同一次准许内各表示永远同源
      snapshot: copy.snapshot,
      purpose,
      object, // 私有声明，不进入公开审查
      plan,
      reads: new Map(formats.map((format) => [format, { status: 'pending' }])),
      staged: [],
      committed: false,
      createdAt: now,
      expiresAt: copy.expiresAt,
    };
    this.sessions.set(sessionId, session);
    this.idempotency.set(idemKey, sessionId);
    this._emit(now, 'paste-opened', {
      targetId,
      copyId,
      sessionId,
      formats,
      purpose,
      disposition: 'opened',
      reason: planSummary(plan),
    });
    return this._sessionView(session);
  }

  _planFormat(format, snapshot, target) {
    const maskedPartIds = [];
    for (const part of snapshot) {
      if (!hasRepresentation(part, format)) continue;
      if (target.scopes.includes(part.scope)) continue;
      if (format === 'asset' || !target.allowsPlaceholder) {
        return { disposition: 'incompatible', maskedPartIds: [part.id], reason: format === 'asset' ? 'asset-cannot-mask' : 'placeholder-not-allowed' };
      }
      maskedPartIds.push(part.id);
    }
    if (format === 'rich') {
      for (const part of snapshot) {
        if (!hasRepresentation(part, 'rich') || maskedPartIds.includes(part.id)) continue;
        try {
          assertRichSafe(part.rich, part.id);
        } catch {
          return { disposition: 'incompatible', maskedPartIds: [part.id], reason: 'unsafe-rich' };
        }
      }
    }
    return maskedPartIds.length ? { disposition: 'mask', maskedPartIds } : { disposition: 'deliver' };
  }

  _sessionView(session) {
    return {
      sessionId: session.sessionId,
      targetId: session.targetId,
      sourceId: session.sourceId,
      revision: session.revision,
      expiresAt: session.expiresAt,
      plan: [...session.plan.entries()].map(([format, decision]) => ({ format, ...decision })),
    };
  }

  _prepare(sessionId, targetId, format, at) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new BrokerError('unknown-session', `未知粘贴会话 ${sessionId}`);
    if (session.targetId !== targetId) throw new BrokerError('session-target-mismatch', '不能借用其它目标已打开的粘贴');
    const now = this._at(at);
    if (now >= session.expiresAt) throw new BrokerError('copy-expired', '粘贴会话已到期');
    const decision = session.plan.get(format);
    if (!decision) throw new BrokerError('unsupported-format', `该粘贴未申请 ${format} 表示`);
    const read = session.reads.get(format);
    if (read.status === 'withdrawn') throw new BrokerError('withdrawn', `${format} 表示因权限收紧已收回`);
    if (decision.disposition === 'incompatible') {
      throw new BrokerError('incompatible-representation', `目标无法表达受限段位，${format} 不可发：${decision.reason}`);
    }
    return { session, decision, read, now };
  }

  _buildPayload(session, format, decision) {
    const parts = [];
    for (const part of session.snapshot) {
      if (!hasRepresentation(part, format)) continue;
      if (decision.maskedPartIds?.includes(part.id)) {
        parts.push({ id: part.id, value: PLACEHOLDER }); // 授权允许的中性占位
        continue;
      }
      if (format === 'asset') {
        const asset = this.assets.get(part.asset);
        if (!asset) throw new BrokerError('unknown-asset', `未知附件 ${part.asset}`);
        // 附件是片段的文件引用：片段资格与附件资格都必须仍覆盖目标，否则收回引用。
        if (!this.targets.get(session.targetId).scopes.includes(part.scope) || !this.targets.get(session.targetId).scopes.includes(asset.scope)) {
          throw new BrokerError('withdrawn', `附件 ${asset.id} 的授权已收紧，引用收回`);
        }
        parts.push({ id: part.id, value: { ref: asset.id, media: asset.media, content: asset.content } });
      } else {
        parts.push({ id: part.id, value: part[format] });
      }
    }
    return { sourceId: session.sourceId, revision: session.revision, format, parts };
  }

  // 读取一种表示；同会话重复读取返回同一钉住结果，不产生第二次交付。
  read(sessionId, format, { targetId, at } = {}) {
    const prepared = this._prepare(sessionId, targetId, format, at);
    const { session, decision, read, now } = prepared;
    if (read.status === 'sent') return clone(read.result);
    const payload = this._buildPayload(session, format, decision);
    read.status = 'sent';
    read.result = clone(payload);
    this._emit(now, 'representation-read', {
      targetId,
      copyId: session.copyId,
      sessionId,
      formats: [format],
      purpose: session.purpose,
      disposition: decision.disposition === 'mask' ? 'masked' : 'delivered',
    });
    return payload;
  }

  // 两阶段之一：只写入目标准备区，正文不进入审查日志。
  stage(sessionId, format, { targetId, at } = {}) {
    const prepared = this._prepare(sessionId, targetId, format, at);
    const { session, decision, read, now } = prepared;
    if (read.status === 'staged') return { staged: true, sessionId, revision: session.revision, format };
    const payload = this._buildPayload(session, format, decision);
    read.status = 'staged';
    read.result = clone(payload);
    session.staged.push({ format, status: 'staged' });
    this._emit(now, 'representation-staged', {
      targetId,
      copyId: session.copyId,
      sessionId,
      formats: [format],
      purpose: session.purpose,
      disposition: decision.disposition === 'mask' ? 'staged-masked' : 'staged',
    });
    return { staged: true, sessionId, revision: session.revision, format };
  }

  canComplete(sessionId, { targetId, at } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new BrokerError('unknown-session', `未知粘贴会话 ${sessionId}`);
    if (session.targetId !== targetId) throw new BrokerError('session-target-mismatch', '不能借用其它目标已打开的粘贴');
    const reasons = [];
    if (this._at(at) >= session.expiresAt) reasons.push('expired');
    for (const entry of session.staged) {
      if (entry.status === 'withdrawn') reasons.push(`withdrawn:${entry.format}`);
    }
    return { ok: reasons.length === 0, reasons, revision: session.revision };
  }

  // 两阶段之二：落地。准备区重试时只核对原粘贴能否完成，绝不与新版拼接。
  commit(sessionId, { targetId, at } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new BrokerError('unknown-session', `未知粘贴会话 ${sessionId}`);
    if (session.targetId !== targetId) throw new BrokerError('session-target-mismatch', '不能借用其它目标已打开的粘贴');
    if (session.committed) return { committed: true, idempotent: true, sessionId, revision: session.revision };
    const check = this.canComplete(sessionId, { targetId, at });
    if (!check.ok) {
      this._emit(this._at(at), 'commit-rejected', {
        targetId,
        copyId: session.copyId,
        sessionId,
        formats: session.staged.map((entry) => entry.format),
        purpose: session.purpose,
        disposition: 'obsolete',
        reason: check.reasons.join(','),
      });
      throw new BrokerError('paste-obsolete', `原粘贴已无法完成（${check.reasons.join(', ')}），请基于当前资料重新发起`);
    }
    if (session.staged.length === 0) throw new BrokerError('nothing-staged', '准备区为空，无法落地');
    session.committed = true;
    this._emit(this._at(at), 'paste-committed', {
      targetId,
      copyId: session.copyId,
      sessionId,
      formats: session.staged.map((entry) => entry.format),
      purpose: session.purpose,
      disposition: 'committed',
    });
    return { committed: true, sessionId, revision: session.revision, formats: session.staged.map((entry) => entry.format) };
  }

  // 公开审查：只显示类型、用途与处置，正文与对象均不出现。
  review() {
    return this.events.map((event) => ({ ...event }));
  }
}

function planSummary(plan) {
  return [...plan.entries()].map(([format, decision]) => `${format}:${decision.disposition}`).join(',');
}

module.exports = { ClipboardBroker, BrokerError, PLACEHOLDER, READABLE_FORMATS, assertRichSafe };
