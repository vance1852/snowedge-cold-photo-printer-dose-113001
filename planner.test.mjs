import test from 'node:test';
import assert from 'node:assert/strict';
import { Station, loadStationFromFolder } from './station.mjs';
import {
  evaluateChoice,
  buildJobSchedule,
  planStation,
  orderOptions,
  planToEvents,
  assessResume,
} from './planner.mjs';

async function load() {
  const ctx = await loadStationFromFolder('fixtures');
  return ctx.station;
}

test('种子候选 1：P/0/coolFor=3 版式与纸幅可行，但余热+双深色排使冷却不足且最优仍超时', async () => {
  const station = await load();
  const ev = evaluateChoice(station, { printer: 'P', rotation: 0, coolFor: 3 }, 'D1');
  assert.equal(ev.valid, false);
  assert.equal(ev.asGiven.geometry.fit.fits, true);
  assert.deepEqual(ev.asGiven.paper.allocation, [4, 11]); // 接续 p11 的 [0,4)
  assert.equal(ev.asGiven.paper.ok, true);
  assert.equal(ev.asGiven.heat.initialHeat, 5);
  assert.equal(ev.asGiven.heat.bounded.feasible, false);
  assert.equal(ev.asGiven.heat.bounded.shortfall.strip, 1);
  assert.ok(ev.asGiven.reasons.some(r => r.includes('热量无法兑现')));
  // 无预算约束的最优方案需 6 tick 冷却 → t13 > due10
  assert.equal(ev.optimized.heat.requiredCool, 6);
  assert.equal(ev.optimized.timing.completionTick, 13);
  assert.equal(ev.optimized.timing.meetsDue, false);
});

test('种子候选 2：Q/90/coolFor=2 是可行重排，峰值 [5,6,7]、t9 完成满足 due10', async () => {
  const station = await load();
  const ev = evaluateChoice(station, { printer: 'Q', rotation: 90, coolFor: 2 }, 'D1');
  assert.equal(ev.valid, true, ev.asGiven.reasons.join('; '));
  const s = ev.asGiven;
  assert.deepEqual([s.geometry.transformed.width, s.geometry.transformed.height], [7, 6]);
  assert.equal(s.geometry.fit.fits, true);
  assert.deepEqual(s.paper.allocation, [0, 6]);
  assert.equal(s.heat.initialHeat, 0);
  assert.deepEqual(s.heat.peaks, [5, 6, 7]);
  assert.equal(s.timing.coolingTicks, 2);
  assert.equal(s.timing.completionTick, 9);
  assert.equal(s.timing.meetsDue, true);
  assert.equal(s.timing.slack, 1);
  // 冷却窗位置：第 2 排（index 1）之前
  const coolSteps = s.steps.filter(st => st.kind === 'cool');
  assert.equal(coolSteps.length, 1);
  assert.equal(coolSteps[0].beforeStrip, 1);
  assert.equal(coolSteps[0].startTick, 7);
  assert.equal(coolSteps[0].endTick, 9);
  // 时间轴交错：第 1 排在 t7，冷却后第 2/3 排在 t9
  const prints = s.steps.filter(st => st.kind === 'print-strip');
  assert.equal(prints[0].tick, 7);
  assert.equal(prints[1].tick, 9);
  assert.equal(prints[2].tick, 9);
});

test('D1 直接旋转 0 上 Q 会因裁边失败（底部编号被裁），规划器不会选它', async () => {
  const station = await load();
  const bad = buildJobSchedule({ station, orderId: 'D1', deviceId: 'Q', rotation: 0 });
  assert.equal(bad.ok, false);
  assert.ok(bad.reasons.some(r => r.includes('底部编号') && r.includes('裁掉')), bad.reasons.join('; '));
  const rotated = buildJobSchedule({ station, orderId: 'D1', deviceId: 'Q', rotation: 90 });
  assert.equal(rotated.geometry.fit.fits, true);
});

