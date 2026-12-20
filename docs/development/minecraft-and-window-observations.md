# Minecraft 与窗口观察

[玩家指南](../usage/game-observation.md) · [窗口协议](../../app/backend/app/services/game_window.py) · [增强组件](../../app/plugin-host/minecraft-fabric/README.md)

版本依赖来自 Fabric 组件的游戏类、映射和加载器。窗口模式只用 macOS 提供的窗口信息、屏幕像素和输入事件。两条路径共用 momo 的 Pi 会话。玩家明确选择一种，两者互斥，失败时不自动改用另一种。

## 一次窗口操作

```mermaid
sequenceDiagram
  actor P as 玩家
  participant UI as 手柄菜单
  participant B as Python 授权与观察
  participant H as 插件宿主与 Swift
  participant M as Pi 与模型
  P->>UI: 选择游戏窗口与本次操作权限
  UI->>B: 选择票据和当前会话
  B->>H: 复核进程、窗口、屏幕权限
  H-->>B: 绑定标识
  P->>M: 向前走一步
  M->>B: computer_observe
  B->>H: 仅捕获选中窗口
  H-->>B: 概览、画面版本、活动状态
  B-->>M: 下一次推理使用这张图
  opt 获得短时操作许可并看过有效画面
    M->>B: computer_action game + version
    B->>H: 消耗版本，发送有时限的输入
    H->>H: 再查焦点、准星和真人输入
    H-->>B: 已派发或已中断
    B-->>M: 结果尚未验证
    M->>B: computer_observe changes + 原版本
    B-->>M: 未变化回执、局部变化或新概览
  end
  P->>UI: 停止陪玩
  UI->>B: 结束指定代次
  B->>H: 撤销绑定并释放按键
```

**谁能控制。** 只有本机玩家能打开窗口选择器。列表仅显示标题和选择所需信息。选择票据有效期五分钟，绑定窗口号、进程号、进程启动时间、可执行文件、授权版本和会话。模型看不到票据、可执行路径或系统窗口编号。标题只是界面标签，画面文字按外部内容处理。普通 CU、浏览器和整屏观察都不能在游戏共享中扩权。停止后，这一轮对话也不能借同名工具换到桌面。

**什么能发给模型。** [工具投影](../../app/backend/app/services/computer_tools.py) 在调用前预留上下文预算，发送前再次验证授权。像素只进入一次推理，持久记录保留工具回执。切换目标、换会话、停止或模型配置变化都会阻止旧画面继续用于操作。

| 读取方式 | 本机处理 | 可以依据这次读取移动吗 |
| --- | --- | --- |
| `status` | 只查状态，不截图 | 否 |
| `overview` | 默认概览，长边最多 512 像素 | 符合全部条件时可以 |
| `window` | 查看全窗细节，预算允许时长边最多 1536 像素 | 符合全部条件时可以 |
| `region` | 按上张图坐标映射到原图，在本机裁剪 | 否 |
| `changes` | 比较原始像素块，没变化只回元数据。基线不存在时返回新概览 | 需要重新明确查看全窗或概览 |

**何时放行。** 每次新动作都需要最近 15 秒内、同一轮中实际送达模型的画面。工具调用同批返回的参数不可能引用尚未展示的图片。窗口在前台、准星可辨、鼠标居中且玩家未在操作时才能尝试移动。原生侧再检查窗口身份、显示几何、辅助功能和输入事件计数。只向绑定进程发按键或相对视角变化，不抢焦点。按键释放有单独的监护进程。结果不明时阻止本轮重试。`executed` 只代表输入完成，不能用它推断抵达目标。

## 动作与观察的节奏

窗口模式的模型指定一次相对视角总量和时长。原生调度器从 599 段真人转头中估计一条归一化行程曲线，使用经过时间查表。一次 12 毫秒的调度间隔不要求一次模型请求。以水平方向为例，给定总量 $D$、持续时间 $T$ 和累计行程 $p$，第 $i$ 次只发增量

$$
d_i=\operatorname{round}(D\,p(t_i/T))-\operatorname{round}(D\,p(t_{i-1}/T)).
$$

端点为 0、1，未中断时增量之和恰好为 $D$。这避免小幅负向动作因逐帧取整而丢失位移。输入事件的总量相同仍可能因游戏灵敏度、帧率或鼠标加速而得到不同角度。采样间隔超过 80 毫秒时中止，不用一次大跳动追上进度。

拟合使用 [VPT 公开动作记录](https://github.com/openai/Video-Pre-Training#contractor-demonstrations) 的 [14 份固定输入](https://github.com/Momoyeyu/momo-plugin/blob/master/minecraft/training/turn-sources.json)。分段和筛选与 [stride-sweep.py](https://github.com/Momoyeyu/momo-plugin/blob/master/minecraft/training/stride-sweep.py) 相同。对每段用实际毫秒时间归一化，插值到 21 个等距时刻，取累计水平角路程比例的逐点中位数。和匀速对照，在另 8 份录像的 368 段上，内部 19 个时刻的平均绝对误差由 0.1201 降至 0.0952。三次平滑插值为 0.0967，尾部 P95 为 0.1976，略优于拟合曲线的 0.2018。指标只描述时间形状，大转头的轨迹拟合无法证明短距离微调也更自然。

Fabric 模式把连续动作交给游戏刻。模型按需读取实体、体征或地形。需要具体画面时再请求场景或中心特写。目标 ID 必须来自本轮已交付的可见实体。Pi 提交任务后由本地监视器维护执行租期和通知，聊天与执行可以重叠。事件查询本身不得续租。

[步态策略](../../app/plugin-host/minecraft-fabric/src/main/java/dev/momo/task/StridePolicy.java) 将距离、接近速度、转向残差离散为 $42\times19\times11$ 个状态，每个状态存一个动作。用离线价值迭代求解，运行时只查表。短途平地和可见目标跟随可选滑行、步行、疾跑、斜行或侧移。客户端每刻复核路径和玩家输入，路况变化时交回导航器。进入目标格并满足制动约束后才确认到达。[训练与版本校验](https://github.com/Momoyeyu/momo-plugin/tree/master/minecraft/training) 随增强模组维护。

## 复验

- [Python 边界与 Pi 回归](../../app/backend/tests/test_game_window.py) 测试窗口换代、授权变化、重复版本、结果未知和跨回合隔离。
- [宿主测试](../../app/plugin-host/test/game-window.test.mjs) 与 [非投递式 Swift 测试](../../app/plugin-host/test/native-game-control.test.mjs) 检查实际调度器、转向误差、停止、按键释放和异常退出。模拟驱动不投递系统事件。
- [浏览器交互](../../app/frontend/e2e/66-minecraft-window.spec.ts) 覆盖无模组、识图关闭、窗口替换、模组切换、权限取消和桌宠停止。它不能代替签名应用与真实游戏的验证。
- 真机需分别记录操作系统、游戏版本、前台状态和实际位移。已验证的原版 macOS 路径包括选窗、像素和停止。另在独立虚拟显示器对原版 1.20.4、26.3 回放了同一 Swift 调度器输出。最后一步由 Linux 测试驱动完成，不能据此确认 macOS 辅助功能输入可用。
