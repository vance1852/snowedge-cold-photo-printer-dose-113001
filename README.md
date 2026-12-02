# 夜场自助照片的打印裁边与余热重排

`fixtures/program.txt` 保存源声明或示例规程。`fixtures/records.json` 保存与之对应的合成工位或业务记录。

## 交换约定

size、mark、stock 用半开位置范围描述。`size=[宽, 进纸向行数]`；`mark=[[x0,y0],[x1,y1]]` 是不可裁标记区域的两个对角角点（归一化为半开矩形）。rotate 可旋转方向（0/90/180/270，单位顺时针角度）。queue 是收件，feed 为实耗纸段，cut 与 issued 表示实见。heat 是已实际累积热量。restart 后不重置物理余热。

`fixtures/wire.json` 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 `node --test` 核对全部测试（含输入、回环通信、几何、热量、对账与规划），运行 `node input.mjs` 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。

## 本地打印联调系统

在读取入口之上实现了完整的站房对账与重排内核（全部 ESM、零依赖）：

| 模块 | 职责 |
| --- | --- |
| `input.mjs` | 按 manifest 校验 `program.txt`/`records.json` 原始字节并读取（原有入口，保持不变） |
| `wire.mjs` | NDJSON 增量分帧（任意分片边界）、wire.json 解码、回环 TCP 重放收报、通用 TCP NDJSON 读取 |
| `geometry.mjs` | 半开区间/矩形、mark 角点解析、90° 整数倍旋转与标记变换、可印外框/裁边判定、行覆盖判定 |
| `heat.mjs` | 累计热量（浅色排不归零）、按 `decay` 的 tick 衰减、跨重启余热推算、冷却窗最小插窗优化与候选预算评估 |
| `station.mjs` | 事件溯源台账（queue/feed/cancel-ack/cal-strip/cut/restart/issued）、纸段与订单对账、可领作品/已耗纸段/站房处置查询、资料目录一键装载（含 wire 回环与双通道一致性核对） |
| `planner.mjs` | 候选方案评估、设备×朝向枚举、冷却窗/延后排程、续印缺段决策、跨设备全局排程搜索、排程→合成事件 |
| `report.mjs` | 结构化报告模型与中文终端报告渲染 |
| `index.mjs` | 库桶导出与 CLI：`node index.mjs [--json] [--folder <dir>] [--now <tick>]` |

### 运行

```bash
node --test          # 全部 46+ 个测试
node input.mjs       # 资料摘要（原有）
node index.mjs       # 跑通：资料核验 → 回环接入 → 对账 → 重排 → 中文报告
node index.mjs --json
node index.mjs --folder /path/to/copy-of-fixtures --now 7
npm test             # 等价于 node --test
npm start            # 等价于 node index.mjs
```

作为库使用：

```js
import { solve, Station, planStation, assessResume } from './index.mjs';
const { report, plan } = await solve(); // 默认读取 ./fixtures
console.log(report.queries.claimableWorks);
```

### 本轮夹具的确定性结论

决策时钟取事件 `at` 与 `cut.received` 的最大值 `now=t7`：

- **D1/p11（P）**：实进纸 `stock=rows=[0,4)`、实见热量 9@t3，随后 `cancel-ack@t4`、`cut@t5`（`received=7`）、P `restart@t6`。D1 版式 6×7，底边编号标记矩形为 `x[0,3) y[6,7)`（标记行 `[6,7)`）。实见行并集只到 `4`，版面与标记均未覆盖，且纸段已裁切离机 → 判定 `partial-cut / void-waste`：p11 退废、原待领纸段作废，4 段已耗纸与历史热量保留台账；当前**无任何可领作品**。取消与重启都不抹除这些事实，余热按 `9 - decay1*(7-3)=5` 续算。
- **候选 P / rot0 / coolFor=3（D1）**：版式与纸幅（分配 `[4,11)`）可行，但初始余热 5 叠加连续深色双 5 排，第二排前至少需要 5 tick 冷却（预算仅 3）；无约束最优需 6 tick，最早 t13 完成，错过 `due=10` → 不可行。
- **候选 Q / rot90 / coolFor=2（D1）**：Q 经 `cal-strip@t5` 回读有效外框 `[7,6]`，恰好等于 D1 旋转 90° 后的外框，底边标记随之转到框内；纸段分配 `[0,6)`；热量序列在第 2 排前插入 2 tick 冷却（Q decay=2，热量 5→1），各排峰值 `[5,6,7]` 均不越 `heatLimit=7`；t9 完成，满足 `due=10` → **采纳**。
- **D2（下一张订单，`due=8`，不可旋转）**：交 P 原生 5×6，接续纸幅 `[4,10)`；P 残余热量 5 下在第 3 排前插 1 tick 冷却，峰值 `[7,9,10]` 不越限，t8 恰好准时。
- **全局并行排程**：`D2→P(rot0, t8)` 与 `D1→Q(rot90, t9)` 同时满足版式范围、剩余纸幅、热量兑现与最迟取片；同一设备串行两单会因热量/时限恶化而被搜索排除。
- 推荐排程只是计划：只有把新作业的真实 `feed` + 覆盖标记区的 `cut/issued` 回灌台账后，`Station.claimableWorks('D1'|'D2')` 才会出现对应可领作品（见 `station.test.mjs` 的逐步回灌演练）。
- 若停机时纸段尚未裁切且是从行 0 开始的前缀，`assessResume` 会按缺段长度、接续纸幅、残余热量与 due 判定 `resume-missing-rows`；已裁切则一律 `void-and-reprint`。

## 测试文件

- `input.test.mjs` / `records.test.mjs` / `wire.test.mjs`：随脚手架提供的原始锚点测试，保持通过。
- `geometry.test.mjs`、`heat.test.mjs`、`wire-client.test.mjs`、`station.test.mjs`、`planner.test.mjs`、`cli.test.mjs`：本系统的规格测试，覆盖上述全部规则与端到端演练。
