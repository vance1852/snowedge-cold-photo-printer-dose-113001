// 重排规划：在“有效版式 + 剩余纸幅 + 打印头可兑现热量 + 最迟取片时间”
// 四重约束下，枚举 旋转素材 / 换机 / 冷却窗 / 延后（打印前等待） 的组合，
// 评估 records.choices 里的候选，并搜索两台设备上两张订单的全局排程。

import { transformOrder, fitPrintable, mergeRanges } from './geometry.mjs';
import { planCooling, decayHeat } from './heat.mjs';

/** 订单允许尝试的朝向（角度，顺时针）。 */
export function rotationOptions(order) {
  return order.rotate ? [0, 90, 180, 270] : [0];
}

/**
 * 为单个“订单 × 设备 × 朝向”构造完整作业排程（含冷却窗位置与热量峰值）。
 *
 * @param {object} args
 * @param {import('./station.mjs').Station} args.station
 * @param {string} args.orderId
 * @param {string} args.deviceId
 * @param {number} [args.rotation]
 * @param {number} [args.startTick] 开排时钟（默认 station.now）
 * @param {number} [args.startHeat] 开排时打印头热量（默认设备当前残余）
 * @param {number} [args.stockOffset] 纸幅分配起点（默认台账下一段起点）
 * @param {number} [args.coolBudget] 冷却 tick 上限（候选 coolFor；默认求最小冷却）
 * @returns {object} 排程与逐项可行性结论
 */
