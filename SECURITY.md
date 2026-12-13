# Security reports / 安全漏洞报告

[English](#english) · [简体中文](#中文说明)

## English

### Reporting a vulnerability

Report suspected vulnerabilities privately to **zhoupeng@tlaic.ac.cn**. Include:

- the affected version or commit, and the platform (desktop, Web deployment, mobile);
- reproduction steps and a minimal example;
- the impact you observed or expect.

Remove credentials and personal data from the report. Keep live credentials, private user data, internal deployment details and exploitable details out of public issues and pull requests.

### Scope

Reports are welcome for KeeCo's own code and released builds, including a dependency whose flaw can be exploited through KeeCo. Report a flaw in an independent third-party plugin, a model service or an external system to its own maintainer or provider.

If a secret has been exposed, revoke or rotate it through its owner; deleting a file does not remove it from Git history.

### What to expect

Maintainers confirm the report, assess it and reply by email. Keep the details private until a fix is released. Public credit is agreed with the reporter before publication; see [CONTRIBUTING.md](CONTRIBUTING.md#add-or-correct-a-credit).

Security fixes and supported release ranges are recorded with the affected release. The project does not currently promise a fixed response time or a long-term support period.

For user-facing risks, safe operation and warranty limitations, read the [safety and disclaimer notice](SAFETY.md#english).

## 中文说明

### 报告漏洞

疑似安全漏洞请私下发送至 **zhoupeng@tlaic.ac.cn**，并说明：

- 受影响的版本或提交，以及平台（桌面端、Web 部署、移动端）；
- 复现步骤和最小示例；
- 已观察到或预期的影响。

报告中请移除凭据与个人信息。不要在公开 Issue 或 Pull Request 中发布有效凭据、私人数据、内部部署细节或可被利用的漏洞细节。

### 范围

欢迎报告 KeeCo 自有代码和发行版本中的问题，包括可经由 KeeCo 被利用的依赖缺陷。独立第三方插件、模型服务或外部系统的缺陷，请报告给其维护者或提供方。

密钥泄露后应通过其所属服务撤销或轮换；删除文件不会移除 Git 历史中的记录。

### 处理方式

维护者确认并评估报告后通过邮件回复。修复发布前请对细节保密。是否公开署名在发布前与报告者商定，见 [CONTRIBUTING.md](CONTRIBUTING.md#add-or-correct-a-credit)。

安全修复和支持的版本范围随相关发行记录说明。项目目前不承诺固定响应时间或长期支持期限。

用户侧的使用风险、安全操作建议和担保限制见[安全与免责声明](SAFETY.md#中文说明)。
