import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("同支架证据与独立证据分别出现，候选锁定范围可重叠。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(records.channels.imu.family,records.channels.radio.family);
  assert.notEqual(records.channels.imu.family,records.channels.coach.family);
  assert.notEqual(records.events[5].boot,records.events[6].boot);
});
