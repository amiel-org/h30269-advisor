# 决策台改版原型（阶段 1）

只包含组合页首屏，文件在 `static/v2/`，不影响线上三个页面。

- 预览：`python -m http.server 8797`，打开 `http://127.0.0.1:8797/static/v2/portfolio.html`
- 数据：`fixtures/portfolio-dashboard.json` 是 2026-12-05 从内网 `10.0.64.161:8888` 抓取的固定样例，页面顶部标注“原型 · 固定样例”。阶段 2 改为读取真实接口。
- 规则：仓位计算直接调用 `/static/portfolio-position.js`，模型、配置、接口都没动。
- 动效：数值滚动、结构条形变、窗口条、档位滑块、标签切换、发财树摇摆、记录执行时落金币和财神提示；系统开启“减少动态效果”时全部停用，右上角“喜庆”按钮可关闭装饰。
- 资产：`assets/caishen.png` 由 DOUDOUWA `gpt-image-2.6-flare` 生成后抠图；发财树是手写 SVG。