export function buildJobSchedule({
  station,
  orderId,
  deviceId,
  rotation = 0,
  startTick = station.now,
  startHeat = null,
  stockOffset = null,
  coolBudget = Infinity,
}) {
  const order = station.orders[orderId];
  if (!order) throw new Error(`未知订单 ${orderId}`);
  const device = station.deviceState(deviceId, startTick);
  const reasons = [];

  // 1) 版式 / 裁边范围
  const layout = transformOrder(order, rotation);
  if (!layout.allowed) reasons.push(layout.reason ?? '订单不允许旋转');
  const fit = fitPrintable(layout, device.printable);
  if (!fit.fits) reasons.push(fit.reason ?? '版式超出可印外框');

  // 2) 剩余纸幅（沿进纸方向所需长度 = 旋转后的行高）
  const requiredLength = layout.height;
  const offset = stockOffset ?? device.nextStockOffset;
  const allocation = [offset, offset + requiredLength];
  const paperOk = allocation[1] <= device.paperCapacity;
  if (!paperOk) {
    reasons.push(
      `纸幅不足：需 ${requiredLength} 段（分配 ${allocation[0]}..${allocation[1]}），` +
      `设备纸长 ${device.paperCapacity}，已耗 ${device.paperUsed}`,
    );
  }

  // 3) 热量兑现（累计 + 冷却窗优化/预算）
  const initialHeat = startHeat ?? device.residualHeat;
  const strips = order.stripsHeat ?? [];
  const heat = planCooling({
    initialHeat,
    strips,
    limit: device.heatLimit,
    decay: device.decay,
    budget: coolBudget,
  });
  const optimal = coolBudget === Infinity ? heat : planCooling({
    initialHeat,
    strips,
    limit: device.heatLimit,
    decay: device.decay,
  });
  if (!heat.feasible) {
    const sf = heat.shortfall;
    reasons.push(
      `热量无法兑现：第 ${sf.strip + 1} 排前需冷却 ${sf.need} tick，` +
      `候选冷却预算仅剩 ${sf.remaining}（热限 ${device.heatLimit}，当前热量 ${Math.round(initialHeat * 100) / 100}）`,
    );
  }

  // 4) 时间 / 最迟取片：冷却窗按“插在哪一排之前”与打印排交错排时间轴。
  let cursor = startTick;
  const steps = [];
  if (Number.isFinite(startTick)) {
    steps.push({
      kind: 'dispatch',
      device: deviceId,
      order: orderId,
      tick: startTick,
      detail: '下发打印任务（仅指令，不构成交付）',
    });
  }
  const windowByBefore = new Map(heat.windows.map(w => [w.before, w]));
  const rowByIndex = new Map(heat.rows.map(r => [r.index, r]));
  for (let i = 0; i < strips.length; i += 1) {
    const win = windowByBefore.get(i);
    if (win) {
      const stepStart = cursor;
      const stepEnd = cursor + win.ticks;
      steps.push({
        kind: 'cool',
        device: deviceId,
        order: orderId,
        beforeStrip: win.before,
        tick: stepStart,
        startTick: stepStart,
        endTick: stepEnd,
        ticks: win.ticks,
        heatBefore: win.heatBefore,
        heatAfter: win.heatAfter,
        detail: `在第 ${win.before + 1} 排之前插入 ${win.ticks} tick 冷却窗，热量 ${Math.round(win.heatBefore * 100) / 100}→${Math.round(win.heatAfter * 100) / 100}`,
      });
      cursor = stepEnd;
    }
    const row = rowByIndex.get(i);
    if (row) {
      steps.push({
        kind: 'print-strip',
        device: deviceId,
        order: orderId,
        strip: row.index,
        tick: cursor,
        addedHeat: row.added,
        heatBefore: row.heatBefore,
        heatAfter: row.heatAfter,
        peak: row.peak,
        detail: `打印第 ${row.index + 1} 排（+${row.added}），累计热量 ${Math.round(row.heatAfter * 100) / 100}（热限 ${device.heatLimit}）`,
      });
    } else if (heat.shortfall && heat.shortfall.strip === i) {
      steps.push({
        kind: 'heat-blocked',
        device: deviceId,
        order: orderId,
        strip: i,
        tick: cursor,
        detail: `第 ${i + 1} 排热量会越限（预计 ${heat.shortfall.projectedHeat} > ${heat.shortfall.limit}），候选冷却不足，后段降档`,
      });
    }
  }
  const completionTick = cursor;
  steps.push({
    kind: 'feed',
    device: deviceId,
    order: orderId,
    tick: completionTick,
    stock: allocation,
    rows: [0, requiredLength],
    heat: heat.finalHeat,
    detail: `实进纸并完成 ${requiredLength} 行纸段 ${allocation[0]}..${allocation[1]}`,
  });
  steps.push({
    kind: 'cut-readback',
    device: deviceId,
    order: orderId,
    tick: completionTick,
    rows: [0, requiredLength],
    requiredEvidence: 'cut 事件且 rows 覆盖标记区',
    detail: '裁切并回读裁切结果；只有该实见证据齐全后作品才可领',
  });

  const due = order.due ?? null;
  const meetsDue = due == null || completionTick <= due;
  if (!meetsDue) {
    reasons.push(`超过最迟取片时间：完成于 tick ${completionTick}，due=${due}`);
  }

  const ok = reasons.length === 0;
  return {
    ok,
    orderId,
    device: deviceId,
    rotation,
    due,
    geometry: {
      nativeSize: order.size,
      transformed: layout,
      printable: device.printable,
      fit,
    },
    paper: {
      capacity: device.paperCapacity,
      usedBefore: device.paperUsed,
      offset,
      requiredLength,
      allocation,
      ok: paperOk,
      remainingAfter: device.paperCapacity - allocation[1],
    },
    heat: {
      initialHeat: Math.round(initialHeat * 1000) / 1000,
      limit: device.heatLimit,
      decay: device.decay,
      budget: Number.isFinite(coolBudget) ? coolBudget : null,
      bounded: heat,
      optimal,
      peaks: heat.peaks,
      finalHeat: heat.finalHeat,
      requiredCool: optimal.requiredCool,
    },
    timing: { startTick, coolingTicks: heat.usedCool, completionTick, due, meetsDue, slack: due == null ? null : due - completionTick },
    steps,
    reasons,
  };
}

/**
 * 评估 records.choices 中的一条候选（choices 本身不带 order，
 * 业务上下文是 D1 的失败重排，默认按 D1 评估）。
 */