test('D2 交 P：残余热量 5 下 1 tick 冷却使峰值 [7,9,10]，t8 恰好满足 due8', async () => {
  const station = await load();
  const s = buildJobSchedule({ station, orderId: 'D2', deviceId: 'P', rotation: 0 });
  assert.equal(s.ok, true, s.reasons.join('; '));
  assert.deepEqual(s.heat.peaks, [7, 9, 10]);
  assert.equal(s.timing.coolingTicks, 1);
  assert.equal(s.timing.completionTick, 8);
  assert.equal(s.timing.meetsDue, true);
  assert.deepEqual(s.paper.allocation, [4, 10]);
});

test('全局搜索推荐并行方案 D2→P(t8) 与 D1→Q/90(t9)，所有硬约束同时成立', async () => {
  const station = await load();
  const plan = planStation(station);
  assert.ok(plan.recommended, '应存在可行排程');
  assert.equal(plan.recommended.ok, true);
  const byOrder = Object.fromEntries(plan.recommended.jobs.map(j => [j.orderId, j]));
  assert.equal(byOrder.D2.device, 'P');
  assert.equal(byOrder.D2.rotation, 0);
  assert.equal(byOrder.D2.timing.completionTick, 8);
  assert.equal(byOrder.D1.device, 'Q');
  assert.equal(byOrder.D1.rotation, 90);
  assert.equal(byOrder.D1.timing.completionTick, 9);

  for (const j of plan.recommended.jobs) {
    // 版式范围
    assert.equal(j.geometry.fit.fits, true);
    // 剩余纸幅
    assert.ok(j.paper.allocation[1] <= j.paper.capacity);
    assert.equal(j.paper.ok, true);
    // 热量兑现：每个峰值不超过热限
    assert.ok(j.heat.peaks.every(p => p <= j.heat.limit + 1e-9));
    // 最迟取片
    assert.equal(j.timing.meetsDue, true);
    // 步骤含完整的 feed 与 cut-readback 证据门
    assert.ok(j.steps.some(st => st.kind === 'feed'));
    assert.ok(j.steps.some(st => st.kind === 'cut-readback'));
  }
  // 种子评估与全局推荐一致地识别 Q 候选为唯一可行种子
  const seedValid = plan.seededEvaluations.filter(e => e.valid).map(e => `${e.choice.printer}:${e.choice.rotation}`);
  assert.deepEqual(seedValid, ['Q:90']);
});

test('同一设备串行两单会恶化热量/时间，搜索能区分并行最优（Q 不适合连做 D1+D2）', async () => {
  const station = await load();
  // D2 先占 Q、D1 再上 Q：D1 需更多冷却且超 due
  const d2q = buildJobSchedule({ station, orderId: 'D2', deviceId: 'Q', rotation: 0 });
  assert.equal(d2q.ok, true);
  const d1qAfter = buildJobSchedule({
    station, orderId: 'D1', deviceId: 'Q', rotation: 90,
    startTick: d2q.timing.completionTick,
    startHeat: d2q.heat.finalHeat,
    stockOffset: d2q.paper.allocation[1],
  });
  assert.equal(d1qAfter.timing.meetsDue, false);
  assert.ok(d1qAfter.timing.completionTick > 10);
});

test('orderOptions 为每单枚举设备×朝向并把可行项排在前面', async () => {
  const station = await load();
  const d1opts = orderOptions(station, 'D1');
  const q90 = d1opts.find(o => o.device === 'Q' && o.rotation === 90);
  const q0 = d1opts.find(o => o.device === 'Q' && o.rotation === 0);
  assert.equal(q90.ok, true);
  assert.equal(q0.ok, false); // 裁边
  const d2opts = orderOptions(station, 'D2');
  assert.ok(d2opts.every(o => o.rotation === 0)); // rotate=false 只有 0°
});

