import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BackfillProject } from '../src/office.mjs';

const inputsFile = fileURLToPath(new URL('../inputs.json', import.meta.url));
const siteProgram = fileURLToPath(new URL('../tools/local-site.mjs', import.meta.url));
const officeProgram = fileURLToPath(new URL('../tools/backfill-office.mjs', import.meta.url));
const data = JSON.parse(await readFile(inputsFile, 'utf8'));

test('旧测头基准挪动后读数失效，新仪不受路锥影响', () => {
  const p = new BackfillProject('t1', data);
  // 路锥基准 A 于时刻 9 挪动后，L1 旧读数（含挪动后测的 s3）都不能说明区段稳定
  assert.equal(p.verification('L1', 'light').status, 'unverified');
  // 新仪 s2 用固定基准，不受 x1 影响，但合成位移超限
  const v2 = p.verification('L2', 'heavy');
  assert.equal(v2.status, 'exceeded');
  assert.equal(v2.reading, 's2');
  // 已领走的凭据 ro1：当时测点 s1、加载范围 light、当前不允许下一次进入
  const view = p.credentialView('ro1');
  assert.equal(view.load, 'light');
  assert.deepEqual(view.measurementPoints.map(m => m.gauge), ['s1']);
  assert.equal(view.basisUsableNow, false);
  assert.equal(view.nextEntryAllowed, false);
  // 调度：L2 需第二次排检；隔离 D1 未确认，当前无可通行车队
  const d = p.dispatch();
  assert.ok(d.secondInspection.some(x => x.lane === 'L2' && x.load === 'heavy'));
  assert.deepEqual(d.fleets, []);
  const entry = p.entry({ from: 'north', lane: 'L1', load: 'light' });
  assert.equal(entry.allowed, false);
  assert.ok(entry.reasons.some(r => r.includes('隔离')));
});

test('复压曲线到达后第二次排检结案，撤栏须接收方确认', () => {
  const p = new BackfillProject('t2', data);
  // 未经见证交接的区段保持限制
  assert.throws(() => p.lift({ lane: 'L2' }), /未经见证交接的区段保持限制/);
  p.applyRecompaction({ lane: 'L2', load: 'heavy' });
  assert.ok(p.dispatch().secondInspection.some(x => x.lane === 'L2'));
  // 新仪复压曲线合格，复压案结案（第二次排检完成）
  p.updateInstruments([{ id: 'n1', unit: 'new', datum: 'B', lanes: ['L2'], load: 'heavy', level: [1, 3], at: 14 }]);
  assert.equal(p.recompactions[0].status, 'passed');
  assert.ok(!p.dispatch().secondInspection.some(x => x.lane === 'L2'));
  p.receive({ lane: 'L2', load: 'heavy', by: '接收岗甲' });
  p.issue({ lanes: ['L2'], load: 'heavy' });
  // 撤栏请求未获接收方确认，不能当作现场已开放
  assert.throws(() => p.lift({ lane: 'L2' }), /撤栏请求未获接收方确认/);
  p.confirmBarrier({ requestId: 'ro2', by: '接收岗甲' });
  p.lift({ lane: 'L2' });
  // 隔离 D1 仍 awaiting：来车方向接入不可用，不能办理绕行
  let d = p.entry({ from: 'north', lane: 'L2', load: 'heavy' });
  assert.equal(d.allowed, false);
  assert.ok(d.reasons.some(r => r.includes('隔离')));
  p.updateDividers([{ id: 'D1', kind: 'divider-checked', at: 15 }]);
  assert.equal(p.entry({ from: 'north', lane: 'L2', load: 'heavy' }).allowed, true);
  // 高等级凭据覆盖低荷载来车
  assert.equal(p.entry({ from: 'north', lane: 'L2', load: 'light' }).allowed, true);
});

