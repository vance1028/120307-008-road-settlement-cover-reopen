// 回填交接与车道开放办理的领域模型。
//
// 本模块只维护办理状态与规则判定，不做网络或文件 I/O。
// 来件终端见 tools/local-site.mjs，办理窗口见 tools/backfill-office.mjs。
//
// 规则口径：
// - 旧测头（unit: 'old'）只在路锥基准上读位移；references 里 kind: 'moved' 的登记
//   一旦生效（不晚于判定时刻），受影响车道上该基准的旧读数即不再作为稳定依据，
//   挪动后高差再小也不说明区段稳定。新仪（unit: 'new'）上报固定基准与载荷区段，
//   不受路锥挪动影响。
// - 低荷载试车通过只验证本区段本载荷等级；高等级凭据可覆盖低等级来车，
//   但任何车辆不得借改版标签使用从未测过的载荷等级。
// - 合成位移上限超过 limits 即需复压；复压案凭新曲线复检（第二次排检）合格才结案。
// - 撤栏请求（remove-request）未获接收方确认前，不能当作现场已开放。
// - 后补的基准变更只影响其 affected 车道：未经见证交接的区段保持限制，
//   已实办交接的区段依据保留。
// - 本系统只办理与记录，不控制实际交通设施。

export const STREAM_NAMES = ['patches', 'gauges', 'references', 'limits', 'traffic', 'approaches', 'dividers'];

// 载荷等级次序：高等级凭据覆盖低等级来车，反之不行。
export const LOAD_RANK = { light: 1, heavy: 2 };

export class OfficeError extends Error {
  constructor(message, reasons = [], status = 409) {
    super(message);
    this.name = 'OfficeError';
    this.reasons = reasons;
    this.status = status;
  }
}

const bad = (message, ...reasons) => new OfficeError(message, reasons, 400);
const laneList = value => Array.isArray(value) && value.length > 0 && value.every(x => typeof x === 'string' && x);

export class BackfillProject {
  constructor(id, streams = {}, options = {}) {
    if (typeof id !== 'string' || !id) throw bad('工程 id 缺失');
    this.id = id;
    this.loadRank = { ...LOAD_RANK, ...(options.loadRank ?? {}) };
    this.facts = {};
    for (const name of STREAM_NAMES) {
      this.facts[name] = Array.isArray(streams[name]) ? streams[name].map(x => ({ ...x })) : [];
    }
    this.acceptances = []; // 接收岗实办交接记录
    this.credentials = []; // 开放凭据（含道路岗位已发的 external 凭据）
    this.recompactions = []; // 复压案
    this.lifts = []; // 撤限记录
    this.barrierConfirmations = []; // 接收方撤栏确认
    this.events = []; // 办理事件流，供回查
    this.seq = 0;
    this.now = 0;
    for (const t of this.facts.traffic) this.#absorbTraffic(t);
    // 既有基准变更按时刻重放：已开放车道的依据失效要回到限制
    for (const r of [...this.facts.references].sort((a, b) => a.at - b.at)) this.#applyReferenceStale(r);
    this.#syncClock();
  }

  // ---- 内部 ----

