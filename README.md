# Magpie 模型指纹优选插件 (`magpie-fingerprint-guard`)

自动检测 Magpie 供应商的模型指纹，**按顺序逐个探测候选模型**：一旦某个候选与目标模型的指纹匹配度达到阈值（默认 **80%**），**立即停止后续探测并自动锁定切换**；否则自动检测下一个候选，直到找到达标模型。

> 适用场景：例如你在 Magpie 里接了 10 个 `gpt-6.3a` 渠道/中转站/账号，担心部分渠道“偷梁换柱”或降智。把它们放入同一个优选池，插件会从第 1 个开始顺序校验指纹，第一个达到 ≥80% 的立刻投入使用，既保证真实性又避免浪费其余 9 个渠道的检测额度。

## 架构设计

单个零运行时依赖的 Magpie 双模插件包（内置 MIT 协议的 `lmfpd-sdk@0.4.0`）：

1. **后台检测与管理页（`index.mjs` + `page/` + `ui/` + `lib/`）**
   - 运行在 Magpie 的 Bun 宿主进程（也可通过 `node serve.mjs` 独立运行），默认监听 `127.0.0.1:3498`。
   - 调用 `lmfpd-sdk@0.4.0` 发送 3 份数字分布挑战（支持 `responses`、`chat_completions`、`messages`、`gemini` 四种协议），按参考库校准概率（`reference_calibrated`）诚实判定是否达到阈值。
   - **API 密钥隔离**：Magpie 供应商密钥仅在内存解析、绝不落盘；手动添加的自定义端点密钥保存在独立 `secrets.json`（`0600`），绝不进入 `state.json`、日志或 API 响应。
2. **网关实时切换中间件（`guard.middleware.js`）**
   - 纯 JS 运行在 Magpie 网关 `moejs` 沙箱内（无 `node:*`、无网络、无定时器依赖）。
   - 后台服务通过原子更新 `guard.middleware.js` 内的状态块（`/*__GUARD_STATE_BEGIN__*/ ... /*__GUARD_STATE_END__*/`），触发 Magpie `stamp()` 在 **1 秒内热重载**，无需重启 Bun 宿主。
   - 支持：
     - `onRequest`：将触发模型（如 `group/gpt-6.3a`、`gpt-6.3a`）秒切到已锁定的达标候选；严格模式下全部未达标时返回 `503`。
     - `onAccount`：自动跳过指纹未达标 / 失败的订阅账号。
     - `onEvent` / `onResponse`：可选还原客户端请求的模型名（兼容 Chat、Responses、Anthropic、Gemini）。
     - `strategies["fingerprint-hunt"]`：可供 Magpie 路由分组选用的自定义路由策略（`fingerprint-guard/fingerprint-hunt`），优先已达标席位、后置未达标席位。
   - **可选 CLI 同步**：开启后还会安全调用 `magpie group set <groupId> models=...`（`execFile` 参数数组）同步路由分组成员顺序。

## 安装与使用

### 方式 1：安装到 Magpie（推荐）

要求 Magpie `>= 0.1.1340`：

```sh
# 从 GitHub 仓库安装（推荐）
magpie plugin add github:linainailiao-dev/magpie-fingerprint-guard

# 或从本地目录安装
magpie plugin add <本地插件目录>
```

安装后在 Magpie 左侧栏点击 **指纹优选**（或在任意供应商菜单里点击 **指纹优选检测**）打开管理界面。

> 若 `3498` 端口已被占用，可通过插件选项修改：
> `magpie plugin options magpie-fingerprint-guard '{"port": 3499}'`

### 方式 2：独立运行调试 / 无 GUI 部署

```sh
npm start
# 或指定端口：
FPGUARD_PORT=3498 node serve.mjs
```

启动后在终端打印的 `http://127.0.0.1:3498` 地址打开即可使用。

## 快速上手（以 10 个 `gpt-6.3a` 渠道为例）

1. 点击右上角 **导入路由分组**（直接把 Magpie 已有分组的 10 个成员导入）或 **新建优选池**。
2. 设置：
   - **期望指纹模型**：从参考库下拉选择或手动填写（如 `gpt-6.3a`）
   - **匹配度阈值**：默认 `80%`
   - **触发重写模型**：例如 `group/gpt-6.3a, gpt-6.3a`
   - **兜底策略**：
     - `保留原路由`（默认 fail-open 并告警）
     - `降级选用得分最高的候选`
     - `严格拒绝请求（返回 503）`
3. 保存后点击 **立即检测切换**：
   - 插件从 `#1` 开始顺序探活；若 `#1` 失败或匹配度 `< 80%`，自动检测 `#2`、`#3`…
   - 一旦 `#5` 达到 `≥ 80%`，立刻停止探测 `#6`~`#10`，锁定并同步切换 `guard.middleware.js`（以及可选的 Magpie 路由分组）。
4. **省额度复检**：定时巡检默认开启 **先复检已锁定模型**——如果当前 `#5` 仍然 `≥ 80%`，只测 `#5` 这 1 个，不会浪费其余 9 个的额度；只有 `#5` 掉出阈值或报错时，才会自动接力探测下一个候选。

## 目录结构

```text
├── package.json            # Magpie 双模插件清单（main + middleware + page + actions）
├── index.mjs               # Bun 宿主入口（启动本地页面与后台检测服务）
├── serve.mjs               # 独立启动入口
├── guard.middleware.js     # moejs 网关实时切换中间件（内含热同步状态块）
├── lib/
│   ├── store.mjs           # 原子 JSON 存储（state.json + 独立 secrets.json）
│   ├── providers.mjs       # Magpie 供应商/账号/分组读取与凭据解析
│   ├── detector.mjs        # vendored lmfpd-sdk@0.4.0 四协议流式探针封装
│   ├── matcher.mjs         # 指纹阈值与诚实概率判定（精确/别名/家族）
│   ├── hunter.mjs          # 顺序猎捕与锁定引擎（命中即停 + 复检省额度）
│   ├── sync.mjs            # guard.middleware.js 热同步 + 可选 CLI 分组同步
│   ├── scheduler.mjs       # 后台定时巡检调度（间隔、抖动、活跃时段、日上限）
│   └── server.mjs          # 127.0.0.1 HTTP + SSE 服务（Host/Origin/口令校验）
├── page/                   # Magpie 侧边栏沙盒页面带路页（_magpie/bridge.js）
├── ui/                     # 零构建中文管理界面（浅色/深色主题）
├── vendor/lmfpd-sdk/       # 内置 MIT 协议 lmfpd-sdk@0.4.0（零外部依赖）
└── tests/                  # 单元与端到端测试（node --test）
```

## 关于匹配度与参考库的说明

- 匹配度百分比来自 `lmfpd-sdk` 参考库（`lmfpd-data`）在 **3 份完整数字采样** 下计算的闭集校准概率（`probability_status === "reference_calibrated"`）。
- 如果某次探测样本不足（如截断/报错）或目标模型不在当前参考库内，界面与判定逻辑会诚实标记为 **未取得校准概率 / 未命中**，不会伪造百分比。
- 指纹检测结果用于辅助识别疑似模型替换或降级，不等同于供应商侧身份证明；每轮探测会向目标供应商发送少量数字采样请求，请注意合理配置巡检间隔和每日上限。
- 首次运行会自动下载约 7.5 MB 的 `lmfpd-data` 参考库并缓存至插件数据目录（内置 `https://lm.ikale.io/data/` 与 `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/` 镜像，可在系统设置中覆盖）。

## 运行测试

```sh
npm test
```

## License

MIT — see [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
