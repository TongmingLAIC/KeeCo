# 灵玑社区配置与 API

公开目录优先使用 `https://linkee.ac.cn`，备用目录为 `https://linkee.tlaic.ac.cn`。主备运营站分别为 `https://ops.linkee.ac.cn` 和 `https://ops.linkee.tlaic.ac.cn`。新授权自动选择可用运营站，已授权连接的刷新、撤销和投稿都使用原签发站。自建部署通过 `pluginCommunity.origin`、`publicOrigin` 和 `publishOrigin` 配置。

在社区账号面板点击“前往社区授权”，到运营站确认后返回 KeeCo 查看授权结果。具备对应投稿权限时，“向社区投稿”表单提供名称、社区标识、版本、协议、摘要和说明。更新已有条目时沿用原社区标识和协议，填写新的版本号；提交后保留审核回执，等待社区审核。

| 方法 | KeeCo 路径                               | 用途                                                                             |
| ---- | ---------------------------------------- | -------------------------------------------------------------------------------- |
| GET  | `/api/v1/linkee-community`               | 查看授权状态、社区账号、投稿资格、授权范围和有效期。等待社区确认时将自动检查结果 |
| POST | `/api/v1/linkee-community/authorize`     | 使用当前会话发起授权，返回运营站确认页和请求到期时间                             |
| POST | `/api/v1/linkee-community/rotate`        | 刷新短期访问凭据                                                                 |
| POST | `/api/v1/linkee-community/disconnect`    | 撤销连接                                                                         |
| GET  | `/api/v1/plugins/markets/community`      | 按 category 和 q 浏览、搜索三个市场                                              |
| POST | `/api/v1/linkee-community/contributions` | 提交插件或智能体资料及新版本                                                     |
| POST | `/api/v1/skills/hub/contributions`       | 预览本人技能，携带预览返回的 expectedPublisherId 确认投稿                        |

凭据和请求密钥保存在服务端加密凭据库，浏览器只接收确认页地址。运营方需为签发身份的 KeeCo 主机配置可信 Ed25519 公钥。个人桌面依赖核验过的用户与公钥映射，受管理的宿主可通过 `pluginCommunity.identityKeyFile` 指定仅宿主可读的 PKCS#8 私钥，并在运营站配置对应的 managed-host 公钥。

本地双站验收使用社区仓库的 `--keeco-preview` 测试夹具。执行 `node scripts/acceptance/linkee-community-sites.mjs <预览信息文件> [运营台构建目录]`。提供运营台构建目录时，会同时验证浏览器登录和确认授权。
