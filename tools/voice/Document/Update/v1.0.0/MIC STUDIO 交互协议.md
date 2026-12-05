# MIC STUDIO 交互协议 v1

小唐助手和 MIC STUDIO 工作台是同一应用实例的两个窗口。助手通过按钮打开工作台，关闭工作台时可以继续使用助手。只有工作台持有 WebHID 会话。助手的收音指示来自现有语音采集流。

## 参数读写

Python 语音流水线向本次会话的本机执行器调用 `GET /state`、`POST /apply` 和 `POST /undo`。执行器绑定临时环回端口，每次启动生成独立的 Bearer 令牌。Qwen 每轮推理前读取工作台的参数快照。用户消息首行沿用降噪、压缩、限制器、噪声门和七段 EQ 增益的格式，其余参数以工程量放在下一行。相对调参、确认和撤销使用同一个执行器契约。

执行器通过父子进程 IPC 向 Electron 主进程发送请求。主进程把请求转给工作台渲染进程，并按请求 ID 路由结果。WebHID、工程量换算和设备回读仍由工作台处理。

| 请求 | 参数与返回值 |
| --- | --- |
| `{ v: 1, op: "read" }` | 返回 `{ target, channel, params, bands }`。参数沿用语音白名单中的 44 项可写标量和 7 段 EQ 的 28 个字段。`bands` 提供 7 段增益的数组视图。数值均为工程量。 |
| `{ v: 1, op: "write", target, writes, bands }` | 标量用 `{ id, value }`，EQ 用 `{ band, field, value }`，段号从 1 开始。工作台调用 AppStore 的现有调参入口。设备通道按原参数队列发送写入，等待保存窗口后回读涉及的地址。演示通道返回工作台当前快照。 |

`target` 对应当前工作台的参数会话。切换通道、掉线、重新同步或重新加载工作台都会更换会话。执行器用该标识绑定 Qwen 计划、确认、回读失败后的回滚和撤销，避免把旧会话的改动应用到新会话。连接、同步、固件升级期间及设备异常时，工作台返回参数通道不可用。

## Windows 启动

| 启动器 | 窗口内容 |
| --- | --- |
| `Start-Voice.cmd` | 语音状态、收音反馈和「打开 MIC STUDIO」 |
| `Start-Voice-Debug.cmd` | 语音窗口和调试台。调试台按处理顺序显示识别文本、规则或 Qwen 的解析过程、调音意图，以及参数的前后值和回读结果。 |

调试台消费流水线发出的结构化事件，相邻阶段会实时更新。推理服务和流水线的运行日志留在 `artifacts/voice`。

仓库版启动器使用现有 Node.js 24、语音 Python 环境和本地模型，沿用 `start.cmd app` 的构建和启动流程。如 Windows 拦截双击 `.cmd`，在仓库根目录运行 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start.ps1 app -Voice assistant`，调试模式把 `assistant` 换成 `debug`。

离线交付包由 `scripts/dist-voice-mvp.ps1` 生成，自带两种启动器与对应版本的 MIC STUDIO。请用该包中的工作台连接设备。独立运行的旧版本使用各自的应用实例。