export function evaluateChoice(station, choice, orderId = 'D1') {
  const asGiven = buildJobSchedule({
    station,
    orderId,
    deviceId: choice.printer,
    rotation: choice.rotation ?? 0,
    coolBudget: Number.isFinite(choice.coolFor) ? choice.coolFor : Infinity,
  });
  const optimized = buildJobSchedule({
    station,
    orderId,
    deviceId: choice.printer,
    rotation: choice.rotation ?? 0,
  });
  return {
    choice,
    orderId,
    valid: asGiven.ok,
    asGiven,
    optimized,
    verdict: asGiven.ok ? '可行' : '不可行',
    summary: summarizeSchedule(asGiven),
  };
}

function summarizeSchedule(s) {
  const g = s.geometry.transformed;
  return {
    layout: `${g.width}×${g.height}`,
    printable: s.geometry.printable,
    stock: s.paper.allocation,
    heatPeaks: s.heat.peaks.map(h => Math.round(h * 100) / 100),
    coolingTicks: s.timing.coolingTicks,
    completionTick: s.timing.completionTick,
    due: s.timing.due,
    meetsDue: s.timing.meetsDue,
  };
}

/** 单个订单在当前台账状态下的全部“设备×朝向”选项（不做跨单状态联动）。 */
export function orderOptions(station, orderId) {
  const order = station.orders[orderId];
  const out = [];
  for (const deviceId of Object.keys(station.printers)) {
    for (const rotation of rotationOptions(order)) {
      const schedule = buildJobSchedule({ station, orderId, deviceId, rotation });
      out.push(schedule);
    }
  }
  return out.sort((a, b) => Number(b.ok) - Number(a.ok)
    || a.timing.completionTick - b.timing.completionTick
    || a.heat.requiredCool - b.heat.requiredCool);
}

function contiguousPrefixEnd(rowRanges, start = 0) {
  let cursor = start;
  for (const [s, e] of mergeRanges(rowRanges)) {
    if (e <= cursor) continue;
    if (s > cursor) break;
    cursor = e;
  }
  return cursor;
}

/**
 * 中途停机后的续印决策：分辨实际纸段是否仍含可接续的版面前缀。
 *
 * 判定：
 *   * 作业已有 cut/issued 实见 → 纸段已离机，不能续印成同一幅，
 *     必须作废原待领纸段并另出完整版本（void-and-reprint）；
 *   * 纸段仍在机且实见行是从 0 开始的前缀 → 计算缺段长度，
 *     按“纸幅接续 + 余热可兑现 + due”评估能否续印缺段（resume-missing-rows）；
 *   * 行范围已完整但缺裁切回读 → 只需等 cut，不重印。
 *
 * 缺段色带热量默认取订单 stripsHeat（调用方可用 missingStrips 给出缺段对应的尾部热排）。
 */
