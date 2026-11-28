# sre-incident-impact-budget-validator

验证事故影响、错误预算和通知建议。

**本工具只分析离线事件。** 它读取事后导出的 JSON 事件日志（请求量、失败归因、
恢复与通知记录），不连接任何线上系统、不采集实时指标、不发送真实通知。所有结论
仅用于事故复盘与预算核算。

## 环境

- Node.js >= 24.16.0（无第三方依赖）

## 使用

```bash
node bin/incident-impact.js examples/incident.json
```

或在代码中调用：

```js
import { evaluateIncident } from './src/index.js';

const report = evaluateIncident(input);
// report.services            分服务影响与预算消耗
// report.global              全局影响（共享根因去重、重试去重）
// report.notificationAdvice  通知建议（缺失 / 延迟）
```

## 输入

| 字段 | 说明 |
| --- | --- |
| `window` | 分析窗口 `{ start, end, bucketMinutes }`，时间戳支持毫秒或 ISO 字符串 |
| `services` | 服务列表：`id`、`dependsOn`（依赖）、`slo.target` |
| `customerTiers` | 客户分层：`weight`（影响权重）、`notifyThreshold`（通知阈值） |
| `traffic` | 请求量事件：`{ ts, service, tier?, requests }` |
| `failures` | 失败归因：`{ ts, service, tier?, requests, rootCause?, retryAttempts? }` |
| `retries` | 跨服务重试放大：`{ ts, from, to, attempts, failures }` |
| `recovery` | 恢复事件：`{ ts, rootCause? 或 service?, fraction }`，可分阶段 |
| `history` | 历史预算消耗：`{ service, consumedFraction }`（0-1） |
| `notifications` | 实际发送的通知：`{ ts, tiers?, services?, channel? }` |

## 计算模型

- **共享根因**：多个服务以同一 `rootCause` 上报失败时，根因只聚合一次并标记
  `shared`；全局影响按逻辑请求求和，不会因为某个服务预算先耗尽而低估全局影响。
- **重试放大**：`retryAttempts` 与 `retries` 事件衡量放大系数
  （尝试数 / 逻辑请求数）；下游因重试产生的失败在全局聚合时去重，避免重复计数。
- **部分恢复**：恢复事件按 `(1 - fraction)` 连乘缩放其后的失败，支持
  50% → 100% 这类分阶段恢复。
- **历史预算**：`history.consumedFraction` 与本次事故消耗相加得到
  `totalConsumed`，≥ 1 即预算耗尽；`overBudgetIntervals` 给出累计消耗越过
  100% 的时间区间及峰值燃烧倍数。
- **通知建议**：按客户分层比较影响比例与 `notifyThreshold`，对照实际通知输出
  `missing`（未通知）或 `late`（延迟通知）建议及严重度。

## 输出

- `services[]`：错误率、预算消耗（本次 / 历史 / 合计）、是否耗尽、超额区间、重试放大系数
- `global`：全局错误率、分客户分层影响、加权影响分、重试放大汇总、根因列表
- `notificationAdvice`：通知建议、受影响服务、已耗尽服务、缺失 / 延迟统计

## 测试

```bash
node --test
```

覆盖共享依赖根因聚合、重试放大与去重、分阶段部分恢复、历史预算耗尽、
通知缺失 / 延迟判定。
