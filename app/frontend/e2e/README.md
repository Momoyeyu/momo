# 浏览器回归测试

Playwright 验证 Web 的 React 界面。必须指定隔离实例的 `MOMO_E2E_BASE_URL`；禁止连接玩家正在使用的实例。用例会修改配置与连续记录，不能依靠事后删除几条记录保证安全。

两套立绘随源码保存在 `frontend/public/portraits/`。先按[构建指南](../../../docs/development/migration.md)在 `resources/models/` 准备离线语音与检索模型。以下命令在仓库的 `app/` 目录运行。对话记录和置顶检索用例会启动 Pi，需要先生成 `harness/dist/cli.mjs`。

```sh
uv sync --project backend --frozen
npm --prefix harness ci --ignore-scripts
npm --prefix harness run build
npm --prefix plugin-host ci --ignore-scripts
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend exec playwright install chromium
```

使用仓库内的隔离启动器：

```sh
# 快速验证启动、标题和路由
node scripts/browser-e2e.mjs --smoke
# 完整浏览器回归（含立绘切换、内容模组、旧备份附件和数据库恢复）
node scripts/browser-e2e.mjs
```

启动器创建新的临时数据目录，预置合成会话与仅绑定回环地址的确定性模型服务，并显式设置 `MOMO_E2E_BASE_URL`。它禁用真实供应商 opt-in，不读取玩家配置；退出或中断时只清理自己启动的子进程。日志和 Playwright 证据默认保留在 `target/browser-e2e/`，临时数据路径会打印出来。端口占用会直接报错，不终止其他服务。

可用 `--api-port 7822 --web-port 5174` 调整端口、`--resources-dir PATH` 指定已准备的离线模型目录，或用 `--evidence-dir PATH` 指定证据目录。需要单独调试用例时，在自行启动的隔离实例上设置 `MOMO_E2E_BASE_URL`，再执行 `pnpm --dir frontend test:e2e`。真实 LLM / TTS 用例须单独 opt-in；真实浏览器模型用例另以 `MOMO_BROWSER_LLM_CONFIG` 指向私有测试配置 YAML，不默认读取玩家配置。不要将私人配置和会话放进测试产物。

在全新的临时资料中验证首次模型连接失败时，运行 `MOMO_RUNTIME_SMOKE=1 node scripts/browser-e2e.mjs --fresh-profile --spec e2e/21-runtime-meeting.spec.ts`。

真实表演用例从标题页启动。每条测试提示都使用独立的临时资料，同一次见面的消息、心跳和展示回执共享一个协调器。使用 `MOMO_REAL_CASES` 指定逗号分隔的场景 ID 可以只复测部分场景。完整验收要移除此过滤条件。每个场景单独计时，每次等待聊天回包最多 110 秒，等待播放结束最多 45 秒。报告保留角色、动作、实际画稿与请求到读取完整回包的耗时。模型选择错误会集中报告并使整项测试失败，传输失败或渲染器拒绝动作时立即停止。只在专用隔离实例上运行，使用专用测试配置并关闭跟踪，避免把供应商凭据写进测试记录。

桌面安装包另行运行 `pnpm test:native`，核对签名、独立资料和退出后的进程回收。

`21-runtime-meeting.spec.ts` 需要额外设置 `MOMO_RUNTIME_SMOKE=1`，直接使用真实 Python 协调器，不由页面拦截模拟见面接口。分别准备未配置的新资料和已有合成对话的资料，覆盖错误 API 拦截、多窗口独占、设置 / 历史刷新续接。默认的合成套件通过不能替代这组运行时检查。