test('高载荷车不得借改版标签使用未测过的等级', () => {
  const p = new BackfillProject('t3', data);
  // L1 只测过低荷载，重车无依据
  assert.throws(() => p.receive({ lane: 'L1', load: 'heavy' }), /稳定依据不足/);
  assert.throws(() => p.issue({ lanes: ['L1'], load: 'heavy' }), /不能签发/);
  assert.equal(p.entry({ from: 'north', lane: 'L1', load: 'heavy' }).allowed, false);
  // 从未测过的载荷等级直接拒收
  assert.throws(
    () => p.updateInstruments([{ id: 'x9', unit: 'new', datum: 'F', lanes: ['L1'], load: 'medium', level: [0, 1], at: 20 }]),
    /未知载荷等级/,
  );
});

test('基准挪动后重新开放需新仪见证，旧凭据测点留档可查', () => {
  const p = new BackfillProject('t4', data);
  // 挪动后旧测头高差再小也不作数
  const posted = p.updateInstruments([{ id: 's9', unit: 'old', datum: 'A', lanes: ['L1'], load: 'light', level: [0, 1], at: 16 }]);
  assert.equal(posted.readings[0].usable, false);
  assert.equal(p.verification('L1', 'light').status, 'unverified');
  assert.throws(() => p.receive({ lane: 'L1', load: 'light' }), /稳定依据不足/);
  // 新仪固定基准复测合格，重新交接后再次开放
  p.updateInstruments([{ id: 'n2', unit: 'new', datum: 'A-fixed', lanes: ['L1'], load: 'light', level: [0, 2], at: 17 }]);
  p.receive({ lane: 'L1', load: 'light' });
  const cred = p.reopen({ lane: 'L1', load: 'light' });
  assert.equal(cred.kind, 'reopened');
  p.updateDividers([{ id: 'D1', kind: 'divider-checked', at: 18 }]);
  assert.equal(p.entry({ from: 'north', lane: 'L1', load: 'light' }).allowed, true);
  // 重车仍不得进入只验证过低荷载的区段
  assert.equal(p.entry({ from: 'north', lane: 'L1', load: 'heavy' }).allowed, false);
  // 旧凭据 ro1：当时测点失效留档，区段已按新仪重新开放
  const view = p.credentialView('ro1');
  assert.equal(view.basisUsableNow, false);
  assert.equal(view.nextEntryAllowed, true);
  assert.ok(p.status().events.some(e => e.kind === 'reopened'));
});

test('后补基准变更只影响相邻车道，已实办交接的区段依据保留', () => {
  const streams = {
    patches: [
      { id: 'P1', lanes: ['L1'], datum: 'A' },
      { id: 'P2', lanes: ['L2'], datum: 'B' },
    ],
    gauges: [
      { id: 'g1', unit: 'old', datum: 'A', lanes: ['L1'], load: 'light', level: [0, 1], at: 1 },
      { id: 'g2', unit: 'new', datum: 'B', lanes: ['L2'], load: 'light', level: [0, 1], at: 1 },
    ],
    references: [],
    limits: [{ load: 'light', max: 2 }],
    traffic: [],
    approaches: [
      { from: 'north', to: 'L1', needsDivider: 'D1' },
      { from: 'north', to: 'L2', needsDivider: 'D2' },
    ],
    dividers: [
      { id: 'D1', kind: 'divider-checked', at: 0 },
      { id: 'D2', kind: 'divider-checked', at: 0 },
    ],
  };
  const p = new BackfillProject('t5', streams);
  p.receive({ lane: 'L1', load: 'light' });
  p.receive({ lane: 'L2', load: 'light' });
  p.issue({ lanes: ['L1', 'L2'], load: 'light' });
  p.lift({ lane: 'L1' });
  p.lift({ lane: 'L2' });
  assert.equal(p.entry({ from: 'north', lane: 'L1', load: 'light' }).allowed, true);
  // 后补的基准变更只影响 L1：L1 旧测头依据失效，L2 已实办交接保留
  const report = p.registerReferences([{ id: 'x9', datum: 'A', kind: 'moved', at: 5, affected: ['L1'] }]);
  assert.deepEqual(report.impact, [{ lane: 'L1', load: 'light', from: 'verified', to: 'unverified' }]);
  assert.equal(p.entry({ from: 'north', lane: 'L1', load: 'light' }).allowed, false);
  assert.equal(p.entry({ from: 'north', lane: 'L2', load: 'light' }).allowed, true);
  const view = p.credentialView('OC-1');
  assert.equal(view.basisUsableNow, false);
  assert.equal(view.nextEntryAllowed, false);
  // L1 经新仪复测、重新交接后再次开放
  p.updateInstruments([{ id: 'n9', unit: 'new', datum: 'A2', lanes: ['L1'], load: 'light', level: [0, 1], at: 6 }]);
  p.receive({ lane: 'L1', load: 'light' });
  p.reopen({ lane: 'L1', load: 'light' });
  assert.equal(p.entry({ from: 'north', lane: 'L1', load: 'light' }).allowed, true);
});

