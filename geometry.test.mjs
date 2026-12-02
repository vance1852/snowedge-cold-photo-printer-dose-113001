import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  markRect,
  rotateSize,
  rotateRect,
  transformOrder,
  fitPrintable,
  coversRows,
  mergeRanges,
  unionLength,
} from './geometry.mjs';

const records = JSON.parse(await readFile(new URL('./fixtures/records.json', import.meta.url), 'utf8'));

test('标记区按两个对角角点解析为半开矩形（D1 编号在底边最后一行）', () => {
  assert.deepEqual(markRect(records.orders.D1.mark), { x0: 0, y0: 6, x1: 3, y1: 7 });
  assert.deepEqual(markRect(records.orders.D2.mark), { x0: 0, y0: 0, x1: 2, y1: 1 });
});

test('旋转 90° 交换外框尺寸，与锚点测试的 toReversed 一致', () => {
  assert.deepEqual(rotateSize(records.orders.D1.size, 0), [6, 7]);
  assert.deepEqual(rotateSize(records.orders.D1.size, 90), [7, 6]);
  assert.deepEqual(rotateSize(records.orders.D1.size, 180), [6, 7]);
  assert.deepEqual(rotateSize(records.orders.D1.size, 270), [7, 6]);
  assert.deepEqual(records.printers.Q.printable, records.orders.D1.size.toReversed());
});

test('D1 不旋转直接上 Q 会在进纸向溢出并裁掉底边编号', () => {
  const native = transformOrder(records.orders.D1, 0);
  const onQ = fitPrintable(native, records.printers.Q.printable);
  assert.equal(onQ.fits, false);
  assert.deepEqual(onQ.overflow, { x: 0, y: 1 });
  assert.equal(onQ.markOutside, true);

  const rotated = transformOrder(records.orders.D1, 90);
  assert.deepEqual([rotated.width, rotated.height], [7, 6]);
  const fit = fitPrintable(rotated, records.printers.Q.printable);
  assert.equal(fit.fits, true);
  assert.equal(fit.markOutside, false);
  // 底边编号旋转后落到新坐标系左侧第 0..1 行（y 向 [0,3) 的标记）
  assert.deepEqual(rotated.mark, { x0: 0, y0: 0, x1: 1, y1: 3 });
});

test('D1 原生版式恰好落入 P 的可印外框', () => {
  const layout = transformOrder(records.orders.D1, 0);
  assert.equal(fitPrintable(layout, records.printers.P.printable).fits, true);
});

test('不允许旋转的订单请求旋转会被拒绝', () => {
  const d2 = { ...records.orders.D2, rotate: false };
  const layout = transformOrder(d2, 90);
  assert.equal(layout.allowed, false);
});

test('行区间覆盖判定按半开区间与并集工作', () => {
  assert.equal(coversRows([[0, 4]], 0, 7), false);
  assert.equal(coversRows([[0, 4], [4, 7]], 0, 7), true);
  assert.equal(coversRows([[0, 4]], 6, 7), false); // [0,4) 不含第 6 行
  assert.equal(coversRows([[3, 7]], 6, 7), true);
  assert.deepEqual(mergeRanges([[0, 4], [4, 7], [10, 12]]), [[0, 7], [10, 12]]);
  assert.equal(unionLength([[0, 4], [4, 7]]), 7);
});

test('180° 旋转后标记回到对侧且仍在框内', () => {
  const r = rotateRect(markRect(records.orders.D1.mark), [6, 7], 180);
  assert.deepEqual(r, { x0: 3, y0: 0, x1: 6, y1: 1 });
});
