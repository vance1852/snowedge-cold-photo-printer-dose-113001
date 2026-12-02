import test from 'node:test';
import assert from 'node:assert/strict';
import { decayHeat, residualFromObservations, planCooling, evaluateHeatCandidate } from './heat.mjs';

test('热量按 decay 每 tick 线性衰减且下限为 0', () => {
  assert.equal(decayHeat(9, 1, 4), 5);
  assert.equal(decayHeat(7, 2, 2), 3);
  assert.equal(decayHeat(1, 2, 3), 0);
  assert.equal(decayHeat(10, 1, 0), 10);
});

test('restart 后物理余热不重置：从末次实见 heat 读数继续衰减', () => {
  const obs = [{ at: 3, heat: 9, job: 'p11' }];
  // 事件 at 最大 6、裁切 received=7；决策时钟 7 时 P 残余 = 9 - 1*(7-3) = 5
  assert.equal(residualFromObservations(obs, 1, 7), 5);
  assert.equal(residualFromObservations(obs, 1, 6), 6);
  assert.equal(residualFromObservations([], 1, 7), 0);
});

test('隔行浅色不归零：不插冷却时 [5,5,1] 从余热 5 累计，第二排即越 P 热限 10', () => {
  const r = planCooling({ initialHeat: 5, strips: [5, 5, 1], limit: 10, decay: 1, budget: 0 });
  assert.equal(r.feasible, false);
  assert.deepEqual(r.peaks, [10]); // 第一排后恰好 10；连续深色第二排无法兑现
  assert.equal(r.shortfall.strip, 1);
});

test('同一序列允许无限冷却时可被插窗修复，且浅色末排不会把热量清零', () => {
  const r = planCooling({ initialHeat: 5, strips: [5, 5, 1], limit: 10, decay: 1 });
  assert.equal(r.feasible, true);
  assert.deepEqual(r.peaks, [10, 10, 10]); // 每次越限前冷却，末排 +1 仍在累计口径内
  assert.equal(r.finalHeat, 10);
});

test('Q 候选 coolFor=2 正好把连续深色双 5 排分开，峰值 [5,6,7] 不越限', () => {
  const r = planCooling({ initialHeat: 0, strips: [5, 5, 1], limit: 7, decay: 2, budget: 2 });
  assert.equal(r.feasible, true);
  assert.equal(r.requiredCool, 2);
  assert.deepEqual(r.windows, [{ before: 1, ticks: 2, heatBefore: 5, heatAfter: 1 }]);
  assert.deepEqual(r.peaks, [5, 6, 7]);
  assert.equal(r.finalHeat, 7);
});

test('P 候选 coolFor=3 不足以消化初始余热 5 与双 5 深色排', () => {
  const bounded = planCooling({ initialHeat: 5, strips: [5, 5, 1], limit: 10, decay: 1, budget: 3 });
  assert.equal(bounded.feasible, false);
  assert.equal(bounded.shortfall.strip, 1);
  assert.equal(bounded.shortfall.need, 5); // 第 2 排前需把 10 降到 <=5
  assert.equal(bounded.shortfall.remaining, 3); // 预算尚余 3 tick，全部作为不足的冷却窗
  assert.deepEqual(bounded.windows.map(w => [w.before, w.ticks]), [[1, 3]]);
  assert.equal(bounded.windows[0].heatAfter, 7); // 10 - decay1*3
  const optimal = planCooling({ initialHeat: 5, strips: [5, 5, 1], limit: 10, decay: 1 });
  assert.equal(optimal.feasible, true);
  assert.equal(optimal.requiredCool, 6); // 第2排前5 + 第3排前1
  assert.deepEqual(optimal.windows.map(w => [w.before, w.ticks]), [[1, 5], [2, 1]]);
});

test('D2 在 P 残余 5 下只需 1 tick 冷却即可使峰值 [7,9,10]', () => {
  const r = planCooling({ initialHeat: 5, strips: [2, 2, 2], limit: 10, decay: 1 });
  assert.equal(r.feasible, true);
  assert.equal(r.requiredCool, 1);
  assert.deepEqual(r.windows, [{ before: 2, ticks: 1, heatBefore: 9, heatAfter: 8 }]);
  assert.deepEqual(r.peaks, [7, 9, 10]);
});

test('单排热量本身超过热限时任何冷却都无解', () => {
  const r = planCooling({ initialHeat: 0, strips: [8], limit: 7, decay: 2 });
  assert.equal(r.feasible, false);
  assert.equal(r.shortfall.need, Infinity);
});

test('evaluateHeatCandidate 同时给出预算判定与最优需求', () => {
  const q = evaluateHeatCandidate({ initialHeat: 0, strips: [5, 5, 1], limit: 7, decay: 2, coolFor: 2 });
  assert.equal(q.feasible, true);
  assert.equal(q.coolingSufficient, true);
  const p = evaluateHeatCandidate({ initialHeat: 5, strips: [5, 5, 1], limit: 10, decay: 1, coolFor: 3 });
  assert.equal(p.feasible, false);
  assert.equal(p.requiredCool, 6);
  assert.equal(p.coolingSufficient, false);
});
