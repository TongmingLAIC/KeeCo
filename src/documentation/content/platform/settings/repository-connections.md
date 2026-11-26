# 代码仓库连接（GitHub / Gitee）

## 页面目标

说明如何把 GitHub 或 Gitee 账号连接到 KeeCo，用于读取、克隆与推送仓库。连接提供两种方式，任选其一即可：

- **网页授权（推荐）**：点击「连接 GitHub/Gitee」，在浏览器完成一次授权，KeeCo 自动保存令牌并支持续期。
- **个人访问令牌**：直接粘贴一个具备仓库权限的令牌。无需任何服务端配置，开箱可用。

两种方式在界面中始终可达：

- 部署**未配置**网页授权时，界面直接展示令牌输入入口，不会卡在「网页尚未启用」。
- 部署**已配置**网页授权时，界面默认显示「连接 GitHub/Gitee」按钮；若希望改用细粒度令牌（例如不想授予 OAuth 的全仓库 `repo` 范围），可点击「改用个人访问令牌」随时切换，并可「返回网页授权」。

## 功能入口

- 插件详情：插件库 → GitHub / Gitee → 账号与授权 → 连接账号
- 项目页：仓库浏览对话框 → 连接账号
- 会话内：当某个操作需要仓库连接时，会弹出连接卡片

## 职责边界

| 配置项                                    | 谁配置     | 在哪里                               |
| ----------------------------------------- | ---------- | ------------------------------------ |
| 网页授权的 OAuth 应用（Client ID/Secret） | 平台管理员 | 服务端 `repositoryOAuthFile`（见下） |
| 个人访问令牌                              | 终端用户   | 连接对话框直接粘贴                   |
| 已授权操作的开关                          | 连接所有者 | 账号行 → 已授权操作                  |

---

## 方式一：个人访问令牌（无需运维配置）

1. 打开连接对话框（插件详情 → 账号与授权 → 连接账号）。
2. 让界面显示「个人访问令牌」输入框：部署未配置网页授权时它自动出现；已配置时可点击「改用个人访问令牌」切换。
3. 创建令牌：
   - **GitHub**：在 [Settings → Developer settings → Personal access tokens](https://github.com/settings/tokens) 创建一个具备 `repo` 权限的令牌（fine-grained 令牌需授予目标仓库的 Contents 读取权限）。
   - **Gitee**：在「设置 → 私人令牌」创建一个具备项目读取权限的令牌。
4. 粘贴令牌，点击「使用令牌连接」。

令牌经后端加密保存，不会回显、不会进入模型上下文或调用记录。连接成功后可在账号行中开关具体操作。

> 初次连接默认仅启用仓库、仓库信息与分支读取。推送、创建合并请求等写操作需在账号行中单独开启。

## 方式二：网页授权（需平台管理员一次性配置）

网页授权让用户免去手工创建令牌。启用步骤：

1. 在 GitHub/Gitee 创建一个 OAuth 应用，记下 Client ID 与 Client Secret。
2. 把回调地址设为：

   ```
   https://<你的 KeeCo 域名>/integrations/connections/github/callback
   ```

   （Gitee 把 `github` 换成 `gitee`。本地开发可用 `http://127.0.0.1:<端口>/integrations/connections/github/callback`。）

3. 在服务端配置文件（`config/*.yaml`）中设置 `repositoryOAuthFile` 为一份 **权限 0600、绝对路径** 的 JSON 文件：

   ```yaml
   repositoryOAuthFile: /absolute/runtime/repository-oauth.json
   ```

   ```json
   {
     "github": {
       "clientId": "Iv1.xxxxxxxx",
       "clientSecret": "xxxxxxxxxxxxxxxx",
       "redirectUri": "https://<你的 KeeCo 域名>/integrations/connections/github/callback"
     }
   }
   ```

   `redirectUri` 的路径必须**恰好**是 `/integrations/connections/<provider>/callback`，且与第 2 步在平台上登记的地址一致。

4. 重启 API 进程。之后连接对话框会显示「连接 GitHub/Gitee」按钮；授权状态接口返回 `available: true`。

> 若 `repositoryOAuthFile` 未配置或配置无效，网页授权接口返回 `available: false`，界面改为展示个人访问令牌入口，连接能力不受影响。

## 常见问题

- **只看到「此服务的网页授权尚未启用」**：部署未配置 `repositoryOAuthFile`。可直接用个人访问令牌连接；或按「方式二」配置后重启。
- **网页授权打开后报「账号不一致」**：正在重新授权的账号与原连接不是同一个 GitHub/Gitee 账号。请用原账号授权，或断开后新建连接。
- **令牌连接失败**：确认令牌未过期、具备 `repo`（GitHub）或项目读取（Gitee）权限，且不含空白字符。
