import test from 'node:test';
import assert from 'node:assert/strict';
import {
  solve,
  readInput,
  Station,
  planStation,
  assessResume,
  renderText,
  NDJSONFramer,
  markRect,
  planCooling,
  collectWireOverLoopback,
} from './index.mjs';

test('桶导出齐全：原有 readInput 与新增内核 API 均可从 index.mjs 导入', () => {
  assert.equal(typeof readInput, 'function');
  assert.equal(typeof Station, 'function');
  assert.equal(typeof planStation, 'function');
  assert.equal(typeof assessResume, 'function');
  assert.equal(typeof renderText, 'function');
  assert.equal(typeof NDJSONFramer, 'function');
  assert.equal(typeof markRect, 'function');
  assert.equal(typeof planCooling, 'function');
  assert.equal(typeof collectWireOverLoopback, 'function');
});

test('solve() 一键返回台账、规划与报告，且报告文本含最终结论', async () => {
  const folder = new URL('./fixtures', import.meta.url).pathname;
  const out = await solve({ folder });
  assert.ok(out.station instanceof Station);
  assert.ok(out.plan.recommended);
  assert.equal(out.report.input.crossCheckEvents, true);
  assert.equal(out.report.seededChoices[1].valid, true);
  const text = renderText(out.report);
  assert.ok(text.includes('D1→Q(rot90, 完成t9/due10)'));
  assert.ok(text.includes('D2→P(rot0, 完成t8/due8)'));
  // solve 不改变原始夹具记录
  assert.equal(out.records.events.length, 6);
});

test('solve({useLoopback:false}) 仍可用文件解码 wire 完成对账', async () => {
  const folder = new URL('./fixtures', import.meta.url).pathname;
  const out = await solve({ folder, useLoopback: false });
  assert.equal(out.report.input.loopbackReplay, false);
  assert.equal(out.report.input.wireRecords, 6);
  assert.equal(out.report.seededChoices[0].valid, false);
});
