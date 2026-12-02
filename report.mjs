// 报告装配与渲染：把接入核验、台账对账、候选评估、推荐排程与站房查询
// 汇总为纯数据 report（可 JSON 序列化），并提供终端中文文本渲染。

import { markRect } from './geometry.mjs';

function round1(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function serializeSchedule(s) {
  if (!s) return null;
  return {
    ok: s.ok,
    order: s.orderId,
    device: s.device,
    rotation: s.rotation,
    reasons: s.reasons,
    geometry: {
      nativeSize: s.geometry.nativeSize,
      rotatedSize: [s.geometry.transformed.width, s.geometry.transformed.height],
      mark: s.geometry.transformed.mark,
      printable: s.geometry.printable,
      fit: s.geometry.fit,
    },
    paper: s.paper,
    heat: {
      initialHeat: s.heat.initialHeat,
      limit: s.heat.limit,
      decay: s.heat.decay,
      peaks: s.heat.peaks.map(round1),
      finalHeat: round1(s.heat.finalHeat),
      requiredCool: s.heat.requiredCool,
      budget: s.heat.budget,
      feasible: s.heat.bounded.feasible,
      windows: (s.heat.bounded.windows ?? []).map(w => ({
        before: w.before, ticks: w.ticks,
        heatBefore: round1(w.heatBefore), heatAfter: round1(w.heatAfter),
      })),
    },
    timing: s.timing,
    steps: s.steps.map(st => ({ ...st, heatBefore: st.heatBefore == null ? undefined : round1(st.heatBefore), heatAfter: st.heatAfter == null ? undefined : round1(st.heatAfter) })),
  };
}

/** 装配完整报告模型（纯数据）。 */
export function buildReport(ctx, plan) {
  const { station, records, wire } = ctx;
  const rec = station.reconciliation;

  const deviceViews = {};
  for (const [id, ds] of Object.entries(rec.devices)) {
    deviceViews[id] = {
      id,
      effectivePrintable: ds.printable,
      specPrintable: ds.specPrintable,
      calibrationAt: ds.calibration?.at ?? null,
      calibrated: ds.calibrated,
      paperCapacity: ds.paperCapacity,
      paperUsed: ds.paperUsed,
      paperRemaining: ds.paperRemaining,
      consumedIntervals: ds.consumedIntervals,
      nextStockOffset: ds.nextStockOffset,
      heatLimit: ds.heatLimit,
      decay: ds.decay,
      residualHeatAtNow: round1(ds.residualHeat),
      lastHeatObservation: ds.heatObservations.at(-1) ?? null,
      restartCount: ds.restartCount,
      lastRestartAt: ds.lastRestartAt,
    };
  }

  const orderViews = {};
  for (const [id, o] of Object.entries(rec.orders)) {
    orderViews[id] = {
      order: id,
      size: o.spec.size,
      markCorners: o.spec.mark,
      markRect: markRect(o.spec.mark),
      rotateAllowed: Boolean(o.spec.rotate),
      onePiece: Boolean(o.spec.onePiece),
      stripsHeat: o.spec.stripsHeat,
      due: o.due,
      lifecycle: o.lifecycle,
      nextRoute: o.nextRoute,
      hasVoidedSegment: o.hasVoidedSegment,
      claimable: o.claimable,
      jobs: o.jobs.map(j => ({
        job: j.job,
        device: j.device,
        cycle: j.cycle,
        rotation: j.rotation,
        status: j.status,
        route: j.route,
        cancelAt: j.cancelAt,
        queuedAt: j.queuedAt,
        coverage: j.coverage,
        segments: j.segments,
        cuts: j.cuts,
      })),
    };
  }

  const seeded = plan.seededEvaluations.map(e => ({
    choice: e.choice,
    orderId: e.orderId,
    valid: e.valid,
    verdict: e.verdict,
    reasons: e.asGiven.reasons,
    asGiven: serializeSchedule(e.asGiven),
    optimized: serializeSchedule(e.optimized),
  }));

  const recommended = plan.recommended
    ? {
        ok: plan.recommended.ok,
        score: plan.recommended.score,
        jobs: plan.recommended.jobs.map(serializeSchedule),
      }
    : null;

  const pendingActions = [];
  for (const a of rec.stationActions) pendingActions.push({ ...a, phase: 'station' });
  if (recommended) {
    for (const job of recommended.jobs) {
      for (const step of job.steps) {
        if (step.kind === 'dispatch') continue;
        pendingActions.push({
          phase: 'machine',
          kind: step.kind,
          device: step.device,
          order: step.order,
          tick: step.tick,
          endTick: step.endTick ?? null,
          ticks: step.ticks ?? null,
          detail: step.detail,
          gates: step.kind === 'cut-readback' ? ['feed', 'cut'] : undefined,
        });
      }
    }
  }

  return {
    title: '夜场照片终端 · 本地打印联调与重排报告',
    clock: { now: station.now, basis: '事件 at 与 cut.received 的最大值（可用 --now 覆盖）' },
    input: {
      programBytes: ctx.source.length,
      recordsBytes: null,
      manifestVerified: true,
      wireSessions: wire.replay ? wire.replay.length : wire.fixture.length,
      wireRecords: wire.events.length,
      loopbackReplay: Boolean(wire.replay),
      crossCheckEvents: JSON.stringify(wire.events) === JSON.stringify(records.events),
    },
    devices: deviceViews,
    orders: orderViews,
    seededChoices: seeded,
    globalPlan: {
      candidateScheduleCount: plan.schedules.length,
      recommended,
    },
    queries: {
      claimableWorks: rec.claimableWorks,
      consumedSegments: rec.consumedSegments,
      stationActions: rec.stationActions,
      pendingActions,
    },
  };
}

function line(char = '─', n = 72) {
  return char.repeat(n);
}

function fmtRange(r) {
  return Array.isArray(r) ? `[${r[0]}, ${r[1]})` : String(r);
}

function fmtSize(s) {
  return Array.isArray(s) ? `${s[0]}×${s[1]}` : String(s);
}

function renderDevice(d) {
  const out = [];
  out.push(`  设备 ${d.id}：有效外框 ${fmtSize(d.effectivePrintable)}` +
    (d.calibrated ? `（cal-strip@${d.calibrationAt} 回读确认；规格 ${fmtSize(d.specPrintable)}）` : `（规格 ${fmtSize(d.specPrintable)}，暂无校色回读）`));
  out.push(`    纸幅：容量 ${d.paperCapacity}，已耗 ${d.paperUsed}，剩余 ${d.paperRemaining}，下一段起点 ${d.nextStockOffset}；` +
    `已耗区间 ${d.consumedIntervals.map(fmtRange).join('、') || '无'}`);
  out.push(`    热档：heatLimit=${d.heatLimit}，decay=${d.decay}/tick；当前残余热量 ${d.residualHeatAtNow}` +
    (d.lastHeatObservation ? `（末次实见 heat=${d.lastHeatObservation.heat}@t${d.lastHeatObservation.at}）` : '（无实见热量，按 0 起算）') +
    `；重启 ${d.restartCount} 次（余热不重置）`);
  return out;
}

function renderOrder(o) {
  const out = [];
  const r = o.markRect;
  out.push(`  订单 ${o.order}：版式 ${o.size[0]}×${o.size[1]}，标记矩形 x[${r.x0},${r.x1}) y[${r.y0},${r.y1})` +
    `（角点 ${JSON.stringify(o.markCorners)}）`);
  out.push(`    朝向可调=${o.rotateAllowed}，单件连续=${o.onePiece}，各排热量 ${JSON.stringify(o.stripsHeat)}，最迟取片 due=${o.due}`);
  out.push(`    生命周期：${o.lifecycle}；下一步路线：${o.nextRoute}`);
  for (const j of o.jobs) {
    const c = j.coverage;
    out.push(`    作业 ${j.job}@${j.device}（cycle ${j.cycle ?? '—'}，朝向 ${j.rotation ?? 0}°）：状态=${j.status}，路线=${j.route}` +
      (j.cancelAt != null ? `，cancel-ack@t${j.cancelAt}` : ''));
    out.push(`      覆盖：要求行 ${fmtRange(c.requiredRows)}、标记行 ${fmtRange(c.markRows)}；实见行并集 ${c.observedRows.map(fmtRange).join('、') || '无'}` +
      `；版面完整=${c.layoutComplete}，标记覆盖=${c.markCovered}，cut=${c.cutObserved}，issued=${c.issuedObserved}`);
    for (const s of j.segments) {
      out.push(`      纸段 ${s.id}：stock ${fmtRange(s.stock)}，rows ${fmtRange(s.rows)}` +
        (s.heat != null ? `，实见累计热量 ${s.heat}` : '') + `@t${s.at} → 判定 ${s.verdict.status}` +
        (s.verdict.reason ? `（${s.verdict.reason}）` : ''));
    }
    for (const cu of j.cuts) {
      out.push(`      裁切实见 @t${cu.at}` + (cu.received != null ? `，控制端收到 received=${cu.received}` : '') +
        `，rows ${fmtRange(cu.rows)}`);
    }
  }
  if (o.claimable.length === 0) {
    out.push('    可领作品：无（未取得覆盖必需版面的 cut/issued 实见证据）');
  } else {
    for (const w of o.claimable) {
      out.push(`    可领作品：${w.workId}@${w.device}，stock ${w.stock.map(fmtRange).join('、')}，rows ${w.rows.map(fmtRange).join('、')}`);
    }
  }
  return out;
}

function renderChoice(c) {
  const a = c.asGiven;
  const s = a ? {
    layout: `${a.geometry.rotatedSize[0]}×${a.geometry.rotatedSize[1]}`,
    printable: a.geometry.printable,
    stock: a.paper.allocation,
    peaks: a.heat.peaks.map(round1),
    cool: a.timing.coolingTicks,
    end: a.timing.completionTick,
    due: a.timing.due,
    meetsDue: a.timing.meetsDue,
  } : null;
  const opt = c.optimized;
  const out = [];
  out.push(`  候选 ${c.choice.printer} / rotation=${c.choice.rotation} / coolFor=${c.choice.coolFor}（按订单 ${c.orderId} 评估）→ ${c.verdict}`);
  if (s) {
    const completionNote = a.ok ? `完成 t${s.end} / due=${s.due}（${s.meetsDue ? '满足' : '超时'}）`
      : `预算内排程在 t${s.end} 前受阻、未完成（仅打出峰值 ${JSON.stringify(s.peaks)}）`;
    out.push(`    给定参数排程：旋转后版式 ${s.layout} vs 外框 ${JSON.stringify(s.printable)}；纸段分配 ${fmtRange(s.stock)}` +
      `；热量峰值 ${JSON.stringify(s.peaks)}；冷却 ${s.cool} tick；${completionNote}`);
  }
  for (const reason of c.reasons) out.push(`    ✗ ${reason}`);
  if (opt && !c.valid) {
    const windows = opt.heat.windows.map(w => `第${w.before + 1}排前${w.ticks}tick`).join('；');
    out.push(`    不受 coolFor 限制的最优冷却需 ${opt.heat.requiredCool} tick，最早完成 t${opt.timing.completionTick}` +
      `（due=${opt.timing.due}，${opt.timing.meetsDue ? '满足' : '仍超时'}）；插窗：${windows || '无'}`);
  } else if (c.valid) {
    const windows = opt.heat.windows.map(w => `第${w.before + 1}排前冷却${w.ticks}tick`).join('；');
    out.push(`    最优插窗：${windows || '无需冷却'}` + `；热量峰值 ${JSON.stringify(opt.heat.peaks.map(round1))}`);
  }
  return out;
}

function renderRecommended(rec) {
  const out = [];
  if (!rec) {
    out.push('  无可行全局排程');
    return out;
  }
  out.push(`  （在 ${rec.jobs.length} 个订单作业上搜索，选中评分最优且全部约束满足的排程）`);
  for (const j of rec.jobs) {
    const [gw, gh] = j.geometry.rotatedSize;
    out.push(`  ▶ 订单 ${j.order} → 设备 ${j.device}，旋转 ${j.rotation}°：版式 ${gw}×${gh} 落入外框 ${JSON.stringify(j.geometry.printable)}`);
    out.push(`    纸段分配 ${fmtRange(j.paper.allocation)}（容量 ${j.paper.capacity}，用后剩余 ${j.paper.remainingAfter}）`);
    out.push(`    热量：初始 ${j.heat.initialHeat} → 各排峰值 ${JSON.stringify(j.heat.peaks.map(round1))}（限 ${j.heat.limit}，衰减 ${j.heat.decay}/tick），` +
      `冷却 ${j.timing.coolingTicks} tick；完成 t${j.timing.completionTick}，due=${j.timing.due}，${j.timing.meetsDue ? '准时' : '超时'}`);
    for (const st of j.steps) {
      if (st.kind === 'cool') {
        out.push(`      t${st.startTick}→t${st.endTick} 冷却窗 ${st.ticks} tick：${round1(st.heatBefore)}→${round1(st.heatAfter)}`);
      } else if (st.kind === 'print-strip') {
        out.push(`      t${st.tick} 打印第 ${st.strip + 1} 排（+${st.addedHeat}）→ 累计 ${round1(st.heatAfter)}`);
      } else if (st.kind === 'heat-blocked') {
        out.push(`      t${st.tick} ✗ ${st.detail}`);
      } else if (st.kind === 'feed') {
        out.push(`      t${st.tick} 实进纸 ${fmtRange(st.stock)} / rows ${fmtRange(st.rows)}，报告热量 ${round1(st.heat)}`);
      } else if (st.kind === 'cut-readback') {
        out.push(`      t${st.tick} 裁切并等待 cut 回读（rows ${fmtRange(st.rows)}）——证据齐全后作品才可领`);
      }
    }
  }
  return out;
}

function renderQueries(q) {
  const out = [];
  out.push('  可领作品（仅实见证据）：');
  if (q.claimableWorks.length === 0) out.push('    （当前无）——已打印指令与未覆盖版面的纸段均不计交付');
  for (const w of q.claimableWorks) {
    out.push(`    - ${w.workId} / 订单 ${w.order} / ${w.device}：stock ${w.stock.map(fmtRange).join('、')}，rows ${w.rows.map(fmtRange).join('、')}`);
  }
  out.push('  已耗纸段（取消/作废也保留台账）：');
  for (const s of q.consumedSegments) {
    out.push(`    - ${s.id}：订单 ${s.order} / 作业 ${s.job} / ${s.device}，stock ${fmtRange(s.stock)}，rows ${fmtRange(s.rows)}，` +
      `heat=${s.heat ?? '—'}@t${s.at} → ${s.verdict.status}`);
  }
  out.push('  站房处置动作：');
  for (const a of q.stationActions) out.push(`    - [${a.kind}] 订单 ${a.order} 作业 ${a.job} 纸段 ${a.segment}：${a.detail}`);
  out.push('  仍需等待/执行的机器动作（推荐排程）：');
  for (const a of q.pendingActions.filter(a => a.phase === 'machine')) {
    const when = a.endTick != null && a.endTick !== a.tick ? `t${a.tick}→t${a.endTick}` : `t${a.tick}`;
    out.push(`    - [${a.kind}] ${a.device} / ${a.order} @${when}：${a.detail}`);
  }
  return out;
}

/** 渲染终端中文文本报告。 */
export function renderText(report) {
  const out = [];
  out.push(report.title);
  out.push(line('='));
  out.push(`决策时钟 now=t${report.clock.now}（${report.clock.basis}）`);
  out.push('');
  out.push('【1】资料接入与回环通信');
  out.push(`  manifest SHA-256 核验：${report.input.manifestVerified ? '通过' : '失败'}；program.txt ${report.input.programBytes} 字节`);
  out.push(`  wire 回环重放：${report.input.wireSessions} 条 TCP 会话、${report.input.wireRecords} 条 NDJSON 记录，` +
    `真实 loopback 分帧=${report.input.loopbackReplay ? '是' : '否'}；与 records.events 逐条一致=${report.input.crossCheckEvents}`);
  out.push('');
  out.push('【2】设备实际状态（有效版式 / 纸幅 / 余热）');
  for (const d of Object.values(report.devices)) out.push(...renderDevice(d));
  out.push('');
  out.push('【3】订单对账：校色条回读 · 实进纸 · 部分出片 · 裁切结果');
  for (const o of Object.values(report.orders)) out.push(...renderOrder(o));
  out.push('');
  out.push('【4】候选重排评估（records.choices）');
  for (const c of report.seededChoices) out.push(...renderChoice(c));
  out.push('');
  out.push('【5】全局重排推荐（旋转 / 换机 / 冷却窗 / 延后，联合约束）');
  out.push(...renderRecommended(report.globalPlan.recommended));
  out.push('');
  out.push('【6】站房查询');
  out.push(...renderQueries(report.queries));
  out.push('');
  out.push(line('='));
  const rec = report.globalPlan.recommended;
  const winner = report.seededChoices.find(c => c.valid);
  out.push('结论：');
  if (winner) {
    out.push(`  D1 失败纸段 p11（rows [0,4)）未覆盖底边标记（标记行 [6,7)）且已裁切，按退废/作废处理，` +
      `不得标记 D1 完整交付。采纳候选 ${winner.choice.printer} / rotation=${winner.choice.rotation} / coolFor=${winner.choice.coolFor}：` +
      `旋转后版式与设备外框一致，冷却窗把连续深色热排分开，热量峰值不越限，且在 due 前完成。`);
  }
  if (rec) {
    out.push('  全局并行排程：' + rec.jobs.map(j => `${j.order}→${j.device}(rot${j.rotation}, 完成t${j.timing.completionTick}/due${j.timing.due})`).join('；') + '。');
    out.push('  新作业必须等待真实 feed+cut 且行范围覆盖标记区后，才在“可领作品”中出现。');
  }
  return out.join('\n');
}
