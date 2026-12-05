# 决策台改版（阶段 1–3）

三个页面都在 `static/v2/`，由 `server.mjs` 和 `cloudflare/worker.js` 路由到新页面，旧页面保留在 `-legacy` 路径。

| 新页面 | 旧页面 |
|---|---|
| `/portfolio`、`/desk` | `/portfolio-legacy` |
| `/hs300` | `/hs300-legacy` |
| `/` | `/dividend-legacy` |

- 数据：三个页面都读取真实接口（`/api/portfolio/dashboard`、`/api/hs300/dashboard`、`/api/hs300/etf-flows`、`/api/dashboard`）。`fixtures/portfolio-dashboard.json` 只在 `?fixture=1` 时使用。
- 规则：仓位计算直接调用 `/static/portfolio-position.js`、`/static/hs300-position.js`、`/static/h30269-position.js`，模型、配置、接口都没动。
- 执行记录：点“我已执行”后填实际成交金额（方向可改），确认后回写持仓并记一条记录，可撤销；同向 5 个交易日内会提示冷却。
- 动效：数值滚动、结构条形变、窗口条、档位滑块、标签切换、发财树摇摆、记录执行时落金币和财神提示；系统开启“减少动态效果”时全部停用，右上角“喜庆”按钮可关闭装饰。
- 资产：`assets/caishen.png` 由 DOUDOUWA `gpt-image-2.6-flare` 生成后抠图；发财树是手写 SVG。