  #syncClock() {
    let now = this.now;
    for (const name of STREAM_NAMES) {
      for (const x of this.facts[name]) if (Number.isFinite(x?.at) && x.at > now) now = x.at;
    }
    for (const e of this.events) if (e.at > now) now = e.at;
    this.now = now;
  }

  #log(at, kind, details = {}) {
    const time = Number.isFinite(at) ? at : this.now;
    this.events.push({ seq: ++this.seq, at: time, kind, ...details });
    if (time > this.now) this.now = time;
  }

  #absorbTraffic(t) {
    if (!t || !Array.isArray(t.lanesOpen)) return;
    if (t.kind === 'issued') {
      // 道路岗位已发凭据：按签发时刻留档当时测点
      const evidence = {};
      for (const lane of t.lanesOpen) evidence[lane] = this.#latestUsable(lane, t.load, t.at)?.id ?? null;
      this.credentials.push({ id: t.id, lanes: [...t.lanesOpen], load: t.load, at: t.at, kind: 'issued', external: true, evidence });
      this.#log(t.at, 'issued', { credential: t.id, lanes: [...t.lanesOpen], load: t.load, source: 'field' });
      for (const lane of t.lanesOpen) this.#log(t.at, 'lifted', { lane, via: t.id, source: 'field' });
    } else if (t.kind === 'closed') {
      for (const lane of t.lanesOpen) this.#log(t.at, 'closed', { lane, source: 'field' });
    } else if (t.kind === 'remove-request') {
      this.#log(t.at, 'barrier-requested', { request: t.id, lanes: [...t.lanesOpen], source: 'field' });
    } else if (t.kind === 'barrier-removed') {
      this.#log(t.at, 'barrier-removed', { request: t.id, lanes: [...t.lanesOpen], source: 'field' });
    }
  }

  // 基准挪动生效时，已撤限且未封闭的车道如因此失去有效依据，记 staled 回到限制，
  // 须凭新仪复测重新交接后再办重新开放；后补登记只影响其 affected 车道。
  #applyReferenceStale(r) {
    if (r.kind !== 'moved') return;
    for (const lane of r.affected ?? []) {
      const state = this.laneState(lane, r.at);
      if (!state.lifted || state.closed) continue;
      const covering = this.credentials.filter(c => (c.lanes ?? []).includes(lane) && c.at <= r.at);
      if (covering.some(c => this.verification(lane, c.load, r.at).status !== 'verified')) {
        this.#log(r.at, 'staled', { lane, reason: `基准 ${r.datum} 挪动，开放依据失效`, reference: r.id });
      }
    }
  }

  #knownLanes() {
    return [...new Set(this.facts.patches.flatMap(p => p.lanes ?? []))];
  }

  #zones(lane) {
    return this.facts.patches.filter(p => (p.lanes ?? []).includes(lane)).map(p => p.id);
  }

  #movedRefs(lane, datum, at) {
    return this.facts.references.filter(r =>
      r.kind === 'moved' && r.datum === datum && (r.affected ?? []).includes(lane) && r.at <= at);
  }

  // 读数在判定时刻是否可用：新仪固定基准始终可用；旧测头所属路锥基准一旦挪动即不可用。
  #usable(g, lane, at) {
    if (!(g.lanes ?? []).includes(lane)) return false;
    if (g.unit === 'new') return true;
    return this.#movedRefs(lane, g.datum, at).length === 0;
  }

  #latestUsable(lane, load, at) {
    const usable = this.facts.gauges
      .filter(g => g.at <= at && g.load === load && this.#usable(g, lane, at))
      .sort((a, b) => a.at - b.at || String(a.id).localeCompare(String(b.id)));
    return usable.at(-1) ?? null;
  }

  #acceptance(lane, load) {
    return this.acceptances.filter(a => a.lane === lane && a.load === load).at(-1) ?? null;
  }

  #openCases(lane) {
    return this.recompactions.filter(c => c.lane === lane && c.status === 'open');
  }

  #pendingBarrier(lane) {
    return this.facts.traffic.filter(t => t.kind === 'remove-request' && (t.lanesOpen ?? []).includes(lane) &&
      !this.barrierConfirmations.some(c => c.request === t.id));
  }

  #requireLane(lane) {
    if (!this.#knownLanes().includes(lane)) {
      throw new OfficeError('车道不在本工程回填带', [`车道 ${lane} 不属于任何回填带`]);
    }
  }

  #requireLoad(load) {
    if (!this.loadRank[load]) throw bad('未知载荷等级', `载荷 ${load} 不在等级表内，不得改版标签顶替`);
  }

  #verificationSnapshot() {
    const snap = {};
    for (const lane of this.#knownLanes()) {
      for (const load of Object.keys(this.loadRank)) snap[`${lane}\t${load}`] = this.verification(lane, load).status;
    }
    return snap;
  }

  // ---- 派生判定 ----

  // 车道在某载荷等级下的稳定核验：取判定时刻可用的最新读数与限值对照。
  verification(lane, load, at = this.now) {
    if (!this.loadRank[load]) return { status: 'unverified', reasons: [`未知载荷等级 ${load}`] };
    const limit = this.facts.limits.find(l => l.load === load);
    if (!limit) return { status: 'unverified', reasons: [`载荷 ${load} 无沉降限值`] };
    const reading = this.#latestUsable(lane, load, at);
    if (!reading) return { status: 'unverified', limit: limit.max, reasons: ['当前无可用读数（未测或基准已挪动）'] };
    const base = { reading: reading.id, unit: reading.unit, datum: reading.datum, level: reading.level, limit: limit.max };
    if (reading.level[1] <= limit.max) return { status: 'verified', ...base, reasons: [] };
    return {
      status: 'exceeded', ...base,
      reasons: [`测点 ${reading.id} 合成位移上限 ${reading.level[1]} 超过 ${load} 限值 ${limit.max}，需复压`],
    };
  }

  // 车道限制/封闭状态，由事件流按时刻重放。
  laneState(lane, at = this.now) {
    let lifted = false;
    let closed = false;
    let stale = false;
    const ordered = [...this.events].sort((a, b) => a.at - b.at || a.seq - b.seq);
    for (const e of ordered) {
      if (e.at > at) continue;
      if (e.kind === 'lifted' && e.lane === lane) { lifted = true; stale = false; }
      else if (e.kind === 'reopened' && e.lane === lane) { lifted = true; closed = false; stale = false; }
      else if (e.kind === 'closed' && e.lane === lane) { closed = true; lifted = false; stale = false; }
      else if (e.kind === 'staled' && e.lane === lane) { lifted = false; stale = true; }
    }
    return { lifted, closed, stale };
  }

  // 车道当前是否对某载荷等级开放：已撤限、未封闭、有覆盖该等级的凭据且当前依据有效。
  laneOpenFor(lane, load, at = this.now) {
    const rank = this.loadRank[load];
    if (!rank) return false;
    const state = this.laneState(lane, at);
    if (!state.lifted || state.closed) return false;
    return this.credentials.some(c => (c.lanes ?? []).includes(lane) && c.at <= at &&
      this.loadRank[c.load] >= rank && this.verification(lane, c.load, at).status === 'verified');
  }

  // 进入/绕行判定：来车方向接入连线、邻道隔离、区段限制、凭据载荷与当前依据缺一不可。
  entry({ from, lane, load } = {}) {
    const reasons = [];
    const rank = this.loadRank[load];
    if (!rank) reasons.push(`未知载荷等级 ${load}，不得改版标签顶替`);
    const approach = this.facts.approaches.find(a => a.from === from && a.to === lane);
    if (!approach) reasons.push(`来车方向 ${from} 没有通往 ${lane} 的接入连线`);
    if (approach) {
      const divider = this.facts.dividers
        .filter(d => d.id === approach.needsDivider)
        .sort((a, b) => a.at - b.at)
        .at(-1) ?? null;
      if (!divider || divider.kind !== 'divider-checked') {
        reasons.push(`隔离 ${approach.needsDivider} 未确认，仍在施工的邻道未隔开`);
      }
    }
    if (!this.#knownLanes().includes(lane)) {
      reasons.push(`车道 ${lane} 不在本工程回填带`);
    } else if (rank) {
      const state = this.laneState(lane);
      if (state.closed) reasons.push(`车道 ${lane} 封闭中`);
      if (!state.lifted) reasons.push(`车道 ${lane} 限制未解除`);
      const covering = this.credentials.filter(c => (c.lanes ?? []).includes(lane) && this.loadRank[c.load] >= rank);
      if (!covering.length) reasons.push(`无覆盖 ${load} 的开放凭据，低荷载验证不能顶替未测载荷`);
      else if (!covering.some(c => this.verification(lane, c.load).status === 'verified')) {
        reasons.push('当前稳定依据无效（基准挪动、未复测或复压未结）');
      }
    }
    return { allowed: reasons.length === 0, reasons, via: approach ? { from, to: lane, divider: approach.needsDivider } : null };
  }

  // 调度视图：可通行车队与进入区、需第二次排检的区段。
  dispatch() {
    const passable = [];
    for (const a of this.facts.approaches) {
      for (const load of Object.keys(this.loadRank)) {
        if (this.entry({ from: a.from, lane: a.to, load }).allowed) {
          passable.push({ from: a.from, to: a.to, load, divider: a.needsDivider });
        }
      }
    }
    const fleets = Object.keys(this.loadRank)
      .map(load => ({ load, entries: passable.filter(p => p.load === load).map(({ from, to }) => ({ from, to })) }))
      .filter(f => f.entries.length > 0);
    const secondInspection = [];
    for (const lane of this.#knownLanes()) {
      for (const load of Object.keys(this.loadRank)) {
        const v = this.verification(lane, load);
        if (v.status === 'exceeded') {
          const openCase = this.#openCases(lane).find(c => c.load === load);
          secondInspection.push({ lane, zones: this.#zones(lane), load, reason: v.reasons[0], case: openCase?.id ?? null });
        }
      }
      for (const c of this.#openCases(lane)) {
        if (!secondInspection.some(x => x.lane === lane && x.load === c.load)) {
          secondInspection.push({ lane, zones: this.#zones(lane), load: c.load, reason: '复压案未结', case: c.id });
        }
      }
    }
    return { at: this.now, fleets, passable, secondInspection };
  }

  // ---- 办理操作 ----

  // 分车道接收：接收岗凭当前有效读数见证交接。
  receive({ lane, load, by = '接收岗', at } = {}) {
    this.#requireLane(lane);
    this.#requireLoad(load);
    const time = at ?? this.now;
    const v = this.verification(lane, load, time);
    if (v.status !== 'verified') throw new OfficeError('稳定依据不足，不能办理接收', v.reasons);
    this.acceptances.push({ lane, load, by, at: time, evidence: v.reading });
    this.#log(time, 'accepted', { lane, load, by, evidence: v.reading });
    return { lane, load, by, evidence: v.reading };
  }

  // 申请复压：以超限读数为据立案。
  applyRecompaction({ lane, load, at } = {}) {
    this.#requireLane(lane);
    this.#requireLoad(load);
    const time = at ?? this.now;
    const v = this.verification(lane, load, time);
    if (v.status === 'unverified') throw new OfficeError('无可用读数，先补测再定复压', v.reasons);
    if (v.status !== 'exceeded') throw new OfficeError('当前读数未超限，无需复压', v.reasons);
    if (this.#openCases(lane).some(c => c.load === load)) throw new OfficeError('该区段复压案已在办理', []);
    const record = { id: `R${this.recompactions.length + 1}`, lane, load, openedAt: time, status: 'open', curve: [] };
    this.recompactions.push(record);
    this.#log(time, 'recompaction-opened', { case: record.id, lane, load });
    return record;
  }

  // 两种仪表分别更新：旧测头在已挪动基准上的读数只留档、不作依据；复压曲线由此进入并复检。
  updateInstruments(readings) {
    if (!Array.isArray(readings) || !readings.length) throw bad('缺少仪表读数');
    const results = [];
    for (const g of readings) {
      if (!g || typeof g.id !== 'string' || !g.id) throw bad('读数缺少 id');
      if (this.facts.gauges.some(x => x.id === g.id)) throw bad(`读数 ${g.id} 重复`);
      if (g.unit !== 'old' && g.unit !== 'new') throw bad(`读数 ${g.id} 仪表类型只能是 old 或 new`);
      if (typeof g.datum !== 'string' || !g.datum) throw bad(`读数 ${g.id} 缺少基准`);
      if (!laneList(g.lanes) || !g.lanes.every(l => this.#knownLanes().includes(l))) {
        throw bad(`读数 ${g.id} 车道不在本工程回填带`);
      }
      this.#requireLoad(g.load);
      if (!Array.isArray(g.level) || g.level.length !== 2 || !g.level.every(Number.isFinite) || g.level[0] > g.level[1]) {
        throw bad(`读数 ${g.id} 合成位移范围错误`);
      }
      if (!Number.isFinite(g.at)) throw bad(`读数 ${g.id} 缺少时刻`);
      const record = { id: g.id, unit: g.unit, datum: g.datum, lanes: [...g.lanes], load: g.load, level: [...g.level], at: g.at };
      this.facts.gauges.push(record);
      const time = Math.max(this.now, g.at);
      const unusable = g.lanes.filter(lane => !this.#usable(record, lane, time));
      const note = unusable.length ? `基准已挪动，车道 ${unusable.join('、')} 上不作稳定依据` : '可用';
      results.push({ id: g.id, unit: g.unit, usable: unusable.length === 0, note });
      this.#log(g.at, 'instrument-updated', { id: g.id, unit: g.unit, lanes: [...g.lanes], load: g.load, usable: unusable.length === 0 });
    }
    this.#syncClock();
    // 复压曲线到达后复检，即第二次排检
    for (const c of this.recompactions.filter(c => c.status === 'open')) {
      const v = this.verification(c.lane, c.load);
      if (v.status === 'verified') {
        c.status = 'passed';
        c.closedAt = this.now;
        c.curve.push(v.reading);
        this.#log(this.now, 'recompaction-passed', { case: c.id, lane: c.lane, load: c.load, evidence: v.reading });
      }
    }
    // 开放中车道被最新读数超限的，立即回到限制，待复压后重新开放
    for (const lane of this.#knownLanes()) {
      const state = this.laneState(lane);
      if (!state.lifted || state.closed) continue;
      const covering = this.credentials
        .filter(c => (c.lanes ?? []).includes(lane))
        .sort((a, b) => this.loadRank[b.load] - this.loadRank[a.load])[0];
      if (covering && this.verification(lane, covering.load).status === 'exceeded') {
        this.#log(this.now, 'staled', { lane, reason: '最新读数超限，需复压', load: covering.load });
      }
    }
    return { readings: results, recompactions: this.recompactions.map(c => ({ ...c })) };
  }

  // 后补基准变更登记：只影响 affected 车道，返回各车道核验状态变化报告。
  registerReferences(references) {
    if (!Array.isArray(references) || !references.length) throw bad('缺少基准变更');
    const before = this.#verificationSnapshot();
    for (const r of references) {
      if (!r || typeof r.id !== 'string' || !r.id) throw bad('基准变更缺少 id');
      if (this.facts.references.some(x => x.id === r.id)) throw bad(`基准变更 ${r.id} 重复`);
      if (r.kind !== 'moved') throw bad(`基准变更 ${r.id} 目前只登记 moved`);
      if (typeof r.datum !== 'string' || !r.datum) throw bad(`基准变更 ${r.id} 缺少基准`);
      if (!laneList(r.affected) || !r.affected.every(l => this.#knownLanes().includes(l))) {
        throw bad(`基准变更 ${r.id} 影响车道不在本工程回填带`);
      }
      if (!Number.isFinite(r.at)) throw bad(`基准变更 ${r.id} 缺少时刻`);
      this.facts.references.push({ id: r.id, kind: 'moved', datum: r.datum, affected: [...r.affected], at: r.at });
      this.#log(r.at, 'reference-registered', { id: r.id, datum: r.datum, affected: [...r.affected] });
      this.#applyReferenceStale(r);
    }
    this.#syncClock();
    const after = this.#verificationSnapshot();
    const impact = [];
    for (const key of Object.keys(after)) {
      if (before[key] !== after[key]) {
        const [lane, load] = key.split('\t');
        impact.push({ lane, load, from: before[key], to: after[key] });
      }
    }
    return { registered: references.map(r => r.id), impact };
  }

  // 道路岗位隔离状态更新（最新一条为准）。
  updateDividers(dividers) {
    if (!Array.isArray(dividers) || !dividers.length) throw bad('缺少隔离状态');
    for (const d of dividers) {
      if (!d || typeof d.id !== 'string' || !d.id || typeof d.kind !== 'string' || !d.kind || !Number.isFinite(d.at)) {
        throw bad('隔离状态需要 id、kind、at');
      }
      this.facts.dividers.push({ id: d.id, kind: d.kind, at: d.at });
      this.#log(d.at, 'divider-updated', { id: d.id, dividerKind: d.kind });
    }
    this.#syncClock();
    return this.facts.dividers.map(d => ({ ...d }));
  }

  // 签发开放凭据：先实办交接、依据有效才可签发；只签发实测过的载荷等级。
  issue({ lanes, load, at } = {}) {
    if (!laneList(lanes)) throw bad('签发需要车道列表');
    this.#requireLoad(load);
    const time = at ?? this.now;
    const evidence = {};
    for (const lane of lanes) {
      this.#requireLane(lane);
      if (!this.#acceptance(lane, load)) {
        throw new OfficeError('未经见证交接的区段不能签发', [`车道 ${lane} 尚未由接收岗实办交接`]);
      }
      const v = this.verification(lane, load, time);
      if (v.status !== 'verified') throw new OfficeError('稳定依据不足，不能签发', [`车道 ${lane}`, ...v.reasons]);
      evidence[lane] = v.reading;
    }
    const credential = {
      id: `OC-${this.credentials.filter(c => !c.external).length + 1}`,
      lanes: [...lanes], load, at: time, kind: 'issued', external: false, evidence,
    };
    this.credentials.push(credential);
    this.#log(time, 'issued', { credential: credential.id, lanes: [...lanes], load, source: 'office' });
    return credential;
  }

  // 撤限：区段须见证交接、已签发、复压结案、依据有效，且撤栏请求已获接收方确认。
  lift({ lane, at } = {}) {
    this.#requireLane(lane);
    const time = at ?? this.now;
    const state = this.laneState(lane, time);
    if (state.closed) throw new OfficeError('车道封闭中，按重新开放办理', []);
    if (state.lifted) throw new OfficeError('该区段限制已解除', []);
    if (!this.acceptances.some(a => a.lane === lane)) {
      throw new OfficeError('未经见证交接的区段保持限制', [`车道 ${lane} 未见证交接`]);
    }
    const credential = this.credentials
      .filter(c => (c.lanes ?? []).includes(lane))
      .sort((a, b) => this.loadRank[b.load] - this.loadRank[a.load])[0];
    if (!credential) throw new OfficeError('尚未签发开放凭据，不能撤限', []);
    if (this.#openCases(lane).length) throw new OfficeError('复压案未结，不能撤限', this.#openCases(lane).map(c => c.id));
    const v = this.verification(lane, credential.load, time);
    if (v.status !== 'verified') throw new OfficeError('当前无有效稳定依据，保持限制', v.reasons);
    const pending = this.#pendingBarrier(lane);
    if (pending.length) throw new OfficeError('撤栏请求未获接收方确认，不能当作现场已开放', pending.map(t => t.id));
    this.lifts.push({ lane, at: time, scope: credential.load });
    this.#log(time, 'lifted', { lane, scope: credential.load, source: 'office' });
    return { lane, scope: credential.load };
  }

  // 重新开放：基准变更或封闭后，凭新仪复测与重新交接再次开放。
  reopen({ lane, load, at } = {}) {
    this.#requireLane(lane);
    this.#requireLoad(load);
    const time = at ?? this.now;
    const state = this.laneState(lane, time);
    const prior = state.closed || this.credentials.some(c => (c.lanes ?? []).includes(lane));
    if (!prior) throw new OfficeError('该区段无既有开放或封闭记录，按新街段办理（接收、签发、撤限）', []);
    if (this.laneOpenFor(lane, load, time)) throw new OfficeError('该区段当前已开放，无需重新开放', []);
    if (!this.#acceptance(lane, load)) throw new OfficeError('重新开放前需由接收岗重新见证交接', []);
    if (this.#openCases(lane).length) throw new OfficeError('复压案未结，不能重新开放', this.#openCases(lane).map(c => c.id));
    const v = this.verification(lane, load, time);
    if (v.status !== 'verified') throw new OfficeError('当前无有效稳定依据，不能重新开放', v.reasons);
    const pending = this.#pendingBarrier(lane);
    if (pending.length) throw new OfficeError('撤栏请求未获接收方确认，不能当作现场已开放', pending.map(t => t.id));
    const credential = {
      id: `OC-${this.credentials.filter(c => !c.external).length + 1}`,
      lanes: [lane], load, at: time, kind: 'reopened', external: false, evidence: { [lane]: v.reading },
    };
    this.credentials.push(credential);
    this.lifts.push({ lane, at: time, scope: load });
    this.#log(time, 'reopened', { lane, load, credential: credential.id, evidence: v.reading, source: 'office' });
    return credential;
  }

  // 接收方确认撤栏：未确认的请求不能当作现场已开放。
  confirmBarrier({ requestId, by = '接收岗', at } = {}) {
    const request = this.facts.traffic.find(t => t.id === requestId && t.kind === 'remove-request');
    if (!request) throw new OfficeError('无此撤栏请求', [String(requestId)]);
    if (this.barrierConfirmations.some(c => c.request === requestId)) throw new OfficeError('该撤栏请求已确认', []);
    const time = at ?? this.now;
    this.barrierConfirmations.push({ request: requestId, by, at: time });
    this.#log(time, 'barrier-confirmed', { request: requestId, by });
    return { request: requestId, by };
  }

  // ---- 回查 ----

  // 凭据核查：当时测点、加载范围、当前是否仍允许下一次进入。
  credentialView(id) {
    const c = this.credentials.find(x => x.id === id);
    if (!c) return null;
    const measurementPoints = Object.entries(c.evidence ?? {}).map(([lane, gauge]) => {
      const g = this.facts.gauges.find(x => x.id === gauge);
      return {
        lane, gauge, unit: g?.unit ?? null, datum: g?.datum ?? null, level: g?.level ?? null, at: g?.at ?? null,
        usableNow: g ? this.#usable(g, lane, this.now) : false,
      };
    });
    const lanes = c.lanes.map(lane => ({ lane, openNow: this.laneOpenFor(lane, c.load) }));
    const basisUsableNow = measurementPoints.every(m => m.usableNow);
    const reasons = [];
    if (!basisUsableNow) reasons.push('当时测点基准已挪动，原依据失效');
    for (const l of lanes) if (!l.openNow) reasons.push(`车道 ${l.lane} 当前不允许 ${c.load} 进入`);
    return {
      id: c.id, kind: c.kind, external: !!c.external, lanes, load: c.load, issuedAt: c.at,
      measurementPoints, basisUsableNow, nextEntryAllowed: lanes.every(l => l.openNow), reasons,
    };
  }

  // 办理状态全量回查：各车道态势、凭据、复压案、撤栏请求与事件流。
  status() {
    const lanes = {};
    for (const lane of this.#knownLanes()) {
      const state = this.laneState(lane);
      const verification = {};
      for (const load of Object.keys(this.loadRank)) verification[load] = this.verification(lane, load).status;
      const openFor = Object.keys(this.loadRank).filter(load => this.laneOpenFor(lane, load));
      const accepted = this.acceptances.some(a => a.lane === lane);
      let posture;
      if (state.closed) posture = '封闭';
      else if (openFor.length) posture = '开放';
      else if (state.stale) posture = '依据失效待重新开放';
      else if (state.lifted) posture = '已撤限';
      else if (accepted) posture = '已交接待撤限';
      else posture = '限制中';
      lanes[lane] = {
        zones: this.#zones(lane), posture, closed: state.closed, restrictionLifted: state.lifted,
        accepted, verification, openFor,
        credentials: this.credentials.filter(c => (c.lanes ?? []).includes(lane)).map(c => c.id),
        recompactions: this.recompactions.filter(c => c.lane === lane).map(c => ({ id: c.id, load: c.load, status: c.status })),
      };
    }
    return {
      id: this.id, now: this.now, lanes,
      credentials: this.credentials.map(c => this.credentialView(c.id)),
      recompactions: this.recompactions.map(c => ({ ...c })),
      barrierRequests: this.facts.traffic
        .filter(t => t.kind === 'remove-request')
        .map(t => ({ id: t.id, lanes: t.lanesOpen, confirmed: this.barrierConfirmations.some(c => c.request === t.id) })),
      events: this.events.map(e => ({ ...e })),
    };
  }
}