async function start(program, args) {
  const child = spawn(process.execPath, [program, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const lines = [];
  createInterface({ input: child.stdout }).on('line', line => lines.push(line));
  const deadline = Date.now() + 5000;
  while (!lines.length) {
    if (Date.now() > deadline) throw new Error('进程未输出端口');
    await new Promise(r => setTimeout(r, 20));
  }
  return { child, exit, lines, base: 'http://127.0.0.1:' + JSON.parse(lines.shift()).port };
}

async function waitLine(lines, timeout = 5000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (lines.length) return lines.shift();
    if (Date.now() > deadline) throw new Error('等待输出行超时');
    await new Promise(r => setTimeout(r, 20));
  }
}

test('办理窗口经来件协议新建工程，办理签发、撤限与再次开放并可回查', { timeout: 30000 }, async t => {
  const site = await start(siteProgram, [inputsFile]);
  const office = await start(officeProgram, [site.base, '0']);
  t.after(async () => {
    office.child.kill();
    site.child.kill();
    await Promise.all([office.exit, site.exit]);
  });
  const post = obj => ({ method: 'POST', body: JSON.stringify(obj) });
  const call = async (path, options = {}) => {
    const response = await fetch(office.base + path, {
      headers: { connection: 'close', 'content-type': 'application/json' },
      signal: AbortSignal.timeout(5000),
      ...options,
    });
    return { status: response.status, body: await response.json() };
  };

  // 以仓库本地来件协议新建回填工程
  const created = await call('/projects', post({ id: 'proj-1' }));
  assert.equal(created.status, 201);
  assert.equal(created.body.lanes.L1.posture, '依据失效待重新开放');
  assert.equal(created.body.lanes.L2.posture, '限制中');
  assert.equal(created.body.lanes.L3.posture, '封闭');
  const received = JSON.parse(await waitLine(site.lines));
  assert.equal(received.received.id, 'proj-1');
  assert.equal(received.received.payload.type, 'backfill-project');

  // 调度：L2 超限需第二次排检，当前无可通行车队
  const dispatch0 = (await call('/projects/proj-1/dispatch')).body;
  assert.ok(dispatch0.secondInspection.some(x => x.lane === 'L2' && x.load === 'heavy'));
  assert.deepEqual(dispatch0.fleets, []);

  // 凭据核查：ro1 当时测点 s1、加载范围 light、当前不允许下一次进入
  const ro1 = (await call('/projects/proj-1/credentials/ro1')).body;
  assert.equal(ro1.measurementPoints[0].gauge, 's1');
  assert.equal(ro1.load, 'light');
  assert.equal(ro1.basisUsableNow, false);
  assert.equal(ro1.nextEntryAllowed, false);

  // 申请复压，新仪复压曲线到达后第二次排检结案
  assert.equal((await call('/projects/proj-1/recompaction', post({ lane: 'L2', load: 'heavy' }))).status, 200);
  const curve = await call('/projects/proj-1/instruments', post({
    readings: [{ id: 'n1', unit: 'new', datum: 'B', lanes: ['L2'], load: 'heavy', level: [1, 3], at: 14 }],
  }));
  assert.equal(curve.body.recompactions[0].status, 'passed');

  // 分车道接收、签发；撤栏请求未确认前撤限被拒，确认后放行
  assert.equal((await call('/projects/proj-1/receive', post({ lane: 'L2', load: 'heavy', by: '接收岗甲' }))).status, 200);
  const issued = await call('/projects/proj-1/issue', post({ lanes: ['L2'], load: 'heavy' }));
  assert.equal(issued.status, 200);
  const blocked = await call('/projects/proj-1/lift', post({ lane: 'L2' }));
  assert.equal(blocked.status, 409);
  assert.ok(blocked.body.error.includes('撤栏请求未获接收方确认'));
  assert.equal((await call('/projects/proj-1/barrier-confirm', post({ requestId: 'ro2', by: '接收岗甲' }))).status, 200);
  assert.equal((await call('/projects/proj-1/lift', post({ lane: 'L2' }))).status, 200);

  // 隔离未确认不能绕行；确认后来车方向可进入，低荷载车同样可进入
  assert.equal((await call('/projects/proj-1/entry?from=north&lane=L2&load=heavy')).body.allowed, false);
  assert.equal((await call('/projects/proj-1/dividers', post({ dividers: [{ id: 'D1', kind: 'divider-checked', at: 15 }] }))).status, 200);
  assert.equal((await call('/projects/proj-1/entry?from=north&lane=L2&load=heavy')).body.allowed, true);
  assert.equal((await call('/projects/proj-1/entry?from=north&lane=L2&load=light')).body.allowed, true);

  // 重车不得借改版标签进入只测过低荷载的 L1
  assert.equal((await call('/projects/proj-1/entry?from=north&lane=L1&load=heavy')).body.allowed, false);
  assert.equal((await call('/projects/proj-1/issue', post({ lanes: ['L1'], load: 'heavy' }))).status, 409);

  // L1 重新开放：挪动后旧测头读数不作数，新仪复测、重新交接后再次开放
  const stale = await call('/projects/proj-1/instruments', post({
    readings: [{ id: 's9', unit: 'old', datum: 'A', lanes: ['L1'], load: 'light', level: [0, 1], at: 16 }],
  }));
  assert.equal(stale.body.readings[0].usable, false);
  assert.equal((await call('/projects/proj-1/receive', post({ lane: 'L1', load: 'light' }))).status, 409);
  await call('/projects/proj-1/instruments', post({
    readings: [{ id: 'n2', unit: 'new', datum: 'A-fixed', lanes: ['L1'], load: 'light', level: [0, 2], at: 17 }],
  }));
  assert.equal((await call('/projects/proj-1/receive', post({ lane: 'L1', load: 'light' }))).status, 200);
  const reopened = await call('/projects/proj-1/reopen', post({ lane: 'L1', load: 'light' }));
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.kind, 'reopened');
  assert.equal((await call('/projects/proj-1/entry?from=north&lane=L1&load=light')).body.allowed, true);

  // 后补基准变更只影响相邻车道：L2 已实办交接保留，未见证的 L3 保持限制
  const late = await call('/projects/proj-1/references', post({
    references: [{ id: 'x2', datum: 'B', kind: 'moved', at: 18, affected: ['L1'] }],
  }));
  assert.equal(late.status, 200);
  assert.deepEqual(late.body.impact, []);
  assert.equal((await call('/projects/proj-1/entry?from=north&lane=L2&load=heavy')).body.allowed, true);
  assert.equal((await call('/projects/proj-1/lift', post({ lane: 'L3' }))).status, 409);

  // 回查：签发、撤限、再次开放均在事件流；调度恢复通行
  const status = (await call('/projects/proj-1/status')).body;
  for (const kind of ['issued', 'lifted', 'reopened']) {
    assert.ok(status.events.some(e => e.kind === kind), `缺少 ${kind} 事件`);
  }
  const dispatch1 = (await call('/projects/proj-1/dispatch')).body;
  assert.equal(dispatch1.secondInspection.length, 0);
  assert.ok(dispatch1.fleets.some(f => f.load === 'heavy' && f.entries.some(e => e.to === 'L2')));
  assert.ok(dispatch1.fleets.some(f => f.load === 'light' && f.entries.some(e => e.to === 'L1')));
});
