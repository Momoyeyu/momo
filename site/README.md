# momo 产品官网

VitePress 静态生成首页和帮助，自定义 Vue 主题负责交互。公开版、开发版演示与愿景需明确区分。玩家指南在仓库 `docs/usage/`，开发说明在 `docs/development/`。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm test:browser
```

构建输出为 `docs/.vitepress/dist/`，由同一个 Pages 工作流发布到 [momo 官网](https://momo.momoyeyu.com/)。浏览器测试启动独立的生产预览服务，覆盖桌面、窄屏、键盘、字体失败、reduced-motion、素材及子路径。已有 Chrome 时可使用 `MOMO_SITE_BROWSER_CHANNEL=chrome pnpm test:browser`。

## 组件与开发者入口

首页和帮助页的「开发者」入口打开 [组件文档与交互示例](https://momo.momoyeyu.com/ui/)。这里是同一官网下的静态文档，链接带 `target="_self"`，避免 VitePress 把组件深链当作站内 Markdown。文档使用中文。

1. 在 [momo-ui](https://github.com/Momoyeyu/momo-ui) 仓库用 `pnpm bundle` 生成同一版本的组件包和文档包。发布前在本地设置 `MOMO_UI_RELEASE_DIR` 指向该仓库的 `release/`，用待发布文件的 SHA-256 验证官网构建。
2. 在 `site/ui-release.json` 固定 GitHub Release 资产 ID 和 SHA-256，保留已有的安装包条目。构建时 `scripts/prepare-ui.mjs` 核验文件后，才将文档、原始安装包及版本清单放进 `docs/public/ui/`。首次构建需要联网和 `tar`。本地缓存位于 `node_modules/.cache/momo-ui/`。
3. 先部署并确认 `/ui/packages/momo-ui-版本号.tgz` 与 Release 逐字节一致，再升级 `app/frontend` 和 `site` 两处依赖及锁文件。pnpm 9 有时只写入下载地址。请用实际归档计算 SHA-512，核对两个锁文件的 `integrity` 一致。

旧 `/momo-ui/` 项目只为原有深链和 0.1.0 至 0.4.0 的历史下载提供兼容，不部署第二份文档。

主题颜色和字体沿用 `app/frontend/`。`docs/public/media/first-meeting.png` 来自默认形象、默认房间与示例对白的隔离演示截图，没有私人数据。素材及字体许可随网站提供。`tests/product.test.mjs` 检查本地字体、素材入口及文案边界。

只有验证过且已发布的安装产物才能作为下载链接。下载入口使用 `product-content.mjs` 中的公开版本页。更换发布版本时，同步核对三语文案与测试。

首页使用可触摸 / 键盘切换的重叠卡片与 20.25 秒无声实录（`momo-moments.webm`）。素材来自隔离演示环境，字幕是合成测试对白，使用游戏内的 K1 立绘、字幕和表情控制，不含个人记录或角色语音。仅视频播放需要时加载，离屏、切卡、页面隐藏时暂停；reduced-motion / Save-Data 默认展示静态封面，仍可主动播放。

首页的四个章节共用滚动进度。滚动回退时，星轨、记忆册和声波沿原路径还原。选择扩展图中的节点只切换示例说明，不修改应用设置。原声带保留一个音频元素，点击播放才请求媒体，暂停、缓冲和离屏时停止唱片转动。开启减少动态后，内容和控件仍然可用。

## 更新三语文案

- 首页故事、演示字幕和常见问题在 `docs/.vitepress/theme/product-copy.mjs`。字幕按 `ProductHome.vue` 中的媒体时间切换，换片时同步更新六处时间点和文案。检查暂停、跳转、窄屏和海报状态。英文或日文的示例对白要和原片表达同一件事。
- 帮助页分别读仓库里的 `docs/usage/`、`docs/usage/en/` 和 `docs/usage/ja/`。在源文档使用相对 Markdown 链接，例如 `[设置语音](tts.md)`。构建时 `scripts/prepare-help.mjs` 会转成对应语言的站内链接。三种语言的生成文件由 Git 忽略。
- 所有语言共用同一组章节 ID。增删或调整一节时同步更新三份源文档和 `prepare-help.mjs` 的锚点表。已经发布的 ID 要保留，这样旧书签和跨语言跳转能落在同一节。
- `tests/browser/guide-navigation.spec.mjs` 会验证 12 个静态帮助页面、旧版 `?lang=` 链接、页面切换、键盘和窄屏。发布后再核对安装包、官方模组和服务文档的外部链接。
