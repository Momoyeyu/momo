# app/AGENTS.md

- frontend/ 是 React 游戏界面；harness/ 运行 Pi 的模型及工具循环；backend/ 负责会话、领域授权与玩家数据；plugin-host/ 持有原生连接和执行生命周期；desktop/ 负责窗口、单实例、受控子进程与发布打包。
- 以迁入的已验收行为和测试为基线，不恢复 app/web 或旧 Rust API。
- 新增 MOMO_ 配置同步 app/.env.example、docs/development/configuration.md。
- runtime API 必须覆盖 REST、SSE、WS、上传、探测和资源访问；桌面令牌不进入 URL、普通日志或用户配置。
- 开发数据、冻结构建输入与安装资源分别存放，不复用用户真实数据库做测试。

- frontend/、backend/、harness/、plugin-host/ 的维护入口是本仓库。migration/web-source.json 保留源码收拢时的来源和文件哈希，构建与测试从本仓库读取当前文件。
