// 打印头热量模型。
//
// 关键规则（见任务说明与 fixtures/README.md）：
//   * stripsHeat 是订单各排（连续色带段）要求打印头兑现的热量，按打印顺序累加；
//   * 连续粘在一起的深色区域会把累计热量推高，后段可能触发热限而被迫降档；
//   * 隔行颜色较浅不会把累计热量归零——热量只随时间按设备 decay 速率衰减；
//   * restart 不重置物理余热，因此设备当前热量必须从最后一次实见 heat 读数向前衰减。
//
// 离散时钟：at/received 为整数 tick。冷却窗 c 个 tick 使热量
//   H <- max(0, H - decay * c)。
// 一次连续打印运行内部不再插入衰减（各排是同一次连续进纸的色带段），
// 冷却窗显式插在某一排之前（before = 排序号；before=0 即打印前等待/延后）。

/** 经过 ticks 个时间单位后的残余热量（线性衰减，下限 0）。 */
export function decayHeat(heat, decay, ticks) {
  const h = Number(heat) || 0;
  const d = Number(decay) || 0;
  const t = Math.max(0, Number(ticks) || 0);
  if (h <= 0 || d <= 0 || t <= 0) return Math.max(0, h);
  return Math.max(0, h - d * t);
}

/**
 * 从设备的实见热量读数推算 at 时刻的残余热量。
 * observations: [{ at, heat }]，取 at <= target 的最后一条。
 */
export function residualFromObservations(observations, decay, targetAt) {
  const usable = (observations || [])
    .filter(o => Number.isFinite(o.at) && Number.isFinite(o.heat) && o.at <= targetAt)
    .sort((a, b) => a.at - b.at);
  const last = usable[usable.length - 1];
  if (!last) return 0;
  return decayHeat(last.heat, decay, targetAt - last.at);
}

function minimalCoolTicks({ heat, allowedBeforeStrip, decay }) {
  // 需要在打印该排前把热量降到 <= allowedBeforeStrip。
  if (heat <= allowedBeforeStrip) return 0;
  if (allowedBeforeStrip < 0) return Infinity; // 单排热量本身超过热限，任何冷却都无解
  // max(0, heat - decay*c) <= allowedBeforeStrip 的最小整数 c。
  const reducible = Math.max(0, heat - Math.max(allowedBeforeStrip, 0));
  if (decay <= 0) return Infinity;
  return Math.ceil(reducible / decay);
}

/**
 * 模拟一排接一排的累计热量，并用贪心方式在“即将超热限”的排前插入冷却窗，
 * 求出完成整单所需的最少冷却 tick 数与具体插窗位置。
 *
 * @param {object} args
 * @param {number} args.initialHeat 开印前打印头累计热量
 * @param {number[]} args.strips 各排热量需求（按顺序）
 * @param {number} args.limit 打印头 heatLimit（超过即降档，无法兑现该排热量）
 * @param {number} args.decay 每 tick 散热速率
 * @param {number} [args.budget] 允许使用的冷却 tick 上限（候选方案给定的 coolFor）
 * @returns {{
 *   feasible:boolean, requiredCool:number, usedCool:number, budget:number|null,
 *   shortfall?:{strip:number, need:number, remaining:number},
 *   windows:Array<{before:number,ticks:number,heatBefore:number,heatAfter:number}>,
 *   rows:Array<{index:number,added:number,heatBefore:number,heatAfter:number,peak:number}>,
 *   finalHeat:number, peaks:number[]
 * }}
 */
export function planCooling({ initialHeat = 0, strips = [], limit, decay, budget = Infinity }) {
  const windows = [];
  const rows = [];
  const peaks = [];
  let heat = Math.max(0, Number(initialHeat) || 0);
  let usedCool = 0;

  for (let i = 0; i < strips.length; i += 1) {
    const added = Number(strips[i]) || 0;
    const allowedBefore = limit - added;
    let need = minimalCoolTicks({ heat, allowedBeforeStrip: allowedBefore, decay });

    if (!Number.isFinite(need)) {
      return {
        feasible: false,
        requiredCool: Infinity,
        usedCool,
        budget: Number.isFinite(budget) ? budget : null,
        shortfall: { strip: i, need: Infinity, remaining: Math.max(0, budget - usedCool) },
        windows,
        rows,
        finalHeat: heat,
        peaks,
      };
    }

    const remaining = Number.isFinite(budget) ? budget - usedCool : Infinity;
    if (need > remaining) {
      // 预算内只能冷却 remaining tick，仍然会在该排超温。
      const take = Math.max(0, remaining);
      const cooled = decayHeat(heat, decay, take);
      windows.push({ before: i, ticks: take, heatBefore: heat, heatAfter: cooled });
      usedCool += take;
      return {
        feasible: false,
        requiredCool: usedCool + need,
        usedCool,
        budget: Number.isFinite(budget) ? budget : null,
        shortfall: { strip: i, need, remaining: take, projectedHeat: cooled + added, limit },
        windows,
        rows,
        finalHeat: cooled,
        peaks,
      };
    }

    if (need > 0) {
      const cooled = decayHeat(heat, decay, need);
      windows.push({ before: i, ticks: need, heatBefore: heat, heatAfter: cooled });
      usedCool += need;
      heat = cooled;
    }

    const heatBefore = heat;
    heat += added;
    rows.push({ index: i, added, heatBefore, heatAfter: heat, peak: heat });
    peaks.push(heat);
  }

  return {
    feasible: true,
    requiredCool: usedCool,
    usedCool,
    budget: Number.isFinite(budget) ? budget : null,
    windows,
    rows,
    finalHeat: heat,
    peaks,
  };
}

/**
 * 校验一个带给定 coolFor 的候选：先按预算 coolFor 做最优插窗评估，
 * 再给出不受预算约束的最小冷却方案（用于判断“即便把冷却用满/最优安排”是否可行）。
 */
export function evaluateHeatCandidate({ initialHeat, strips, limit, decay, coolFor }) {
  const budget = Number.isFinite(coolFor) ? coolFor : Infinity;
  const bounded = planCooling({ initialHeat, strips, limit, decay, budget });
  const optimal = planCooling({ initialHeat, strips, limit, decay });
  return {
    initialHeat: Math.max(0, Number(initialHeat) || 0),
    limit,
    decay,
    coolFor: Number.isFinite(coolFor) ? coolFor : null,
    bounded,
    optimal,
    feasible: bounded.feasible,
    requiredCool: optimal.requiredCool,
    // 候选给出的冷却量不少于最优所需，才认为热约束可兑现。
    coolingSufficient: optimal.feasible && (coolFor == null || coolFor >= optimal.requiredCool),
  };
}