test('planToEvents 生成带 rotation 的 queue/feed/cut 三件套，可被 Station 归并', async () => {
  const station = await load();
  const plan = planStation(station);
  const d1q = plan.recommended.jobs.find(j => j.orderId === 'D1' && j.device === 'Q');
  const events = planToEvents(d1q, { jobId: 'evt-check' });
  assert.equal(events.length, 3);
  assert.deepEqual(events.map(e => e.kind), ['queue', 'feed', 'cut']);
  assert.equal(events[0].rotation, 90);
  assert.deepEqual(events[1].rows, [0, 6]);
  assert.equal(events[1].heat, 7);
  assert.equal(events[2].received, 9);
  const before = station.jobs.size;
  for (const e of events) station.ingest(e);
  assert.ok(station.jobs.has('evt-check'));
  assert.equal(station.jobs.size, before + 1);
});

test('now 可覆盖：更晚决策时钟下 P 余热进一步衰减；P 的 coolFor=3 热量刚好够但完成 t13 仍错过 due10', async () => {
  const ctx = await loadStationFromFolder('fixtures', { now: 10 });
  const p = ctx.station.deviceState('P');
  assert.equal(p.residualHeat, 9 - 1 * (10 - 3)); // =2
  const evP = evaluateChoice(ctx.station, { printer: 'P', rotation: 0, coolFor: 3 }, 'D1');
  // 初始 2 + 序列 [5,5,1]：最优冷却共 3 tick（2+1），coolFor=3 热量上恰好兑现
  assert.equal(evP.optimized.heat.requiredCool, 3);
  assert.equal(evP.asGiven.heat.bounded.feasible, true);
  assert.equal(evP.asGiven.timing.completionTick, 13);
  assert.equal(evP.valid, false); // 但 t13 > due=10
  assert.ok(evP.asGiven.reasons.some(r => r.includes('最迟取片')));
});

test('续印决策：夹具 p11 已裁切 → 不可续印，必须作废并另出完整版本', async () => {
  const station = await load();
  const resume = assessResume(station, 'D1', 'p11');
  assert.equal(resume.canResume, false);
  assert.equal(resume.decision, 'void-and-reprint');
  assert.ok(resume.reasons[0].includes('裁切'));
});

test('续印决策：合成场景中未裁切的前缀纸段可在纸幅/热量/due 内续印缺段', () => {
  const station = new Station({
    printers: {
      R: { printable: [4, 8], paper: 20, heatLimit: 20, decay: 1 },
    },
    orders: {
      O: {
        size: [4, 8],
        mark: [[0, 7], [2, 8]], // 底边编号行
        rotate: false,
        stripsHeat: [2, 2],
        onePiece: true,
        due: 20,
      },
    },
    choices: [],
    events: [
      { device: 'R', kind: 'queue', order: 'O', cycle: 1, job: 'j1', at: 1 },
      { device: 'R', kind: 'feed', order: 'O', cycle: 1, job: 'j1', stock: [0, 4], rows: [0, 4], heat: 4, at: 2 },
      // 注意：没有 cut / restart —— 纸段仍在机内
    ],
  });
  const resume = assessResume(station, 'O', 'j1');
  assert.equal(resume.canResume, true, resume.reasons.join('; '));
  assert.equal(resume.decision, 'resume-missing-rows');
  assert.deepEqual(resume.missing, [4, 8]);
  assert.deepEqual(resume.continuation.stock, [4, 8]);
  assert.equal(resume.continuation.meetsDue, true);
});

test('续印决策：缺段所需纸幅超出剩余纸长时改走作废重印', () => {
  const station = new Station({
    printers: {
      R: { printable: [4, 8], paper: 6, heatLimit: 20, decay: 1 },
    },
    orders: {
      O: { size: [4, 8], mark: [[0, 7], [2, 8]], rotate: false, stripsHeat: [2, 2], due: 20 },
    },
    choices: [],
    events: [
      { device: 'R', kind: 'queue', order: 'O', job: 'j1', at: 1 },
      { device: 'R', kind: 'feed', order: 'O', job: 'j1', stock: [0, 4], rows: [0, 4], heat: 4, at: 2 },
    ],
  });
  const resume = assessResume(station, 'O', 'j1');
  assert.equal(resume.canResume, false);
  assert.equal(resume.decision, 'void-and-reprint');
  assert.ok(resume.reasons.some(r => r.includes('纸幅不足')));
});
