// 站房状态核：把 records.json 的业务记录与 wire 回环报文归并为事件溯源台账，
// 并按“实见证据”（feed 实进纸、cut 裁切结果、issued 实发、cal-strip 回读、
// cancel-ack、restart）对账订单与纸段。
//
// 不可违背的规则：
//   * queue / 打印指令只是意图；只有实际 feed + cut/issued 且纸段行范围覆盖
//     必需版面与不可裁标记区，订单才算可领作品；
//   * cancel-ack 不撤销已发生的实进纸与已占纸段，纸段台账继续保留；
//   * 已 cut 的不完整纸段不能续印成同一幅作品，只能退废/作废后另出完整版本；
//   * restart 不重置物理余热（heat.mjs 按实见 heat 衰减）。

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readInput } from './input.mjs';
import { collectWireOverLoopback, wireRecords } from './wire.mjs';
import { markRect, coversRows, mergeRanges, unionLength, rotateSize, rotateRect } from './geometry.mjs';
import { residualFromObservations } from './heat.mjs';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export class Station {
  /**
   * @param {object} init
   * @param {Record<string, any>} init.printers 打印机规格
   * @param {Record<string, any>} init.orders 订单
   * @param {Array} [init.choices] 候选重排方案（业务记录中的 choices）
   * @param {Array} [init.events] 业务事件（records.events）
   * @param {number} [init.now] 决策时钟；默认取所有事件 at/received 的最大值
   */
  constructor({ printers, orders, choices = [], events = [], now = null } = {}) {
    this.printers = clone(printers || {});
    this.orders = clone(orders || {});
    this.choices = clone(choices || []);
    this.events = [];

    this.devices = {};
    for (const [id, spec] of Object.entries(this.printers)) {
      this.devices[id] = {
        id,
        spec: clone(spec),
        calibration: null, // 最近一次 cal-strip 回读
        heatObservations: [], // { at, heat, job }
        segments: [], // 实耗纸段（feed）
        cuts: [], // 裁切实见
        issued: [], // 实发实见
        queues: [],
        cancels: [],
        restarts: [],
        other: [],
      };
    }

    this.jobs = new Map(); // jobId -> job ledger
    this.orderJobs = new Map(); // orderId -> Set<jobId>

    for (const ev of events) this.ingest(ev);

    this.now = now ?? this.#inferNow();
    this.reconciliation = this.reconcile();
  }

  #inferNow() {
    let t = 0;
    for (const ev of this.events) {
      if (Number.isFinite(ev.at)) t = Math.max(t, ev.at);
      if (Number.isFinite(ev.received)) t = Math.max(t, ev.received);
    }
    return t;
  }

  #device(id) {
    if (!this.devices[id]) {
      this.devices[id] = {
        id,
        spec: { printable: [0, 0], paper: 0, heatLimit: 0, decay: 0 },
        calibration: null,
        heatObservations: [],
        segments: [],
        cuts: [],
        issued: [],
        queues: [],
        cancels: [],
        restarts: [],
        other: [],
      };
      this.printers[id] = this.devices[id].spec;
    }
    return this.devices[id];
  }

  #job(rec) {
    const jobId = rec.job ?? `${rec.device ?? '?'}:${rec.order ?? '?'}:${rec.kind}`;
    if (!this.jobs.has(jobId)) {
      this.jobs.set(jobId, {
        job: jobId,
        order: rec.order ?? null,
        device: rec.device ?? null,
        cycle: rec.cycle ?? null,
        rotation: Number.isFinite(rec.rotation) ? rec.rotation : 0,
        queuedAt: null,
        cancelAt: null,
        segments: [],
        cuts: [],
        issued: [],
      });
    }
    const job = this.jobs.get(jobId);
    if (rec.order && !job.order) job.order = rec.order;
    if (rec.device && !job.device) job.device = rec.device;
    if (Number.isFinite(rec.cycle)) job.cycle = rec.cycle;
    if (Number.isFinite(rec.rotation)) job.rotation = rec.rotation;
    if (job.order) {
      if (!this.orderJobs.has(job.order)) this.orderJobs.set(job.order, new Set());
      this.orderJobs.get(job.order).add(jobId);
    }
    return job;
  }

  /** 归并一条事件（records 中的裸 record 或 wire envelope.record 均可）。 */
  ingest(record) {
    const rec = record?.record && record.channel ? record.record : record;
    if (!rec || typeof rec !== 'object') throw new TypeError('无法归并空事件');
    this.events.push(clone(rec));
    const dev = rec.device ? this.#device(rec.device) : null;
    const job = rec.job ? this.#job(rec) : null;

    switch (rec.kind) {
      case 'queue':
        dev?.queues.push(clone(rec));
        if (job) {
          job.queuedAt = rec.at ?? job.queuedAt;
          job.device = rec.device ?? job.device;
        }
        break;
      case 'feed': {
        const seq = dev ? dev.segments.length + 1 : 1;
        const segment = {
          id: `${rec.job ?? 'job'}-feed${seq}`,
          job: rec.job ?? null,
          order: rec.order ?? null,
          device: rec.device ?? null,
          kind: 'feed',
          stock: clone(rec.stock ?? rec.rows ?? [0, 0]),
          rows: clone(rec.rows ?? rec.stock ?? [0, 0]),
          cols: rec.cols ? clone(rec.cols) : null,
          heat: rec.heat ?? null,
          at: rec.at ?? null,
          seq,
        };
        dev?.segments.push(segment);
        if (job) job.segments.push(segment);
        if (Number.isFinite(rec.heat) && Number.isFinite(rec.at)) {
          dev?.heatObservations.push({ at: rec.at, heat: rec.heat, job: rec.job ?? null });
        }
        break;
      }
      case 'cancel-ack':
      case 'cancel':
        dev?.cancels.push(clone(rec));
        if (job) job.cancelAt = rec.at ?? job.cancelAt;
        break;
      case 'cal-strip':
        // 校色条回读：以实见 printable 作为设备当前有效外框（低温起机热档/版式核对）。
        dev.calibration = {
          at: rec.at ?? null,
          cycle: rec.cycle ?? null,
          printable: clone(rec.printable ?? dev.spec.printable),
          heatLimit: rec.heatLimit ?? null,
          decay: rec.decay ?? null,
          raw: clone(rec),
        };
        break;
      case 'cut':
        dev?.cuts.push(clone(rec));
        if (job) job.cuts.push(clone(rec));
        break;
      case 'issued':
        dev?.issued.push(clone(rec));
        if (job) job.issued.push(clone(rec));
        break;
      case 'restart':
        dev?.restarts.push({ at: rec.at ?? null, cycle: rec.cycle ?? null, raw: clone(rec) });
        // 注意：刻意不重置 heatObservations —— 物理余热跨重启保留。
        break;
      default:
        dev?.other.push(clone(rec));
    }
    return this;
  }

  ingestAll(records) {
    for (const r of records) this.ingest(r);
    this.now = this.#inferNow();
    return this.refresh();
  }

  /** 事件增量归并后重建对账快照（ingest 只更新台账，不自动重算）。 */
  refresh() {
    this.reconciliation = this.reconcile();
    return this.reconciliation;
  }

  /** 设备在 at 时刻的有效版式、纸幅台账与残余热量。 */
  deviceState(deviceId, at = this.now) {
    const dev = this.devices[deviceId];
    if (!dev) throw new Error(`未知设备 ${deviceId}`);
    const spec = dev.spec;
    const printable = dev.calibration?.printable ?? spec.printable;
    const heatLimit = dev.calibration?.heatLimit ?? spec.heatLimit;
    const decay = dev.calibration?.decay ?? spec.decay;
    const intervals = dev.segments.map(s => s.stock);
    const used = unionLength(intervals);
    const capacity = Number(spec.paper) || 0;
    const endPositions = intervals.map(r => Math.max(r[0], r[1]));
    const nextStockOffset = endPositions.length ? Math.max(...endPositions) : 0;
    const heat = residualFromObservations(dev.heatObservations, decay, at);
    return {
      id: deviceId,
      printable: clone(printable),
      specPrintable: clone(spec.printable),
      calibration: dev.calibration ? clone(dev.calibration) : null,
      calibrated: Boolean(dev.calibration),
      paperCapacity: capacity,
      paperUsed: used,
      paperRemaining: Math.max(0, capacity - used),
      consumedIntervals: mergeRanges(intervals),
      nextStockOffset,
      heatLimit,
      decay,
      heatAt: at,
      residualHeat: heat,
      heatObservations: clone(dev.heatObservations),
      restartCount: dev.restarts.length,
      lastRestartAt: dev.restarts.at ? Math.max(...dev.restarts.map(r => r.at ?? -Infinity)) : null,
    };
  }

  /** 全部实耗纸段（已占纸，取消/作废都不抹除），可按设备/订单过滤。 */
  consumedSegments(filter = {}) {
    const out = [];
    for (const dev of Object.values(this.devices)) {
      for (const seg of dev.segments) {
        if (filter.device && seg.device !== filter.device) continue;
        if (filter.order && seg.order !== filter.order) continue;
        const verdict = this.segmentVerdict(seg);
        out.push({ ...clone(seg), verdict });
      }
    }
    return out.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || String(a.id).localeCompare(String(b.id)));
  }

  /**
   * 计算某作业在“实际打印朝向”坐标系下必须覆盖的行范围。
   * 旋转素材后，纸段 rows 是设备进纸方向坐标，需要把订单原生标记区
   * 变换到打印朝向再比对（否则 Q 上旋转 90° 的完整版本会被误判缺底边）。
   */
  jobCoverageRequirements(order, job) {
    const rotation = job?.rotation ?? 0;
    const nativeMark = markRect(order.mark);
    const [, printedHeight] = rotateSize(order.size, rotation);
    const printedMark = rotateRect(nativeMark, order.size, rotation);
    return {
      rotation,
      requiredRows: [0, printedHeight],
      markRows: [printedMark.y0, printedMark.y1],
      printedHeight,
      printedMark,
    };
  }

  /** 单个纸段与其所属作业的对账结论。 */
  segmentVerdict(segment) {
    const job = segment.job ? this.jobs.get(segment.job) : null;
    const cut = job?.cuts?.find(c => !segment.rows || !c.rows ||
      (c.rows[0] === segment.rows[0] && c.rows[1] === segment.rows[1])) ?? job?.cuts?.[0] ?? null;
    const order = segment.order ? this.orders[segment.order] : null;
    if (!order) return { status: 'unlinked', detached: Boolean(cut) };
    const req = this.jobCoverageRequirements(order, job);
    const rowRanges = job ? job.segments.map(s => s.rows) : [segment.rows];
    const layoutComplete = coversRows(rowRanges, req.requiredRows[0], req.requiredRows[1]);
    const markCovered = coversRows(rowRanges, req.markRows[0], req.markRows[1]);
    if (layoutComplete && markCovered && (job?.cuts.length || job?.issued.length)) {
      return { status: 'complete', detached: Boolean(cut), cutAt: cut?.at ?? null };
    }
    if (cut) {
      return {
        status: 'void-waste',
        detached: true,
        cutAt: cut.at ?? null,
        reason: '裁切纸段未覆盖必需版面/标记区，不能作为该订单作品交付',
        layoutComplete,
        markCovered,
      };
    }
    return {
      status: 'partial-in-machine',
      detached: false,
      layoutComplete,
      markCovered,
      reason: '纸段仍在机内且内容不完整，可评估续印缺段',
    };
  }

  /** 对账：逐订单/作业判定实际纸段是否含所需版面，给出可领作品与处置路线。 */
  reconcile() {
    const orders = {};
    const claimableWorks = [];

    for (const [orderId, orderSpec] of Object.entries(this.orders)) {
      const jobIds = [...(this.orderJobs.get(orderId) ?? [])];
      // 事件里引用了该订单但 orderJobs 未登记的兜底（#job 已登记，这里通常齐全）。
      const jobReports = [];

      for (const jobId of jobIds) {
        const job = this.jobs.get(jobId);
        const req = this.jobCoverageRequirements(orderSpec, job);
        const rowRanges = job.segments.map(s => s.rows);
        const layoutComplete = coversRows(rowRanges, req.requiredRows[0], req.requiredRows[1]);
        const markCovered = coversRows(rowRanges, req.markRows[0], req.markRows[1]);
        const cutObserved = job.cuts.length > 0;
        const issuedObserved = job.issued.length > 0;
        const hasPhysicalOutput = job.segments.length > 0;

        let route;
        let status;
        if (hasPhysicalOutput && layoutComplete && markCovered && (cutObserved || issuedObserved)) {
          status = 'complete';
          route = 'claim';
          const work = {
            workId: job.job,
            order: orderId,
            job: job.job,
            device: job.device,
            status: 'claimable',
            onePiece: Boolean(orderSpec.onePiece),
            stock: mergeRanges(job.segments.map(s => s.stock)),
            rows: mergeRanges(rowRanges),
            segments: job.segments.map(s => s.id),
            evidence: {
              feedAt: job.segments.map(s => s.at).filter(Boolean),
              cutAt: job.cuts.map(c => c.at).filter(Boolean),
              cutReceived: job.cuts.map(c => c.received).filter(v => Number.isFinite(v)),
              issuedAt: job.issued.map(i => i.at).filter(Boolean),
            },
            due: orderSpec.due ?? null,
          };
          claimableWorks.push(work);
        } else if (hasPhysicalOutput && cutObserved) {
          status = 'partial-cut';
          // 已裁切离机的不完整纸段无法续印成同一幅；onePiece 订单尤其必须另出完整版本。
          route = 'void-and-reprint';
        } else if (hasPhysicalOutput) {
          status = 'partial-in-machine';
          route = 'resume-missing-rows';
        } else if (job.queuedAt != null) {
          status = 'queued-no-feed';
          route = 'await-feed';
        } else {
          status = 'awaiting-queue';
          route = 'schedule';
        }

        jobReports.push({
          job: job.job,
          device: job.device,
          cycle: job.cycle,
          rotation: job.rotation ?? 0,
          queuedAt: job.queuedAt,
          cancelAt: job.cancelAt,
          segmentCount: job.segments.length,
          segments: job.segments.map(s => ({
            id: s.id, stock: s.stock, rows: s.rows, heat: s.heat, at: s.at,
            verdict: this.segmentVerdict(s),
          })),
          cuts: clone(job.cuts),
          issued: clone(job.issued),
          coverage: {
            rotation: req.rotation,
            requiredRows: req.requiredRows,
            markRows: req.markRows,
            observedRows: mergeRanges(rowRanges),
            layoutComplete,
            markCovered,
            cutObserved,
            issuedObserved,
          },
          status,
          route,
        });
      }

      const hasVoidedSegment = jobReports.some(j => j.status === 'partial-cut');
      const hasClaimable = claimableWorks.some(w => w.order === orderId);
      orders[orderId] = {
        order: orderId,
        spec: clone(orderSpec),
        jobs: jobReports,
        claimable: claimableWorks.filter(w => w.order === orderId),
        hasVoidedSegment,
        lifecycle: jobReports.length === 0 ? 'awaiting-queue'
          : hasClaimable ? 'fulfillable'
            : hasVoidedSegment ? 'salvage-needed' : 'in-progress',
        nextRoute: hasClaimable ? 'claim-pickup'
          : hasVoidedSegment ? 'void-segment-and-new-complete-version'
            : jobReports.some(j => j.route === 'resume-missing-rows') ? 'resume-missing-rows'
              : jobReports.length === 0 ? 'schedule-new' : 'await-evidence',
        due: orderSpec.due ?? null,
      };
    }

    return {
      now: this.now,
      devices: Object.fromEntries(Object.keys(this.devices).map(id => [id, this.deviceState(id)])),
      orders,
      claimableWorks,
      consumedSegments: this.consumedSegments(),
      stationActions: this.#stationActions(orders),
    };
  }

  #stationActions(ordersReport) {
    const actions = [];
    for (const [orderId, report] of Object.entries(ordersReport)) {
      for (const job of report.jobs) {
        if (job.status === 'partial-cut') {
          for (const seg of job.segments) {
            if (seg.verdict.status === 'void-waste') {
              actions.push({
                kind: 'scrap-void-paper-segment',
                order: orderId,
                job: job.job,
                device: job.device,
                segment: seg.id,
                stock: seg.stock,
                rows: seg.rows,
                detail: '不完整且已裁切的纸段退废；原待领纸段作废，已耗纸幅保留台账',
              });
            }
          }
        }
      }
    }
    return actions;
  }

  /** 查询某订单当前可领作品（只认真实覆盖证据）。 */
  claimableWorks(orderId) {
    const works = this.reconciliation.claimableWorks;
    return orderId ? works.filter(w => w.order === orderId) : works;
  }
}

