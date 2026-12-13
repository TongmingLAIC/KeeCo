# 凭据存储

公开入口：`@keeco/plugins/credentials`，Cordis 服务：`ctx.credentials`。

源码与编译单元都在本目录的 `service/`。`@keeco/credentials` 是本目录的私有编译单元，供受信宿主和业务插件依赖；实现只有一份。

继续复用 `@keeco/secrets` 的密码学实现与宿主密钥策略。PostgreSQL 与个人本地 SQLite 使用同一份 `SqlCredentialStore`：既有 AES-256-GCM 密文、租户/记录地址 AAD、记录锁，以及按所读密文比较后写入，不改变旧数据格式，也不产生新的主密钥。缺少加密存储时不能退回内存或明文保存真实外部账号。

底层存储接口面向受信宿主/业务适配器。智能体只能得到连接状态与业务结果，不能获得原文读取工具。新外部服务应由连接插件管理连接事实、校验绑定并调用适配器，避免在执行端自行获取凭据。

本地主库的 credentials 领域迁移由 `@keeco/local-schema` 的 `applyCredentialsSchema` 执行；存储使用宿主传入的 SecretsBox，不另建密钥文件。跨实例刷新共享数据库所有者的记录锁。
