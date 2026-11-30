import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("一单只打印前四行，未达必需底边，异机可通过旋转匹配外框。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.ok(records.events[1].rows[1]<records.orders.D1.mark[1][1]);
  assert.deepEqual(records.printers.Q.printable,records.orders.D1.size.toReversed());
});