export function assessResume(station, orderId, jobId, options = {}) {
  const order = station.orders[orderId];
  const orderReport = station.reconciliation.orders[orderId];
  const jobReport = orderReport?.jobs?.find(j => j.job === jobId);
  const job = station.jobs.get(jobId);
  if (!order || !jobReport || !job) throw new Error(`无法评估续印：订单/作业不存在 ${orderId}/${jobId}`);

  const req = station.jobCoverageRequirements(order, job);
  const base = { orderId, job: jobId, device: job.device, rotation: req.rotation, coverage: jobReport.coverage };

  if (job.cuts.length > 0 || job.issued.length > 0) {
    return {
      ...base,
      canResume: false,
      decision: 'void-and-reprint',
      reasons: ['纸段已有 cut/issued 实见、已裁切离机，无法在同一纸段上续印缺段；原待领纸段作废并另出完整版本'],
    };
  }

  const coveredEnd = contiguousPrefixEnd(job.segments.map(s => s.rows), req.requiredRows[0]);
  if (coveredEnd >= req.requiredRows[1]) {
    return {
      ...base,
      canResume: false,
      decision: 'await-cut-readback',
      coveredEnd,
      missing: null,
      reasons: ['所需行范围已全部实进纸，等待裁切/issued 回读即可转为可领作品'],
    };
  }

  const missing = [coveredEnd, req.requiredRows[1]];
  const missingLength = missing[1] - missing[0];
  const stockEnd = job.segments.length
    ? Math.max(...job.segments.map(s => Math.max(s.stock[0], s.stock[1])))
    : 0;
  const at = options.at ?? station.now;
  const device = station.deviceState(job.device, at);
  const paperAllocation = [stockEnd, stockEnd + missingLength];
  const reasons = [];
  if (paperAllocation[1] > device.paperCapacity) {
    reasons.push(`续印缺段纸幅不足：需到 ${paperAllocation[1]}，纸长 ${device.paperCapacity}`);
  }

  const missingStrips = options.missingStrips ?? order.stripsHeat ?? [];
  const heat = planCooling({
    initialHeat: device.residualHeat,
    strips: missingStrips,
    limit: device.heatLimit,
    decay: device.decay,
    budget: Number.isFinite(options.coolBudget) ? options.coolBudget : Infinity,
  });
  if (!heat.feasible) {
    const stripNo = (heat.shortfall?.strip ?? 0) + 1;
    reasons.push(`续印缺段热量无法兑现：第 ${stripNo} 排冷却不足（热限 ${device.heatLimit}）`);
  }

  const startTick = options.startTick ?? at;
  const completionTick = startTick + heat.requiredCool;
  const meetsDue = order.due == null || completionTick <= order.due;
  if (!meetsDue) reasons.push(`续印完成 t${completionTick} 超过 due=${order.due}`);

  return {
    ...base,
    canResume: reasons.length === 0,
    decision: reasons.length === 0 ? 'resume-missing-rows' : 'void-and-reprint',
    coveredEnd,
    missing,
    continuation: {
      stock: paperAllocation,
      missingLength,
      initialHeat: device.residualHeat,
      heat,
      startTick,
      completionTick,
      due: order.due,
      meetsDue,
    },
    reasons,
  };
}

/**
 * 全局排程搜索：把每张订单分配给一台设备并选择朝向，
 * 同一设备上的订单按排列顺序串行（热量/纸幅/时钟依次结转）。
 * 返回所有可行排程（按优劣排序）与推荐方案。
 */
export function planStation(station, options = {}) {
  const orderIds = options.orderIds ?? Object.keys(station.orders);
  const deviceIds = Object.keys(station.printers);
  const schedules = [];

  // 每张订单的可选 (device, rotation)（几何必须先过；热量/纸/时间在串行模拟中终判）。
  const perOrderChoices = orderIds.map(orderId => {
    const order = station.orders[orderId];
    const list = [];
    for (const deviceId of deviceIds) {
      const ds = station.deviceState(deviceId, station.now);
      for (const rotation of rotationOptions(order)) {
        const layout = transformOrder(order, rotation);
        if (layout.allowed && fitPrintable(layout, ds.printable).fits) {
          list.push({ orderId, deviceId, rotation });
        }
      }
    }
    return { orderId, list };
  });

  const assignment = {};
  const byDevice = Object.fromEntries(deviceIds.map(d => [d, []]));

  function enumerate(idx) {
    if (idx === orderIds.length) {
      // 对每台设备上的订单顺序做全排列并串行模拟。
      const deviceOrders = Object.fromEntries(deviceIds.map(d => [d, [...byDevice[d]]]));
      permutations(deviceOrders).forEach(sequenceMap => {
        const jobs = [];
        const deviceCursor = {};
        const deviceHeat = {};
        const deviceOffset = {};
        for (const d of deviceIds) {
          const ds = station.deviceState(d, station.now);
          deviceCursor[d] = station.now;
          deviceHeat[d] = ds.residualHeat;
          deviceOffset[d] = ds.nextStockOffset;
        }
        let allOk = true;
        let dueMisses = 0;
        let totalCool = 0;
        let totalSpan = 0;
        let paperUsed = 0;
        const jobRecords = [];
        for (const d of deviceIds) {
          for (const { orderId, rotation } of sequenceMap[d]) {
            const sched = buildJobSchedule({
              station,
              orderId,
              deviceId: d,
              rotation,
              startTick: deviceCursor[d],
              startHeat: deviceHeat[d],
              stockOffset: deviceOffset[d],
            });
            jobRecords.push(sched);
            if (!sched.ok) {
              allOk = false;
              if (!sched.timing.meetsDue) dueMisses += 1;
            }
            totalCool += sched.timing.coolingTicks;
            totalSpan += Math.max(0, sched.timing.completionTick - station.now);
            paperUsed += sched.paper.requiredLength;
            deviceCursor[d] = sched.timing.completionTick;
            deviceHeat[d] = sched.heat.finalHeat;
            deviceOffset[d] = sched.paper.allocation[1];
          }
        }
        const seededMatch = jobRecords.some(j =>
          station.choices.some(c => c.printer === j.device && (c.rotation ?? 0) === j.rotation));
        schedules.push({
          jobs: jobRecords,
          ok: allOk,
          dueMisses,
          totalCoolingTicks: totalCool,
          totalSpan,
          paperUsed,
          seededMatch,
          score: dueMisses * 1000 + totalCool * 10 + totalSpan + (seededMatch ? 0 : 5),
        });
      });
      return;
    }
    const { orderId, list } = perOrderChoices[idx];
    for (const choice of list) {
      assignment[orderId] = choice;
      byDevice[choice.deviceId].push(choice);
      enumerate(idx + 1);
      byDevice[choice.deviceId].pop();
    }
  }

  enumerate(0);

  schedules.sort((a, b) => Number(b.ok) - Number(a.ok) || a.score - b.score);
  const recommended = schedules.find(s => s.ok) ?? schedules[0] ?? null;

  // 种子候选（records.choices）的独立评估，默认针对 D1 救援。
  const seededEvaluations = station.choices.map(c => evaluateChoice(station, c, options.seedOrderId ?? 'D1'));

  return {
    now: station.now,
    orderIds,
    schedules,
    recommended,
    seededEvaluations,
  };
}

