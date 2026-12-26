# momo 本地后端

桌面版通过私有管道接收命令。独立开发服务器通过 FastAPI 复用相同的会话、工具和存档服务。宿主负责执行已获许可的插件操作，Pi 负责编排对话和工具调用。运行边界见[模块索引](../../docs/development/module-refactor.md)。

## 记忆检索

[检索服务](app/services/memory.py) 控制受众和排序。只有检索或补建索引需要向量时，[本地客户端](app/core/embed.py) 才启动一个 [E5 进程](app/core/e5.py)。应用复用同一份后端可执行文件和模型。分词器首次加载会长时间占用 Python 解释器锁，单独的解释器让插件心跳和界面请求可以继续执行。

- 管道一次只发送一段文本和 `query` 或 `passage`。进程不打开用户库、不接收模型密钥、不启用网络服务。先核验资源清单，再生成 384 维单位向量。
- 查询和索引串行复用一个模型，推理期间释放数据库锁。写回前检查连接、索引代际和原文。查询取回向量后重新核对可见范围。前台检索为排队和编码合计预留 1.5 秒。超时就按词面查找，已开始的模型加载继续，迟到结果不会覆盖这次答复。
- 进程无响应、异常退出或返回无效数据时，允许按词面检索。应用停止时先打断阻塞中的推理，再回收索引线程。资源状态查询不会触发加载。

## 验证

在 `app/backend` 下运行，使用临时测试存档。真实资源测试需要已准备的 `app/resources/models`。

```sh
uv sync --frozen
.venv/bin/python -m pytest -q
MOMO_RESOURCES_DIR="$PWD/../resources/models" MOMO_TEST_BUNDLED_MODEL=1 .venv/bin/python -m pytest -q tests/test_embedding_model.py
MOMO_RESOURCES_DIR="$PWD/../resources/models" .venv/bin/python scripts/benchmark_embedding.py
```

修改接口后运行 `.venv/bin/python scripts/export_openapi.py` 和 `(cd ../frontend && node scripts/gen-api.mjs)`。浏览器回归使用 `node ../scripts/browser-e2e.mjs` 启动独立实例。请勿复用桌面正式存档或将开发服务器暴露到公网。