/**
 * 从资料目录装载完整联调上下文：
 *   1. input.readInput 校验 program.txt / records.json 原件 SHA-256；
 *   2. 读取 wire.json 并在回环 TCP 上按分片重放，用 NDJSON 分帧收报；
 *   3. 把 wire 实流记录与 records.events 逐条比对（双通道必须一致）；
 *   4. 构建 Station 并完成对账。
 */
export async function loadStationFromFolder(folder = 'fixtures', options = {}) {
  const { source, records } = await readInput(folder);
  const wireFixture = JSON.parse(await readFile(join(folder, 'wire.json'), 'utf8'));

  let wireReplay = null;
  let wireEvents = wireRecords(wireFixture);
  if (options.useLoopback !== false) {
    wireReplay = await collectWireOverLoopback(wireFixture);
    wireEvents = wireReplay.flatMap(s => s.envelopes.map(e => e.record));
  }

  const a = JSON.stringify(wireEvents);
  const b = JSON.stringify(records.events);
  if (a !== b) {
    throw new Error('wire 回环报文记录与 records.json events 不一致，拒绝在失真状态上联调');
  }

  const station = new Station({
    printers: records.printers,
    orders: records.orders,
    choices: records.choices ?? [],
    events: records.events,
    now: options.now ?? null,
  });

  return {
    station,
    records,
    source,
    wire: { fixture: wireFixture, replay: wireReplay, events: wireEvents },
  };
}