function permutations(deviceOrders) {
  // 对每台设备的订单列表生成排列，再做笛卡尔积。
  const keys = Object.keys(deviceOrders);
  const perms = keys.map(k => permute(deviceOrders[k]));
  const combos = cartesian(perms);
  return combos.map(combo => Object.fromEntries(keys.map((k, i) => [k, combo[i]])));
}

function permute(arr) {
  if (arr.length <= 1) return [arr.slice()];
  const out = [];
  for (let i = 0; i < arr.length; i += 1) {
    const rest = arr.slice(0, i).concat(arr.slice(i + 1));
    for (const p of permute(rest)) out.push([arr[i], ...p]);
  }
  return out;
}

function cartesian(arrays) {
  return arrays.reduce((acc, arr) => acc.flatMap(a => arr.map(x => [...a, x])), [[]]);
}

/**
 * 把一个推荐作业排程转成可注入 Station 的合成事件（联调/演练用）。
 * 注意：queue 只是指令；必须再喂 feed + cut 且覆盖标记区，对账才会产出可领作品。
 */
export function planToEvents(schedule, { jobId = `${schedule.orderId}-${schedule.device}-plan`, cycle = 4 } = {}) {
  const order = schedule.orderId;
  const device = schedule.device;
  const rotation = schedule.rotation ?? 0;
  const start = schedule.timing.startTick;
  const end = schedule.timing.completionTick;
  const events = [
    { device, kind: 'queue', order, cycle, job: jobId, rotation, at: start },
  ];
  const feedStep = schedule.steps.find(s => s.kind === 'feed');
  events.push({
    device,
    kind: 'feed',
    order,
    cycle,
    job: jobId,
    rotation,
    stock: feedStep.stock,
    rows: feedStep.rows,
    heat: Math.round(schedule.heat.finalHeat * 100) / 100,
    at: end,
  });
  events.push({
    device,
    kind: 'cut',
    order,
    cycle,
    job: jobId,
    rotation,
    rows: feedStep.rows,
    at: end,
    received: end,
  });
  return events;
}

/** 只生成“已下发指令”阶段的事件（用于验证不能凭指令判交付）。 */
export function planToCommandEvents(schedule, { jobId, cycle = 4 } = {}) {
  return [
    {
      device: schedule.device,
      kind: 'queue',
      order: schedule.orderId,
      cycle,
      job: jobId ?? `${schedule.orderId}-${schedule.device}-cmd`,
      at: schedule.timing.startTick,
    },
  ];
}

export { decayHeat };
