# 超算互联网 · SCNet 每日额度（Magpie 插件）

把 SCNet 的 OpenAI 兼容模型接入 Magpie，并自动领取每天的 **3000 万 Tokens** 免费额度。

- **模型调用**：Magpie 里的 Agent 可以直接选择 `scnet-daily/SCNet-Max`、`scnet-daily/GLM-5.4` 等模型。
- **自动签到**：插件每 5 分钟检查一次，发现今天还没领取时自动领取 `8pL1aTrZ` 每日 Token 活动；重复领取会被 SCNet 当作已领取处理。
- **额度看板**：账号下显示可用 Tokens、模型分布、最近到期时间和今日签到状态。
- **网页登录**：登录 Magpie 时选择「打开 SCNet 官网登录（可多账号）」，填写账号备注后会打开独立的 Edge/Chrome 窗口。在官网完成登录后自动读取该账号现有 API Key、控制台 Cookie 和 Token，并保存为单独账号；不读取日常浏览器的密码或 Cookie，也不会创建或重置官网 Key。
- **多账号登录**：Magpie 原生支持一个 Provider 下保存多条账号凭据；重新执行登录并填写不同的账号备注即可新增，账号备注就是 Magpie 的账号名。每个备注对应独立的浏览器 profile（`~/.config/magpie/scnet-browser-profiles/<备注哈希>`），登录态不会互相覆盖。
- **自动轮换**：Provider 使用 `smart` 路由，在多个账号之间按健康度和额度择优；遇到额度/限流错误由 Magpie 自动切换。
- **账号管理**：登录时选择「管理已保存账号（移除旧 Key）」可以只移除某一条账号记录，不影响其他账号或其他插件。
- **两种接入**：Windows 上可以从本机 SCNet 客户端/DSH 配置自动读取 Key 和控制台会话；也可以手动填写 Key。
- **不创建、不重置 Key**：只读取已有凭据，不购买套餐，不修改 SCNet 账号设置。

社区开源项目（MIT），不是 SCNet 或 Magpie 官方插件。

## 安装

在 Magpie 中：

1. 打开 **插件 → 发现**，搜索 `scnet-daily`（发布到 GitHub 后可见）。
2. 或使用命令行安装本地目录：

```sh
magpie plugin add E:\work\scnet-magpie
magpie plugin login scnet-daily
```

安装后打开 **供应商 → 添加供应商 → 来自插件 → 超算互联网 · SCNet 每日额度**。

## 登录

### 方式一：从本机客户端自动连接（Windows，推荐）

选择 **从本机 SCNet 客户端自动连接（Windows）**。

插件会按以下顺序读取已有登录状态：

1. 如果本机 DSH 的 `~/.dsh/.scnet-connect.json` 里已有 SCNet API Key，直接使用它，并带上其中的控制台会话；
2. 否则启动/连接 SCNet 桌面客户端，通过客户端 CDP 读取控制台会话，再导入账号下已有的通用 API Key。

整个过程不会创建新 Key。第一次连接时如果客户端未运行，可能需要等待客户端启动。

要新增第二个账号，不要重复点这个“快速连接”入口（它会更新默认账号），请选择 **从本机客户端导入到指定账号（可多账号）**，填写不同备注后再导入；这适合先在 SCNet 客户端切换到另一个账号，再把它加入 Magpie。

### 方式二：手动填写 API Key

选择 **手动填写 SCNet API Key**，填写：

- **账号备注**：例如“主账号”。
- **API Key**：SCNet 控制台的通用 Key，通常以 `sk-` 开头。Token Plan 的 `sk-tp-` Key 只支持其套餐内模型，不建议作为这里的通用 Key。
- **自动签到与额度**：
  - 选 **暂不连接**：只使用模型；签到和额度看板稍后可通过客户端自动连接补上。
  - 选 **连接控制台会话（高级）**：额外填写 Cookie 与 Token，模型调用之外也能自动签到和显示额度。

控制台会话的获取方法：

