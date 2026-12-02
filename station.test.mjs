import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Station, loadStationFromFolder } from './station.mjs';
import { planStation, planToEvents } from './planner.mjs';

test('完整装载：manifest 核验 + wire 回环接入 + 双通道一致，决策时钟为 7', async () => {
  const ctx = await loadStationFromFolder('fixtures');
  assert.equal(ctx.station.now, 7);
  assert.equal(ctx.wire.events.length, 6);
  assert.equal(ctx.wire.replay.length, 2);
  assert.equal(ctx.records.orders.D1.mark[1][1], 7);
});

test('交换目录迁移后 loadStationFromFolder 仍可按目录装载并完成回环', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workshop-station-'));
  try {
    await cp('fixtures', dir, { recursive: true });
    const ctx = await loadStationFromFolder(dir);
    assert.equal(ctx.station.now, 7);
    assert.deepEqual(ctx.station.reconciliation.claimableWorks, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('设备实际状态：P 余热 5、纸幅台账 14/已耗4/剩10、下一段起点4；Q 校色回读外框 [7,6]、余热0', async () => {
  const { station } = await loadStationFromFolder('fixtures');
  const p = station.deviceState('P');
  assert.equal(p.residualHeat, 5); // 9@t3 经 4 tick × decay1
  assert.equal(p.paperCapacity, 14);
  assert.equal(p.paperUsed, 4);
  assert.equal(p.paperRemaining, 10);
  assert.equal(p.nextStockOffset, 4);
  assert.deepEqual(p.consumedIntervals, [[0, 4]]);
  assert.equal(p.lastRestartAt, 6); // 重启不重置余热，只记录

  const q = station.deviceState('Q');
  assert.deepEqual(q.printable, [7, 6]); // cal-strip@5 回读
  assert.equal(q.calibrated, true);
  assert.equal(q.calibration.at, 5);
  assert.equal(q.residualHeat, 0);
  assert.equal(q.paperUsed, 0);
  assert.equal(q.nextStockOffset, 0);
});

test('D1/p11 对账：只印前四行且已裁切 → 标记与版面均未覆盖，纸段退废、无承运作品', async () => {
  const { station } = await loadStationFromFolder('fixtures');
  const d1 = station.reconciliation.orders.D1;
  assert.equal(d1.lifecycle, 'salvage-needed');
  assert.equal(d1.nextRoute, 'void-segment-and-new-complete-version');
  assert.equal(d1.claimable.length, 0);
  assert.equal(d1.jobs.length, 1);

  const job = d1.jobs[0];
  assert.equal(job.job, 'p11');
  assert.equal(job.status, 'partial-cut');
  assert.equal(job.route, 'void-and-reprint');
  assert.equal(job.cancelAt, 4); // cancel-ack 保留在台账
  assert.equal(job.coverage.layoutComplete, false);
  assert.equal(job.coverage.markCovered, false);
  assert.deepEqual(job.coverage.observedRows, [[0, 4]]);
  assert.deepEqual(job.coverage.markRows, [6, 7]);

  const seg = station.consumedSegments()[0];
  assert.equal(seg.verdict.status, 'void-waste');
  assert.ok(seg.verdict.reason.includes('标记区'));

  const actions = station.reconciliation.stationActions;
  assert.ok(actions.some(a => a.kind === 'scrap-void-paper-segment' && a.job === 'p11' && a.segment === 'p11-feed1'));
});

test('取消后机器仍送纸/裁切：已占纸段与历史热量继续保留，不因 cancel-ack 消失', async () => {
  const { station } = await loadStationFromFolder('fixtures');
  assert.equal(station.devices.P.segments.length, 1);
  assert.equal(station.devices.P.segments[0].stock[1], 4);
  assert.equal(station.devices.P.heatObservations.length, 1);
  assert.equal(station.devices.P.cancels.length, 1);
  assert.equal(station.devices.P.cuts.length, 1);
  // 余热推算仍以实见 heat=9 为起点，而非被重启/取消清零
  assert.equal(station.deviceState('P', 7).residualHeat, 5);
  assert.equal(station.deviceState('P', 3).residualHeat, 9);
});

test('D2 尚无收件事件，状态为 awaiting-queue 且无纸段', async () => {
  const { station } = await loadStationFromFolder('fixtures');
  const d2 = station.reconciliation.orders.D2;
  assert.equal(d2.lifecycle, 'awaiting-queue');
  assert.equal(d2.jobs.length, 0);
  assert.equal(station.consumedSegments({ order: 'D2' }).length, 0);
});

test('端到端演练：推荐排程按 queue→feed→cut 逐步回灌，只有裁切覆盖证据齐全后才产生可领作品', async () => {
  const ctx = await loadStationFromFolder('fixtures');
  const station = ctx.station;
  const plan = planStation(station);
  const jobs = plan.recommended.jobs;
  const d1q = jobs.find(j => j.orderId === 'D1' && j.device === 'Q');
  const d2p = jobs.find(j => j.orderId === 'D2' && j.device === 'P');
  assert.ok(d1q && d2p);

  const d1Events = planToEvents(d1q, { jobId: 'd1q-demo', cycle: 4 });
  const d2Events = planToEvents(d2p, { jobId: 'd2p-demo', cycle: 4 });
  const [d1Queue, d1Feed, d1Cut] = d1Events;
  const [d2Queue, d2Feed, d2Cut] = d2Events;

  // 阶段一：只有下发指令（queue）——不能标完整交付
  station.ingest(d1Queue);
  station.ingest(d2Queue);
  station.refresh();
  assert.equal(station.claimableWorks().length, 0);
  assert.equal(station.reconciliation.orders.D1.jobs.some(j => j.job === 'd1q-demo'), true);
  assert.equal(station.reconciliation.orders.D1.jobs.find(j => j.job === 'd1q-demo').status, 'queued-no-feed');

  // 阶段二：实进纸但还没有裁切回读——纸段在机，仍不可领
  station.ingest(d1Feed);
  station.ingest(d2Feed);
  station.refresh();
  assert.equal(station.claimableWorks().length, 0);
  const d1NewJob = station.reconciliation.orders.D1.jobs.find(j => j.job === 'd1q-demo');
  assert.equal(d1NewJob.status, 'partial-in-machine');
  assert.equal(d1NewJob.coverage.layoutComplete, true);
  assert.equal(d1NewJob.coverage.markCovered, true); // 旋转 90° 后标记行 [0,3) 被 [0,6) 覆盖

  // 阶段三：裁切结果回读且 rows 覆盖所需版面 → 两单分别产生可领作品
  station.ingest(d1Cut);
  station.ingest(d2Cut);
  station.refresh();

  const d1Works = station.claimableWorks('D1');
  assert.equal(d1Works.length, 1); // p11 永远不合格，只有新完整版本可领
  assert.equal(d1Works[0].job, 'd1q-demo');
  assert.equal(d1Works[0].device, 'Q');
  assert.deepEqual(d1Works[0].rows, [[0, 6]]);

  const d2Works = station.claimableWorks('D2');
  assert.equal(d2Works.length, 1);
  assert.equal(d2Works[0].device, 'P');
  assert.deepEqual(d2Works[0].stock, [[4, 10]]); // 接续 p11 之后的纸幅台账

  // 原 p11 待领纸段仍保持作废/退废，已耗纸段合计 3 段且纸幅占用保留
  const allSegs = station.consumedSegments();
  assert.equal(allSegs.length, 3);
  const pSegs = station.consumedSegments({ device: 'P' });
  assert.deepEqual(pSegs.map(s => s.stock), [[0, 4], [4, 10]]);
  assert.equal(station.deviceState('P').paperUsed, 10);
  assert.equal(station.deviceState('Q').paperUsed, 6);
  assert.ok(station.reconciliation.orders.D1.jobs.find(j => j.job === 'p11').status === 'partial-cut');
});

test('直接用 records 构造 Station 也能对账（不依赖文件夹装载）', async () => {
  const records = JSON.parse(await readFile(new URL('./fixtures/records.json', import.meta.url), 'utf8'));
  const station = new Station({
    printers: records.printers,
    orders: records.orders,
    choices: records.choices,
    events: records.events,
  });
  assert.equal(station.now, 7);
  assert.equal(station.claimableWorks().length, 0);
});
