# 决策台改版（阶段 1–3）

三个页面都在 `static/v2/`，由 `server.mjs` 和 `cloudflare/worker.js` 路由到新页面，旧页面保留在 `-legacy` 路径。

| 新页面 | 旧页面 |
|---|---|
| `/portfolio`、`/desk` | `/portfolio-legacy` |
| `/hs300` | `/hs300-legacy` |
| `/` | `/dividend-legacy` |

- 数据：三个页面都读取真实接口（`/api/portfolio/dashboard`、`/api/hs300/dashboard`、`/api/hs300/etf-flows`、`/api/dashboard`）。`fixtures/portfolio-dashboard.json` 只在 `?fixture=1` 时使用。
- 建议金额由共用仓位计算器产生。组合页默认显示收盘计划，盘中报价只用于测算。
- 组合页保存实仓和成交，每笔可分开录入成交日、金额和费用。卖出款可选待到账，资金可用时手动转入可用现金。同资产同向的建议按已确认交易日冷却。独立页分别保存各自的试算数据。
- 一年预期：沪深300页「从空仓起算的真实一年预期」由 `cloudflare/hs300-year-expectation.mjs` 生成到 `static/v2/hs300-year-expectation.json`，测试会重算比对，防止与规则脱节。
- 动效：数值滚动、结构条形变、窗口条、档位滑块、标签切换、发财树摇摆、记录执行时落金币和财神提示；系统开启“减少动态效果”时全部停用，右上角“喜庆”按钮可关闭装饰。
- 资产：`assets/caishen.png` 由 DOUDOUWA `gpt-image-2.6-flare` 生成后抠图；发财树是手写 SVG。
