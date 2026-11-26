# KeeCo licensing / 开源协议与商业授权

[English](#english) · [简体中文](#中文说明)

## English

### Open-source license

Except where a file or component specifies its own license, original code in KeeCo's core and KeeCo-developed plugins is licensed under the **GNU Affero General Public License, version 3 only** (`AGPL-3.0-only`). The full, unmodified license is in [LICENSE](LICENSE). This guide is explanatory and adds no terms or restrictions.

AGPL permits noncommercial and commercial use, including charging for copies or services. You do not need to purchase a commercial license merely because you are a company or earn revenue.

| Use                                                                              | License implications                                                                                                                                            |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run an unmodified copy                                                           | Permitted by the AGPL, including for business use.                                                                                                              |
| Redistribute source or binaries, with or without changes                         | Follow applicable notice, licensing and Corresponding Source requirements in sections 4–6. Source obligations include required build and installation material. |
| Modify KeeCo and let users interact with it remotely over a network              | Section 13 requires a prominent offer of the Corresponding Source of that version, available at no charge to those users.                                       |
| Distribute a closed-source derivative, or withhold source where AGPL requires it | Obtain an appropriate separate license from the relevant rights holders before doing so.                                                                        |

Precise obligations depend on the work and how it is used. An unrelated application is not automatically covered just because it communicates with KeeCo; whether software forms a combined or derivative work must be assessed for the actual integration. User documents and model outputs are not automatically AGPL-licensed merely because KeeCo processed them (section 2).

### Plugins and extensions

KeeCo provides much of its functionality through plugins. A plugin's author, copyright owner and license must be identified independently of where the plugin appears in the catalog.

| Scope                                                     | Applicable terms                                                                                                                                                                       |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KeeCo core and KeeCo-developed plugins                    | Original code follows `AGPL-3.0-only`, unless a file or component states otherwise. Included upstream code retains its existing terms.                                                 |
| Independent third-party plugins, skills and tool services | Developers or other rights holders retain copyright and choose and declare their licenses. Their terms govern permitted use, modification, redistribution and commercial arrangements. |
| Third-party code incorporated into a plugin               | Preserve its copyright, license and NOTICE files; the plugin's declared license cannot remove those obligations.                                                                       |
| User documents, task data and generated work              | Processing through KeeCo does not itself assign an AGPL license. Existing rights and applicable input, tool and service terms still matter.                                            |

Catalog listing, installation or invocation does not transfer a plugin's copyright to KeeCo or, by itself, change its license. Independent third-party authors may offer open-source or proprietary plugins where their implementation and integration permit it. A plugin author should publish a license or explicit usage terms, identify upstream dependencies, and distinguish software licensing from model or service fees. A publicly accessible repository without a license does not automatically grant reuse rights.

The AGPL still applies to code copied or modified from KeeCo and to combined works within its scope. Calling something a plugin, using a separate package, or choosing a transport does not by itself determine whether it is legally independent. If an integration forms a covered combined or derivative work, satisfy the applicable license conditions or obtain the necessary separate permission from the relevant rights holders. This guide does not grant a blanket linking exception. See [AGPL section 5](https://www.gnu.org/licenses/agpl-3.0.en.html#section5) and the [GNU FAQ on plugins](https://www.gnu.org/licenses/gpl-faq.html#GPLPlugins).

Runtime authorization is separate from licensing: a license does not grant access to a user's files, credentials or external accounts. KeeCo commercial agreements cover only the rights expressly included in them; third-party plugin licensing and support must be arranged with the relevant developer or rights holder.

### Commercial licensing

If your planned distribution or service cannot meet AGPL obligations, open a [licensing inquiry](https://github.com/TongmingLAIC/KeeCo/issues/new?title=Commercial%20licensing%20inquiry) with a nonconfidential description and ask the maintainers to arrange private follow-up. Include the version, integration, distribution model and obligations for which you need alternative terms. Do not post private business material, personal contact details or credentials in a public issue.

A commercial license requires a separate written agreement with the relevant rights holders or their authorized representative. An inquiry, payment discussion or README does not itself grant alternative rights. Scope, price, support and redistribution rights are agreed separately. Only code and rights the licensors control can be included; third-party and contributor rights must be accounted for.

### Contributions and existing rights

Contributors retain their copyright. New original contributions to AGPL-covered KeeCo core code and KeeCo-developed plugins are submitted under `AGPL-3.0-only`; changes to separately licensed components preserve their applicable terms. Contributing an independent third-party plugin or its catalog entry does not, by itself, transfer its copyright or relicense its implementation. See [CONTRIBUTING.md](CONTRIBUTING.md).

A contribution alone does **not** transfer copyright or grant commercial relicensing permission. Additional permission needed for a commercial agreement must be obtained separately. This license selection does not retroactively relicense third-party code or contributions for which the project lacks the necessary permission, or withdraw rights already granted under earlier licenses.

### Third-party components

Keep existing copyright, LICENSE and NOTICE files. In particular, consult:

- [Runtime provenance and notices](docs/runtime/THIRD-PARTY-NOTICES.md), including Cordis and DeepSeek Harness sources.
- [Conversation renderer license](packages/dsh-conversation-core/LICENSE).
- [LinkeeMem license](packages/linkeemem/LICENSE), [NOTICE](packages/linkeemem/NOTICE) and [PScript license](packages/linkeemem/PScript-LICENSE).
- [Model adapter upstream notice](packages/model-adapters/upstream/LICENSE.omniroute).
- Licenses shipped with other dependencies and vendored components.

These are navigation pointers, not a complete distribution inventory. A KeeCo commercial agreement cannot waive another rights holder's conditions. API providers and external services retain their own service terms.

### Authoritative references

- [GNU AGPL v3](https://www.gnu.org/licenses/agpl-3.0.html), especially sections 2, 4–6 and 13.
- [FSF: The fundamentals of the AGPLv3](https://www.fsf.org/bulletin/2021/fall/the-fundamentals-of-the-agplv3).
- The checked-in license text is reproduced from the [SPDX license-list-data copy](https://github.com/spdx/license-list-data/blob/main/text/AGPL-3.0-only.txt).

## 中文说明

### 开源许可

除文件或组件另有声明外，KeeCo 核心及 KeeCo 自研插件的原创代码采用 **GNU Affero General Public License，仅第 3 版**，SPDX 标识为 `AGPL-3.0-only`。完整、未改写的协议见 [LICENSE](LICENSE)。本指南只作解释，不增加条款或限制。

AGPL 允许非商业和商业使用，包括收费分发或提供服务。不会仅因为使用者是企业，或获得收入，就要求购买商业授权。

| 使用方式                                       | 协议要求                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 运行未修改版本                                 | AGPL 允许，包括商业用途。                                                                 |
| 分发原版或修改后的源码、二进制程序             | 遵守第 4–6 条中适用的声明保留、许可和对应源码提供要求；对应源码包括必要的构建与安装材料。 |
| 修改 KeeCo 后，通过网络让用户远程交互          | 第 13 条要求显著提供获取该版本对应源码的机会，并向这些用户免费提供源码访问。              |
| 闭源分发衍生作品，或不愿履行适用的源码提供义务 | 应事先向相关权利人取得适当的独立授权。                                                    |

具体义务取决于作品和使用方式。独立应用不会仅因与 KeeCo 通信就自动适用 AGPL；是否形成组合或衍生作品，需要根据实际集成方式判断。用户文档和模型输出不会仅因由 KeeCo 处理就自动采用 AGPL，见协议第 2 条。

### 插件与扩展

KeeCo 的大量能力通过插件提供。插件的开发者、著作权人和许可证应独立声明，不能仅根据它在插件库中的位置判断。

| 范围                             | 适用许可                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------ |
| KeeCo 核心与 KeeCo 自研插件      | 原创代码遵循 `AGPL-3.0-only`，文件或组件另有声明的除外；引入的上游代码保留原许可。         |
| 独立第三方插件、Skill 与工具服务 | 著作权归开发者或其他权利人，由其自行选择并声明许可；使用、修改、分发与商业安排遵循其条款。 |
| 插件中引用的第三方代码           | 保留原有著作权、许可证与 NOTICE；插件自己的许可声明不能免除这些义务。                      |
| 用户文档、任务数据与生成成果     | 不会仅因经 KeeCo 处理就自动适用 AGPL；仍需考虑既有权利及输入、工具和服务条款。             |

上架、安装或调用插件，不会把插件著作权转移给 KeeCo，也不会单凭这些行为改变其许可。独立第三方开发者可以在其实现和集成方式允许的范围内提供开源或专有插件。发布时应提供许可证或明确的使用条款，标明上游依赖，并区分软件许可与模型、服务费用。公开代码仓库未声明许可证，不等于自动允许他人复用。

复制或修改 KeeCo 代码，以及形成 AGPL 覆盖的组合作品时，仍须履行相应义务。命名为“插件”、拆分为独立包或选择某种传输方式，本身不能决定法律上的独立性；若形成受约束的组合或衍生作品，须满足适用许可，或向相关权利人取得必要的独立授权。本说明不授予一概适用的链接例外。参见 [AGPL 第 5 条](https://www.gnu.org/licenses/agpl-3.0.en.html#section5)及 [GNU 插件问答](https://www.gnu.org/licenses/gpl-faq.html#GPLPlugins)。

运行授权与软件许可分别管理：软件许可不代表有权读取用户文件、凭据或外部账号。KeeCo 商业协议仅覆盖协议明确授予的权利，第三方插件的商业授权与支持应联系相应开发者或权利人。

### 商业授权联系流程

如果计划中的分发或服务无法满足 AGPL 义务，请提交[商业授权咨询](https://github.com/TongmingLAIC/KeeCo/issues/new?title=Commercial%20licensing%20inquiry)，用不涉密的描述说明需求，并请维护者安排私下跟进。建议说明版本、集成方式、分发模式，以及希望通过独立条款解决的义务。不要在公开 Issue 中填写商业机密、个人联系方式或凭据。

商业授权须由相关权利人或其授权代表另行签署书面协议。提出咨询、讨论费用或阅读 README 都不代表已获得其他许可。范围、价格、支持和再分发权利另行约定；许可方只能授予其有权控制的代码和权利，并须处理第三方及贡献者权利。

### 贡献和既有权利

贡献者保留著作权。对 KeeCo 核心及自研插件中的 AGPL 代码提交新的原创贡献时，采用 `AGPL-3.0-only`；对单独许可组件的修改保留其适用条款。提交独立第三方插件或其目录条目，本身不代表转移其著作权或变更插件实现的许可。详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

提交贡献本身**不转让著作权，也不自动授权商业重新许可**。商业协议所需的额外许可须单独取得。本次协议选择不会追溯变更第三方代码或项目无权重新许可的贡献，也不会撤销此前已授予的许可权利。

### 第三方范围

保留已有的著作权声明、LICENSE 和 NOTICE。可通过英文部分的组件链接查阅运行时、会话渲染器、LinkeeMem、模型适配器及其他依赖的许可证。这些链接是导航，不是完整的分发组件清单。

KeeCo 的商业协议不能免除其他权利人的许可条件，模型供应商和外部服务继续适用各自条款。完整义务以 [LICENSE](LICENSE) 英文原文和实际签署的独立协议为准。
