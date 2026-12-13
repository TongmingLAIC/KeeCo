# KeeCo licensing / 开源协议与商业授权

[English](#english) · [简体中文](#中文说明)

## English

### In short

KeeCo's own code is open source under the **GNU Affero General Public License, version 3 only** (`AGPL-3.0-only`). The complete text is in [LICENSE](LICENSE).

- **Using KeeCo is free**, for individuals and for organizations, including commercial use. Using it imposes no obligation.
- **Obligations begin when you pass KeeCo to others, or let others use your modified version over a network.** You then give those recipients or users the source code of your version under the same license.
- **If you cannot or do not want to do that**, you need a separate commercial license before you ship.

This guide explains the license. It adds no terms and removes none; where the two differ, [LICENSE](LICENSE) governs.

### What applies to you

| What you do                                                                                         | Permitted | What you must do                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Use KeeCo yourself, for study, research or daily work                                               | Yes       | Nothing.                                                                                                                                                                   |
| Run KeeCo inside your organization, unmodified                                                      | Yes       | Nothing.                                                                                                                                                                   |
| Modify KeeCo and use the modified version only inside your organization                             | Yes       | Nothing toward the public. If staff reach the modified version over a network, the source of that version is offered to them.                                              |
| Offer an **unmodified** KeeCo to outside users as a network service, free or paid                   | Yes       | Keep the existing license and copyright notices.                                                                                                                           |
| Offer a **modified** KeeCo to outside users as a network service, free or paid                      | Yes       | Give every user a prominent way to download the complete source of the version you run, at no charge (section 13).                                                         |
| Give KeeCo to someone else: an installer, an image, a preinstalled device, a delivery to a customer | Yes       | Provide the complete corresponding source under `AGPL-3.0-only`, keep the notices and state what you changed (sections 4–6). You may charge for the copy.                  |
| Build KeeCo code into your own product and ship or host that product                                | Yes       | The combined product is released under `AGPL-3.0-only` as a whole, with its source.                                                                                        |
| Do any of the above while keeping your version or product closed                                    | No        | Obtain a [commercial license](#commercial-licensing) first.                                                                                                                |
| Call KeeCo from a separate program through its HTTP API, MCP, A2A or ACP                            | Yes       | Normally nothing for that program: a separate program that only exchanges data with KeeCo is not covered. Programs that copy KeeCo code or are built into it are covered.  |
| Use the documents, code and other results KeeCo produces for you                                    | Yes       | Nothing under this license. Output is not AGPL-licensed merely because KeeCo processed it (section 2). The terms of your inputs, models and external services still apply. |

Four points that are often misread:

- **"Commercial use" is not the trigger.** Earning revenue with KeeCo does not by itself require a commercial license. What matters is whether you give others the source of what you distribute or host.
- **Handing KeeCo to another legal entity is distribution.** This includes customers, partners, and parent, subsidiary or affiliated companies.
- **Corresponding source means everything needed to build, install and run your version**, including build scripts and your modifications, not only the files you changed.
- **`-only` means version 3 and no later version.** The appendix at the end of [LICENSE](LICENSE) contains the Free Software Foundation's sample wording "or any later version"; that sample is part of the standard text and is not KeeCo's choice.

The license covers copyright and patents in the code. It grants no right to the KeeCo or Linkee names and logos. A modified version carries a notice that it was changed (section 5), so that it is not taken for the original.

### Plugins and extensions

KeeCo provides much of its functionality through plugins. A plugin's license follows its code, not its place in the catalog.

| Scope                                                     | Applicable terms                                                                                                                                           |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KeeCo core and KeeCo-developed plugins                    | `AGPL-3.0-only` for original code, unless a file or component states otherwise.                                                                            |
| Independent third-party plugins, skills and tool services | The developer keeps the copyright and chooses the license, open-source or proprietary. Their terms govern use, redistribution and commercial arrangements. |
| Third-party code inside any plugin                        | Its original license, copyright notice and NOTICE file stay with it.                                                                                       |

An independent plugin stays under its own license when it is written without KeeCo code and connects through the published plugin interfaces. A plugin that copies or modifies KeeCo code, or is combined with KeeCo into one program that is then distributed, falls under the AGPL together with KeeCo. Calling something a plugin, placing it in a separate package or choosing a transport does not settle this; the actual integration does. This guide grants no linking exception. See [AGPL section 5](https://www.gnu.org/licenses/agpl-3.0.en.html#section5) and the [GNU FAQ on plugins](https://www.gnu.org/licenses/gpl-faq.html#GPLPlugins).

Listing, installing or invoking a plugin does not transfer its copyright to KeeCo or change its license. A plugin author publishes a license or explicit usage terms; a public repository without a license grants no reuse rights.

Software licensing is separate from runtime authorization. A license gives no access to a user's files, credentials or external accounts, and installing a plugin grants no rights to the models or services it calls.

### Commercial licensing

A commercial license is for uses that cannot meet the AGPL, typically:

- distributing KeeCo, or a product containing KeeCo code, without releasing the source;
- hosting a modified KeeCo for outside users without offering them its source;
- shipping KeeCo under terms that add restrictions the AGPL does not allow.

To ask for one, open a [licensing inquiry](https://github.com/TongmingLAIC/KeeCo/issues/new?template=licensing.yml). Describe the version, the integration and the distribution model in nonconfidential terms, and the maintainers arrange private follow-up. Keep business secrets, personal contact details and credentials out of the public issue.

A commercial license exists only as a written agreement signed by the relevant rights holders or their authorized representative. An inquiry or a discussion grants nothing. The agreement covers only code its licensors control; components under other licenses keep their own terms, and a third-party plugin is licensed by its own developer.

### Contributions

Contributors keep their copyright. A new original contribution to KeeCo core or a KeeCo-developed plugin is submitted under `AGPL-3.0-only`; a change to a separately licensed component stays under that component's terms. Contributing an independent plugin or its catalog entry does not relicense the plugin.

A contribution does **not** transfer copyright and does not, by itself, permit anyone to relicense it commercially. That permission is obtained separately from the contributor. The license choice does not relicense third-party code and does not withdraw rights granted under an earlier license. See [CONTRIBUTING.md](CONTRIBUTING.md).

### Third-party components

Components that carry their own license keep it, and their copyright, LICENSE and NOTICE files stay in place when you redistribute KeeCo.

| Component                              | License                  | Where to read it                                                                                                             |
| -------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Cordis, Cosmokit, Schemastery          | MIT                      | [Runtime provenance and notices](docs/runtime/THIRD-PARTY-NOTICES.md) and each package's `LICENSE`                           |
| DeepSeek Harness conversation renderer | MIT                      | [packages/dsh-conversation-core/LICENSE](packages/dsh-conversation-core/LICENSE)                                             |
| LinkeeMem                              | Apache-2.0, BSD-2-Clause | [LICENSE](packages/linkeemem/LICENSE) · [NOTICE](packages/linkeemem/NOTICE) · [PScript](packages/linkeemem/PScript-LICENSE)  |
| OmniRoute model codecs                 | MIT                      | [packages/model-adapters/upstream/LICENSE.omniroute](packages/model-adapters/upstream/LICENSE.omniroute)                     |
| ZCode tool-result views                | Apache-2.0               | [src/client/app/session/tool-presentation/LICENSE](src/client/app/session/tool-presentation/LICENSE)                         |
| Molecule file explorer                 | MIT                      | [src/client/components/advanced/fileExplorer/molecule/LICENSE](src/client/components/advanced/fileExplorer/molecule/LICENSE) |
| AppWeave                               | Mulan PSL v2             | [vendor/appweave/LICENSE](vendor/appweave/LICENSE)                                                                           |
| Excalidraw                             | MIT                      | [public/licenses/excalidraw-0.18.1.txt](public/licenses/excalidraw-0.18.1.txt)                                               |

This table points to the components kept in the source tree. Packages installed from npm carry their licenses in their own directories. A KeeCo commercial agreement cannot waive another rights holder's conditions, and model providers and external services keep their own service terms.

### References

- [GNU AGPL v3](https://www.gnu.org/licenses/agpl-3.0.html), especially sections 2, 4–6 and 13.
- [FSF: The fundamentals of the AGPLv3](https://www.fsf.org/bulletin/2021/fall/the-fundamentals-of-the-agplv3).
- The checked-in license text reproduces the [SPDX license-list-data copy](https://github.com/spdx/license-list-data/blob/main/text/AGPL-3.0-only.txt).
- Warranty exclusions and liability limits are explained in the [safety and disclaimer notice](SAFETY.md#english).

## 中文说明

### 一句话说明

KeeCo 自有代码以 **GNU Affero General Public License 第 3 版**开源，且仅限第 3 版（SPDX 标识 `AGPL-3.0-only`）。协议全文见 [LICENSE](LICENSE)。

- **使用 KeeCo 免费**，个人和单位都一样，商业用途也包括在内。单纯使用不产生任何义务。
- **把 KeeCo 交给别人，或让别人通过网络使用你修改过的版本时，义务才开始。** 这时你要按同一协议，把你这个版本的源码提供给接收方或使用者。
- **做不到或不愿意这样做**，就需要在发布前另行取得商业授权。

本说明只解释协议，不增加也不减少任何条款；两者不一致时，以 [LICENSE](LICENSE) 为准。

### 你的情况适用什么

| 你要做的事                                                  | 是否允许 | 你需要做什么                                                                                                    |
| ----------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------- |
| 个人使用，用于学习、研究或日常工作                          | 允许     | 无需做任何事。                                                                                                  |
| 在单位内部运行未修改的 KeeCo                                | 允许     | 无需做任何事。                                                                                                  |
| 修改 KeeCo，修改版只在单位内部使用                          | 允许     | 无需对外公开。内部人员通过网络使用修改版时，向他们提供该版本的源码即可。                                        |
| 把**未修改**的 KeeCo 作为网络服务提供给外部用户，免费或收费 | 允许     | 保留原有的许可与著作权声明。                                                                                    |
| 把**修改过**的 KeeCo 作为网络服务提供给外部用户，免费或收费 | 允许     | 在显著位置向每位用户免费提供你所运行版本的完整源码下载方式（第 13 条）。                                        |
| 把 KeeCo 交给他人：安装包、镜像、预装设备、向客户交付       | 允许     | 按 `AGPL-3.0-only` 提供完整的对应源码，保留声明，并标明你的修改（第 4–6 条）。可以对拷贝收费。                  |
| 把 KeeCo 代码并入自己的产品，再分发或托管该产品             | 允许     | 整个产品连同源码以 `AGPL-3.0-only` 发布。                                                                       |
| 做上述任何一件事，但不公开你的版本或产品的源码              | 不允许   | 先取得[商业授权](#商业授权)。                                                                                   |
| 独立程序通过 HTTP API、MCP、A2A 或 ACP 调用 KeeCo           | 允许     | 该程序通常无需做任何事：只与 KeeCo 交换数据的独立程序不受协议约束。复制了 KeeCo 代码或与其构建为一体的除外。    |
| 使用 KeeCo 为你生成的文档、代码和其他成果                   | 允许     | 本协议下无需做任何事。成果不会因为经 KeeCo 处理就适用 AGPL（第 2 条）。输入材料、模型和外部服务的条款仍然适用。 |

四个容易误解的地方：

- **是否"商用"不是判断标准。** 用 KeeCo 获得收入，本身不需要购买商业授权。关键在于你是否把所分发或托管版本的源码提供给对方。
- **交给另一个法律主体就是分发。** 客户、合作方，以及母公司、子公司、关联公司都算。
- **"对应源码"指构建、安装和运行你这个版本所需的全部内容**，包括构建脚本和你的修改，不只是你改动过的文件。
- **`-only` 表示只适用第 3 版，不含后续版本。** [LICENSE](LICENSE) 末尾附录里有自由软件基金会的示例措辞"或任何后续版本"，那是标准文本的一部分，不是 KeeCo 的选择。

协议授予的是代码的著作权和专利许可，不授予 KeeCo、灵玑名称和标识的使用权。修改版须带有已修改的声明（第 5 条），以免被当作原版。

### 插件与扩展

KeeCo 的大量能力通过插件提供。插件适用什么许可取决于它的代码，不取决于它在插件库中的位置。

| 范围                             | 适用许可                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------ |
| KeeCo 核心与 KeeCo 自研插件      | 原创代码采用 `AGPL-3.0-only`，文件或组件另有声明的除外。                             |
| 独立第三方插件、Skill 与工具服务 | 著作权归开发者，许可由其自行选择，可以开源也可以专有；使用、分发和商业安排按其条款。 |
| 任何插件中包含的第三方代码       | 保留原有的许可证、著作权声明和 NOTICE 文件。                                         |

不含 KeeCo 代码、通过公开的插件接口接入的独立插件，适用它自己的许可。复制或修改了 KeeCo 代码的插件，或与 KeeCo 合并为一个程序后再分发的插件，则与 KeeCo 一起适用 AGPL。名称叫"插件"、拆成独立的包或选择某种传输方式，都不能决定这一点，决定因素是实际的集成方式。本说明不授予链接例外。参见 [AGPL 第 5 条](https://www.gnu.org/licenses/agpl-3.0.en.html#section5)及 [GNU 插件问答](https://www.gnu.org/licenses/gpl-faq.html#GPLPlugins)。

上架、安装或调用插件，不会把插件著作权转给 KeeCo，也不改变它的许可。插件作者应发布许可证或明确的使用条款；公开仓库没有声明许可证，不代表允许他人复用。

软件许可与运行授权是两回事。软件许可不代表有权读取用户的文件、凭据或外部账号，安装插件也不授予它所调用的模型或服务的使用权。

### 商业授权

商业授权面向无法满足 AGPL 的用途，常见的有：

- 分发 KeeCo 或包含 KeeCo 代码的产品，但不公开源码；
- 向外部用户托管修改过的 KeeCo，但不向他们提供源码；
- 以附加了 AGPL 所不允许的限制的条款交付 KeeCo。

如有需要，请提交[商业授权咨询](https://github.com/TongmingLAIC/KeeCo/issues/new?template=licensing.yml)，用不涉密的方式说明版本、集成方式和分发模式，维护者会安排私下跟进。不要在公开 Issue 中填写商业机密、个人联系方式或凭据。

商业授权只以相关权利人或其授权代表签署的书面协议为准，提出咨询或进行讨论不产生任何授权。协议只能覆盖许可方有权处置的代码；采用其他许可的组件继续适用各自条款，第三方插件由其开发者自行授权。

### 贡献

贡献者保留著作权。向 KeeCo 核心或自研插件提交的新的原创贡献采用 `AGPL-3.0-only`；对单独许可组件的修改继续适用该组件的条款。提交独立插件或其目录条目，不改变该插件的许可。

提交贡献**不转让著作权，本身也不允许任何人将其用于商业重新许可**，这项许可须另行向贡献者取得。本协议选择不改变第三方代码的许可，也不撤销此前已按其他许可授予的权利。详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

### 第三方组件

带有自己许可证的组件继续适用该许可证；再分发 KeeCo 时，保留其著作权声明、LICENSE 和 NOTICE 文件。

| 组件                          | 许可证                   | 查阅位置                                                                                                                     |
| ----------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Cordis、Cosmokit、Schemastery | MIT                      | [运行时来源与声明](docs/runtime/THIRD-PARTY-NOTICES.md)及各包的 `LICENSE`                                                    |
| DeepSeek Harness 会话渲染器   | MIT                      | [packages/dsh-conversation-core/LICENSE](packages/dsh-conversation-core/LICENSE)                                             |
| LinkeeMem                     | Apache-2.0、BSD-2-Clause | [LICENSE](packages/linkeemem/LICENSE) · [NOTICE](packages/linkeemem/NOTICE) · [PScript](packages/linkeemem/PScript-LICENSE)  |
| OmniRoute 模型编解码          | MIT                      | [packages/model-adapters/upstream/LICENSE.omniroute](packages/model-adapters/upstream/LICENSE.omniroute)                     |
| ZCode 工具结果展示            | Apache-2.0               | [src/client/app/session/tool-presentation/LICENSE](src/client/app/session/tool-presentation/LICENSE)                         |
| Molecule 文件浏览器           | MIT                      | [src/client/components/advanced/fileExplorer/molecule/LICENSE](src/client/components/advanced/fileExplorer/molecule/LICENSE) |
| AppWeave                      | 木兰宽松许可证第 2 版    | [vendor/appweave/LICENSE](vendor/appweave/LICENSE)                                                                           |
| Excalidraw                    | MIT                      | [public/licenses/excalidraw-0.18.1.txt](public/licenses/excalidraw-0.18.1.txt)                                               |

上表列出保存在源码树中的组件。通过 npm 安装的依赖在各自目录中附带许可证。KeeCo 的商业协议不能免除其他权利人的许可条件，模型供应商和外部服务继续适用各自的服务条款。

### 参考

- [GNU AGPL v3](https://www.gnu.org/licenses/agpl-3.0.html)，重点是第 2、4–6 和 13 条。
- [FSF：AGPLv3 基础说明](https://www.fsf.org/bulletin/2021/fall/the-fundamentals-of-the-agplv3)。
- 仓库中的协议文本取自 [SPDX license-list-data](https://github.com/spdx/license-list-data/blob/main/text/AGPL-3.0-only.txt)。
- 担保排除与责任限制见[安全与免责声明](SAFETY.md#中文说明)。