1. 登录 [SCNet 控制台](https://www.scnet.cn/ui/console/index.html#/llm/token-plan)。
2. 打开开发者工具 → **Network / 网络**。
3. 刷新页面，点开任意 `/acx/...` 请求。
4. 复制 **Request Headers** 里的 `Cookie` 值（不要带 `Cookie:` 前缀）。
5. 再复制同一个请求的 `Token` 请求头值（通常以 `eyJ` 开头）。

Cookie 和 Token 都是登录凭据，不要发到 Issue、聊天或截图里。

## 多账号登录与轮换

Magpie 的 Provider 凭据本来就支持多条账号记录；插件把每个登录记录当作独立 SCNet 账号处理：

1. 先正常登录主账号：
   ```sh
   magpie plugin login scnet-daily
   ```
2. 再登录第二个账号：重新执行 `magpie plugin login scnet-daily`，选择 **打开 SCNet 官网登录（可多账号）**，填写不同备注，在弹出的 Edge/Chrome 窗口完成登录；也可以选择 **从本机客户端导入到指定账号** 或 **手动填写 SCNet API Key**。
   ```sh
   magpie plugin login scnet-daily
   ```
   命令行里的 `--account <名字>` 是“重新登录已有账号”，不是新增账号的备注；新增账号靠登录时填写新的备注。同名备注会更新原账号，不会产生重复记录。
3. 在 Magpie 的供应商设置里把 `scnet-daily` 的路由设为 `smart`（或直接执行）：
   ```sh
   magpie provider set scnet-daily routing=smart
   ```
   `smart` 会在账号之间按健康度和额度择优；遇到 401/402/429 等账号级错误时切换到下一条记录。
4. 每个账号的额度看板和 `auth.checkin` 都独立运行；签到状态不会因为主账号已领取就误判小号已领取。

要移除某一条旧账号记录，运行 `magpie plugin login scnet-daily`，选择 **管理已保存账号（移除旧 Key）**；它只删除 Magpie 保存的那一条记录，不会撤销 SCNet 官网 Key，也不会影响其他账号。`magpie plugin logout scnet-daily` 会一次清除所有账号，请谨慎使用。

## 模型

- 登录后插件会读取 SCNet 的 `/models` 目录，模型显示为 `scnet-daily/<模型 ID>`。
- 当前账号实际可用的模型以 SCNet 控制台为准；插件不会伪造模型权限。
- SCNet 没有公布上下文和输出长度上限，插件将 `limit` 设为 0（未指定），不会擅自填入一个看似精确的数字。

## 自动签到

插件启动后会：

1. 优先使用已保存的控制台 Cookie + Token 调用 `/acx` 签到接口；
2. 没有控制台会话时，尝试连接本机 SCNet 客户端，通过客户端自身的 Pinia store 领取；
3. 如果本机 DSH 状态显示今天已经签到成功，则跳过重复请求。

签到只针对每日 Token 活动 `8pL1aTrZ`，不会遍历并误领“双十一”等其他活动。领取接口是幂等的，重复执行不会重复发奖。

Magpie 会在北京时间每天按**每条账号记录**调用插件的 `auth.checkin`；插件自身也保留每 5 分钟一次的兜底检查。每个账号的今日签到状态分别记录，不会因为主账号已领取就跳过小号。

> SCNet 的免费额度通常有有效期，当前每日 3000 万 Tokens 主要进入 `SCNet-Max`。到期时间和可用模型以 SCNet 控制台为准。

## 额度看板

供应商账号的 usage 区域会显示：

- 可用 Tokens 总量；
- `SCNet-Max` 等模型的额度分布；
- 最近到期时间；
- 今日签到状态（已领取 / 等待自动签到）。

额度读取失败只影响看板，不影响模型调用。控制台会话过期时，重新用“从本机客户端自动连接”或手动填写新的会话即可。

## 排查

**登录后模型列表为空？**

检查 API Key 是否属于当前 SCNet 账号，以及是否在控制台启用了对应模型。插件会回退到内置的 5 个常用模型，但实际请求仍受账号权限限制。

**自动签到一直显示“等待自动签到”？**

- Windows：确认 SCNet 客户端已登录，或 DSH 配置文件里存在有效的控制台 Cookie + Token。
- 其他平台：使用手动配置里的“连接控制台会话”，或先运行一次本机客户端连接。
- 控制台会话过期时，签到和额度都会失败，但模型请求不受影响。

**请求返回 401 / 403 / 429？**

检查 Key 是否有效、额度是否用完、模型 ID 是否完整。SCNet 的错误会原样交给 Magpie，方便它重试或切换账号。

**Magpie 重启后还会计时吗？**

插件进程启动后会自动开始下一次检查；签到状态以 SCNet 接口和本机 DSH 状态为准，不依赖内存中的计时器。

## 隐私与安全

- API Key 和可选的控制台会话保存在 Magpie 自己的插件凭据中，不写入日志。
- 每条账号记录独立保存；账号管理只会删除 Magpie 中的单条记录，不会调用 SCNet 的 Key 撤销接口。
- 账号管理列表只显示账号备注或掩码后的 `accountId`，不会显示完整 API Key、Cookie、Token 或真实账号 ID。
- 额度、签到状态和错误提示会先脱敏；上游报错里如果带出 `sk-` Key、JWT、Cookie 或长账号 ID，会替换成 `••••`。
- `C:\Users\<你>\.config\magpie\plugin-auth.json` 是本机明文凭据文件，**不要提交、截图或发给别人**；它由 Magpie 自己管理，不应放进任何 Git 仓库。
- 网页登录使用每个账号备注独立的 profile，位于 `C:\Users\<你>\.config\magpie\scnet-browser-profiles\<备注哈希>`，里面是登录 Cookie；不用时可以直接删除对应目录，不影响已保存的账号。
- 模型请求只发往 `https://api.scnet.cn/api/llm/v1/chat/completions`，并拒绝其他域名、路径和重定向。
- 控制台请求只发往 `https://www.scnet.cn/acx/...` 的固定接口。
- 插件不会创建或撤销 Key、不会购买套餐、不会读取浏览器密码或其他网站数据。

## 开发

```sh
npm test
npm pack --dry-run
```

插件按 Magpie 的 OpenCode provider 接口编写，模型转发只使用 OpenAI Chat Completions 协议。`lib/bridge.js` 与 `lib/console.js` 复用 DSH 版本验证过的 SCNet 客户端与控制台逻辑。

## 参考

- [SCNet Token Plan 说明](https://www.scnet.cn/help/docs/mainsite/mass/plans/token-plan.html)
- [Magpie 插件指南](https://usemagpie.ai/docs/plugins)
- [scnet-auth 参考实现](https://github.com/bbingz/scnet-auth)
