// 夜场照片终端 · 本地打印联调入口（Node.js 24 + 标准库，ESM）。
//
// 用法：
//   node index.mjs                 # 读取 fixtures，跑通回环报文接入、对账与重排，打印中文报告
//   node index.mjs --json          # 输出结构化报告 JSON
//   node index.mjs --folder <dir>  # 指定同结构资料目录（含 manifest/program/records/wire）
//   node index.mjs --now 7         # 覆盖决策时钟
//   node input.mjs                 # 原有资料摘要入口（保持不变）
//
// 作为库：
//   import { solve, Station, planStation, ... } from './index.mjs';

import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';

export * from './input.mjs';
export * from './wire.mjs';
export * from './geometry.mjs';
export * from './heat.mjs';
export { Station, loadStationFromFolder } from './station.mjs';
export {
  buildJobSchedule,
  evaluateChoice,
  orderOptions,
  planStation,
  planToEvents,
  planToCommandEvents,
  rotationOptions,
  assessResume,
} from './planner.mjs';
export { buildReport, renderText } from './report.mjs';

import { loadStationFromFolder } from './station.mjs';
import { planStation } from './planner.mjs';
import { buildReport, renderText } from './report.mjs';

const moduleDir = dirname(fileURLToPath(import.meta.url));

export function defaultFixtureFolder() {
  if (existsSync(join(process.cwd(), 'fixtures', 'records.json'))) {
    return join(process.cwd(), 'fixtures');
  }
  return join(moduleDir, 'fixtures');
}

/**
 * 一键联调：核验资料 → 回环接入 wire → 构建台账对账 → 规划重排 → 装配报告。
 * @param {object} [options]
 * @param {string} [options.folder] 资料目录
 * @param {number} [options.now] 决策时钟
 * @param {boolean} [options.useLoopback] 是否跑真实回环 TCP 重放（默认 true）
 */
export async function solve(options = {}) {
  const folder = options.folder ?? defaultFixtureFolder();
  const ctx = await loadStationFromFolder(folder, {
    now: options.now ?? null,
    useLoopback: options.useLoopback !== false,
  });
  const plan = planStation(ctx.station, options.plan ?? {});
  const report = buildReport(ctx, plan);
  return { ...ctx, plan, report };
}

async function main(argv = process.argv.slice(2)) {
  const args = { json: false, folder: null, now: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--folder') args.folder = argv[++i];
    else if (a.startsWith('--folder=')) args.folder = a.slice('--folder='.length);
    else if (a === '--now') args.now = Number(argv[++i]);
    else if (a.startsWith('--now=')) args.now = Number(a.slice('--now='.length));
    else if (a === '--help' || a === '-h') {
      console.log('用法: node index.mjs [--json] [--folder <dir>] [--now <tick>]');
      return;
    } else {
      console.error(`未知参数 ${a}`);
      process.exitCode = 2;
      return;
    }
  }
  const { report } = await solve({
    folder: args.folder ?? defaultFixtureFolder(),
    now: Number.isFinite(args.now) ? args.now : null,
  });
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderText(report)}\n`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(err => {
    console.error(`联调失败：${err?.stack ?? err}`);
    process.exitCode = 1;
  });
}
