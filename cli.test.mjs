import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));
const entry = join(root, 'index.mjs');

function runCli(args = []) {
  return runScript('index.mjs', args);
}

function runScript(script, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, script), ...args], { cwd: root });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

test('node index.mjs 输出中文联调报告且退出码 0，包含关键结论', async () => {
  const { code, stdout, stderr } = await runCli();
  assert.equal(code, 0, stderr);
  assert.ok(stdout.includes('夜场照片终端'));
  assert.ok(stdout.includes('p11'));
  assert.ok(stdout.includes('void-waste') || stdout.includes('退废'));
  assert.ok(stdout.includes('Q / rotation=90 / coolFor=2'));
  assert.ok(stdout.includes('D2→P(rot0, 完成t8/due8)'));
  assert.ok(stdout.includes('D1→Q(rot90, 完成t9/due10)'));
  assert.ok(stdout.includes('可领作品：无'));
  assert.ok(!stderr.includes('联调失败'));
});

test('node index.mjs --json 输出可解析的结构化报告，关键字段正确', async () => {
  const { code, stdout, stderr } = await runCli(['--json']);
  assert.equal(code, 0, stderr);
  const report = JSON.parse(stdout);
  assert.equal(report.input.manifestVerified, true);
  assert.equal(report.input.loopbackReplay, true);
  assert.equal(report.input.crossCheckEvents, true);
  assert.equal(report.clock.now, 7);
  const validSeeds = report.seededChoices.filter(c => c.valid).map(c => `${c.choice.printer}:${c.choice.rotation}`);
  assert.deepEqual(validSeeds, ['Q:90']);
  const jobs = report.globalPlan.recommended.jobs;
  assert.deepEqual(jobs.map(j => [j.order, j.device, j.rotation, j.timing.completionTick]),
    [['D2', 'P', 0, 8], ['D1', 'Q', 90, 9]]);
  assert.equal(report.queries.claimableWorks.length, 0);
  assert.equal(report.queries.consumedSegments[0].verdict.status, 'void-waste');
  // JSON 中所有热量峰值都不越限
  for (const j of jobs) {
    assert.ok(j.heat.peaks.every(p => p <= j.heat.limit + 1e-9));
  }
});

test('node input.mjs 摘要入口保持可用', async () => {
  const { code, stdout, stderr } = await runScript('input.mjs');
  assert.equal(code, 0, stderr);
  assert.ok(stdout.includes('"bytes"'));
  assert.ok(stdout.includes('fields'));
  assert.equal(stderr, '');
});
