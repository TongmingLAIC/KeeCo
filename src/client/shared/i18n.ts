import interfaceZh from './locales/interface-zh-CN.json';
import interfaceEn from './locales/interface-en-US.json';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import zhCNLocale from './locales/zh-CN.json';
import enUSLocale from './locales/en-US.json';

export type LanguageCode = 'zh-CN' | 'en-US';

export const languageOptions: Array<{ label: string; value: LanguageCode }> = [
  { label: '简体中文', value: 'zh-CN' },
  { label: 'English', value: 'en-US' }
];

const LANGUAGE_STORAGE_KEY = 'tlaic.language';

export function isLanguageCode(value: string | null | undefined): value is LanguageCode {
  return languageOptions.some((option) => option.value === value);
}

export function normalizeLanguage(value: string | null | undefined): LanguageCode {
  return value?.startsWith('en') || value === 'ja-JP' || value === 'ko-KR' ? 'en-US' : 'zh-CN';
}

function readStoredLanguage(): LanguageCode {
  if (typeof window === 'undefined') return 'zh-CN';
  try {
    const value = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    const language = normalizeLanguage(value);
    if (value !== language) persistLanguage(language);
    return language;
  } catch {
    return 'zh-CN';
  }
}

function persistLanguage(language: string) {
  if (typeof window === 'undefined' || !isLanguageCode(language)) return;
  try {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  } catch {
    // Storage can be unavailable; the live language still applies.
  }
}

const baseResources = {
  'zh-CN': {
    translation: {
      errors: {
        oauth_state_invalid: '登录授权已过期或已使用，请返回登录页重新发起飞书登录。',
        oauth_origin_invalid: '登录回调来源不匹配，请从当前站点重新发起飞书登录。',
        feishu_disabled: '飞书登录暂未启用，请联系平台管理员。',
        feishu_exchange_failed: '飞书授权验证失败，请返回登录页重新授权。',
        feishu_identity_failed: '暂时无法获取飞书身份信息，请重新授权后再试。',
        feishu_registration_failed:
          '账号初始化暂时失败，请重新发起飞书登录；若仍失败，请联系平台管理员。',
        feishu_personal_app_registration_failed: '飞书网页登记未完成，请重新授权。',
        external_identity_org_mismatch:
          '飞书企业身份与已有绑定不一致，请使用原飞书身份登录或联系管理员。',
        external_identity_unbound: '该外部身份尚未关联账号，请联系平台管理员。',
        bound_user_inactive: '该账号或其访问权限已停用，请联系管理员。',
        account_unavailable: '该账号暂不可用，请联系管理员。',
        E100001: '账号不存在，请检查后重新输入',
        E100002: '密码错误，请重新输入',
        E100003: '账号已停用，请联系管理员',
        E100004: '工作区已停用，请联系平台管理员',
        E100005: '当前企业邮箱不允许登录此工作区',
        E100006: '该账号无权登录当前入口，请使用对应角色账号',
        E100007: '尝试次数过多，请稍后再试',
        E100008: '账号或登录凭证无效，请检查后重试',
        E100009: '登录服务暂时不可用，请稍后重试',
        E100010: '请输入企业邮箱和密码',
        E100011: '登录状态已失效，请重新登录',
        E100012: '身份服务暂时不可用，请稍后重试',
        E100013: '当前应用已登录其他账号，请先退出后再登录',
        E100014: '发送过于频繁，请稍后再试',
        E100015: '当前飞书组织尚未绑定工作区，请联系管理员',
        E100016: '需要授权读取飞书邮箱后才能登录',
        E200001: '请选择或指定要调用的模型',
        E200002: '模型不存在，请检查模型名称后重试',
        E200003: '当前账号未获授权使用该模型，请联系管理员开通',
        E200004: '尚未选择默认模型，请先在个人设置中指定',
        E200005: '所选模型不支持当前调用协议',
        E200006: '上游模型服务请求失败，请稍后重试',
        E200007: '当前凭证无权执行该网关请求',
        E200008: '已超出网关配额，请稍后再试或联系管理员',
        E200009: '请求过于频繁，请稍后再试',
        E200010: '网关请求无效，请检查参数后重试',
        E200011: '当前请求没有可用的授权供应商路由，请联系管理员检查模型路由配置',
        loginAttemptFeedback:
          '{{message}}，剩余重试次数（{{remaining}}/{{maximum}}），{{retryAfterSeconds}} 秒后重置'
      },
      common: {
        appName: 'KeeCo',
        tenant: 'KeeCo',
        refresh: '刷新',
        createEmployee: '创建成员',
        search: '搜索成员、实例、模型',
        language: '语言',
        theme: '主题',
        tenantLabel: '租户',
        model: '模型',
        member: '成员',
        name: '姓名',
        email: '邮箱',
        provider: '供应商',
        status: '状态',
        action: '操作',
        detail: '详情',
        quota: '额度',
        cost: '费用',
        tokens: 'Token',
        stableUrl: '稳定地址',
        role: '角色',
        department: '部门',
        all: '全部',
        enabled: '启用',
        disabled: '停用',
        cpu: 'CPU',
        memory: '内存',
        close: '关闭',
        cancel: '取消',
        confirm: '确认',
        dateRangeToday: '今日',
        dateRangeWeek: '本周',
        dateRangeMonth: '本月',
        dateRangeYear: '本年',
        dateRangeBilling: '结算周期',
        dateRangeRecent7: '最近 7 天',
        dateRangeBillingPeriod: '本账期'
      },
      metric: {
        tenantCount: '租户数',
        activeEmployees: '活跃成员',
        availableModels: '可用模型',
        runningInstances: '运行实例',
        todayRequests: '今日请求',
        monthlyCost: '月度费用'
      },
      shell: {
        settings: '设置',
        settingsAria: '网站设置',
        preferences: '显示与偏好',
        siteManagement: '网站管理',
        appearance: '通用设置',
        appearanceDescription: '语言、主题与使用偏好',
        themeColors: '主题色',
        themeColorsDescription: '影响全局按钮、状态和业务强调色',
        siteInfo: '站点信息',
        siteInfoDescription: '租户、应用和网关状态',
        docsDescription: '查看平台使用文档',
        securityDescription: '访问安全和权限配置',
        gateway: '网关',
        scope: '应用',
        version: '版本',
        docs: '文档',
        security: '安全',
        privacy: '隐私',
        rights: '保留所有权利'
      },
      sidebarAccount: {
        openMenu: '打开 {{name}} 的账户菜单',
        menuLabel: '账户与设置',
        manageAccount: '账户与设置',
        settingsGroup: '设置',
        appearanceHint: '主题模式与色彩主题',
        accountHint: '个人资料与安全',
        enterpriseAuthHint: '第三方登录与 SSO',
        aboutHint: '产品信息与版本',
        helpHint: '帮助资源与反馈',
        returnCenter: '返回平台中心',
        returnCenterHint: '返回平台级租户管理',
        logoutHint: '结束当前会话'
      },
      auth: {
        welcome: '欢迎登录',
        subtitle: '企业级 AI 中台 · 多模型网关',
        enterpriseSecurity: '企业级安全',
        termsOfService: '服务条款',
        heroLineOne: '让 AI 成为',
        heroLineTwoLead: '每个团队的',
        heroHighlight: '日常生产力',
        heroSubtitle: '企业级 AI 中台，统一管理Agent实例',
        tenantId: '工作区 ID',
        tenantIdPlaceholder: '留空将按邮箱自动匹配',
        email: '邮箱',
        emailPlaceholder: 'you@example.com',
        accountLabel: '邮箱或用户名',
        accountPlaceholder: '请输入邮箱或用户名',
        accountRequired: '请输入邮箱或用户名',
        password: '密码',
        passwordPlaceholder: '请输入密码',
        passwordRequired: '请输入密码',
        rememberMe: '记住我',
        staySignedIn: '在此设备上保持登录',
        alternative: '或',
        forgotPassword: '忘记密码？',
        forgotPasswordSubmitting: '提交中…',
        forgotPasswordAccepted: '如果账号存在，密码重置说明将发送至该邮箱',
        forgotPasswordFailed: '密码重置请求提交失败，请稍后重试',
        currentPassword: '当前密码',
        currentPasswordRequired: '请输入当前密码',
        changePasswordRequired: '请先设置新密码',
        changePasswordTitle: '设置新密码',
        changePasswordDescription: '当前账号使用初始密码登录，请设置一个新的长期密码后继续。',
        changePasswordOk: '保存并进入',
        changePasswordCancel: '退出登录',
        changePasswordSuccess: '密码已更新',
        changePasswordFailed: '密码更新失败',
        newPassword: '新密码',
        newPasswordRequired: '请输入新密码',
        newPasswordMin: '新密码至少 8 位',
        confirmPassword: '确认新密码',
        confirmPasswordRequired: '请再次输入新密码',
        confirmPasswordMismatch: '两次输入的密码不一致',
        signIn: '登录',
        signingIn: '登录中…',
        or: '或使用第三方登录',
        ssoComingSoon: '即将支持，敬请期待',
        socialLoginDivider: '或使用以下方式登录',
        socialLoginDeveloping: '开发中',
        wecom: '企业微信',
        wecomNotConfigured: '企业微信登录尚未配置',
        dingtalk: '钉钉',
        dingtalkLogin: '使用钉钉登录',
        dingtalkNotConfigured: '钉钉登录未配置',
        dingtalkLoginFailed: '钉钉登录失败，请稍后重试',
        dingtalkStateInvalid: '钉钉登录状态已失效，请重新发起登录',
        feishu: '飞书',
        feishuLogin: '使用飞书登录',
        feishuProgress: {
          redirect: '正在前往飞书',
          redirectHint: '请在飞书完成登录授权',
          callback: '正在验证飞书身份',
          callbackHint: '验证通过后将自动返回',
          profile: '基本资料',
          profileHint: '用飞书姓名和账号标识确认你的身份。',
          email: '邮箱地址',
          emailHint: '用飞书返回的邮箱匹配 {{product}} 账号。',
          workspace: '返回工作区',
          workspaceHint: '登录后自动回到你刚才的页面。'
        },
        feishuNotConfigured: '飞书登录未配置',
        feishuLoginFailed: '飞书登录失败，请稍后重试',
        feishuOrgNotBound: '当前飞书企业尚未接入本平台，请联系工作区管理员绑定飞书 Tenant Key',
        feishuEmailScopeRequired: '飞书未返回邮箱，请管理员开通“获取用户邮箱信息”权限后重新授权',
        passwordMode: '密码登录',
        passwordModeHint: '使用账号与密码登录',
        emailOtpMode: '邮箱验证码',
        emailOtpModeHint: '通过企业邮箱收取验证码',
        loginModeSwitch: '选择登录方式',
        enterpriseEmailLabel: '企业邮箱',
        enterpriseEmailPlaceholder: '请输入企业邮箱',
        enterpriseEmailRequired: '请输入企业邮箱',
        emailOtpSend: '发送验证码',
        emailOtpResend: '重新发送',
        emailOtpResendIn: '{{seconds}} 秒后可重发',
        emailOtpSending: '发送中…',
        emailOtpSent: '验证码已发送，请查收邮箱',
        emailOtpSendFailed: '验证码发送失败，请稍后重试',
        emailOtpRateLimited: '发送过于频繁，请稍后再试',
        emailOtpCode: '验证码',
        emailOtpCodeRequired: '请输入验证码',
        emailOtpCodePlaceholder: '请输入 6 位验证码',
        loginLocked: '尝试次数过多，请稍后再试',
        wecomLogin: '使用企业微信登录',
        wecomLoginFailed: '企业微信登录失败，请稍后重试',
        oauthStateInvalid: '第三方登录状态已失效，请重新发起登录',
        processingEyebrow: '安全登录',
        processingTitle: '正在完成登录',
        processingDescription: '正在验证身份并准备工作区，请稍候。',
        processingIdentity: '正在验证登录…',
        processingSlow: '处理时间比预期稍长，请继续等待。',
        processingFailed: '登录未完成',
        backToLogin: '返回登录',
        unsigned: '未登录',
        unsignedHint: '登录后可同步会话与个人能力',
        sessionExpired: '登录已过期',
        sessionExpiredDescription: '当前登录状态已失效，请重新登录后继续。',
        sessionExpiredOk: '重新登录',
        historyAfterLogin: '登录后查看历史会话',
        unsignedEmptyHint: '同步会话、目录和个人能力',
        goToSignIn: '去登录',
        catalogAfterLogin: '登录后查看目录',
        agentsAfterLogin: '登录后查看智能体',
        skillsAfterLogin: '登录后查看技能',
        pluginsAfterLogin: '登录后查看插件',
        workflowsAfterLogin: '登录后查看工作流',
        modelsAfterLogin: '登录后查看模型',
        searchAfterLogin: '登录后搜索会话与能力',
        profileAfterLogin: '登录后查看个人资料',
        launchAfterLogin: '登录后启动智能体',
        workspaceAfterLogin: '登录后进入工作区',
        chooseTenant: '选择要进入的工作区',
        chooseTenantDescription: '该邮箱在多个工作区均有账号，请选择一个',
        chooseAccess: '选择本次登录身份',
        chooseAccessDescription: '请选择要进入的平台、租户管理台或应用',
        switchAccessGroup: '管理入口',
        switchAccessFailed: '切换入口失败，请重新登录后再试',
        switchContextHint: '切换至 {{tenant}}',
        consoleEntry: '控制台',
        platformEntry: '平台管理',
        workspaceEntry: '返回工作台',
        switchTo: {
          platform: '平台管理',
          admin: '控制台',
          app: '返回应用'
        },
        surface: {
          platform: '平台管理',
          admin: '租户管理',
          app: '应用'
        },
        enter: '进入',
        invalidCredentials: '账号或密码错误',
        accountNotFound: '账号不存在，请检查后重新输入',
        passwordIncorrect: '密码错误，请重新输入',
        accountSessionConflict: '当前应用已登录其他账号，请先退出后再登录',
        logout: '退出登录',
        logoutConfirm: '确定退出当前账号吗？',
        logoutOk: '退出',
        logoutCancel: '取消',
        brandTagline: '企业级 AI 基础设施',
        capabilityPill: '支持多租户管理 · 容器化编排 · 智能监控告警 · 全链路审计',
        cardSubtitle: '企业级 AI 中台，统一管理Agent实例',
        platformEntrance: '安全、统一、可观测的 AI 平台入口',
        capabilitySecurityTitle: '数据安全',
        capabilitySecurityDescription: '加密传输与权限防护',
        capabilityElasticTitle: '容器编排',
        capabilityElasticDescription: '稳定调度，可靠交付',
        capabilityTenantTitle: '租户隔离',
        capabilityTenantDescription: '资源隔离，安全合规',
        capabilityOpenTitle: '生态接入',
        capabilityOpenDescription: '标准 API 与生态兼容',
        featureUnified: '实例纳管',
        featureElastic: '配额策略',
        featureControl: '权限治理',
        featureOps: '运维观测',
        featureSecurity: '企业级安全',
        featureGateway: '多模型统一网关',
        featureQuota: '弹性配额与用量',
        languageSwitch: '切换界面语言',
        loginStoryLines: [
          { body: '每一程，都从一束微光启航' },
          { body: '我们循光相遇，在彼此眼中认出方向' },
          { body: '从一句回应开始，到一路并肩守望' },
          { body: '智能记住每次选择，也听见未说的愿望' },
          { body: '散落的经验，在一次次同行中汇成回响' },
          { body: '一个人的灵感，渐渐点亮众人的星芒' },
          { body: '记忆开始沉淀，智慧由此生长' },
          { body: '我们一步步向前，终将抵达更远的地方' },
          { body: '当今天终于成为曾经向往的模样' },
          { body: '新的故事，又从下一束微光启航' }
        ],
        loginDawnStoryLines: [
          { body: '天光越过云隙，新的一天轻轻展开' },
          { body: '清晨唤醒远方，也唤醒未完成的想象' },
          { body: '每一次思考，都在晨光里找到方向' },
          { body: '智能循光而来，接住转瞬即逝的灵感' },
          { body: '彼此的经验相遇，答案便逐渐清晰' },
          { body: '工作不止抵达，也是一场共同生长' },
          { body: '带着昨日的积累，走向今天的创造' },
          { body: '从这里启程，让寻常日子渐渐闪亮' },
          { body: '当晨曦铺满窗前，新的可能已经发芽' },
          { body: '曙光正好，新的故事等你继续' }
        ],
        loginCardSubtitle: '使用你的账号继续',
        passwordIntroEyebrow: '首次登录',
        passwordIntroTitleLead: '设置专属密码',
        passwordIntroTitleTrail: '保护账号安全',
        passwordIntroSubtitle: '初始密码只用于首次验证。更新后即可继续进入当前工作台。',
        passwordGuidanceTitle: '设置密码时建议',
        passwordGuidanceLength: '至少使用 8 个字符',
        passwordGuidanceGuessing: '避免姓名、邮箱等易猜内容',
        passwordGuidanceUnique: '不要与其他账号共用密码',
        tenantIntroEyebrow: '多工作区账号',
        tenantIntroTitleLead: '选择工作区',
        tenantIntroTitleTrail: '使用对应权限',
        tenantIntroSubtitle:
          '同一账号在不同工作区可能拥有不同角色和资源，请选择本次要进入的工作区。',
        tenantGuidanceTitle: '选择前请确认',
        tenantGuidanceName: '核对工作区名称',
        tenantGuidanceIsolation: '不同工作区的数据彼此隔离',
        tenantGuidanceAccess: '进入后加载对应角色与资源',
        tenantCardTitle: '工作区选择',
        accessIntroEyebrow: '多身份账号',
        accessIntroTitleLead: '选择登录身份',
        accessIntroTitleTrail: '进入对应工作台',
        accessIntroSubtitle:
          '同一账号可能拥有平台、租户管理或应用访问权限，请选择本次要激活的访问上下文。',
        accessGuidanceTitle: '选择前请确认',
        accessGuidancePlatform: '核对要进入的平台或工作区',
        accessGuidanceRole: '确认本次使用的角色身份',
        accessGuidanceActivation: '确认后激活对应工作台',
        accessCardTitle: '身份与平台选择',
        transitionEyebrow: '账号安全确认',
        transitionHeroTitleLead: '完成安全设置',
        transitionHeroTitleTrail: '进入工作台',
        transitionHeroSubtitle: '设置完成后，我们会将你带到当前账号对应的工作台。',
        transitionStatusLabel: '账号准备状态',
        transitionStepIdentity: '账号已验证',
        transitionStepTenant: '工作区已匹配',
        transitionStepAccess: '权限已就绪',
        transitionCardTitle: '账号安全设置',
        transitionExpiredTitle: '登录中转已失效',
        transitionExpiredDescription: '请回到登录页重新发起登录，或使用当前密码完成校验。',
        transitionBackToLogin: '返回登录',
        transitionFlowIdentity: '身份',
        transitionFlowTenant: '租户',
        transitionFlowGateway: '模型网关',
        transitionFlowRuntime: '实例入口',
        transitionFlowTelemetry: '审计与观测'
      },
      theme: {
        system: '跟随系统',
        light: '明亮',
        dark: '暗色',
        colors: {
          primary: 'Primary 主色',
          info: 'Info 信息',
          success: 'Success 成功',
          warning: 'Warning 警告',
          error: 'Error 错误'
        },
        packages: {
          default: { name: 'KeeCo 默认' },
          deepsea: { name: '深海' },
          sunshine: { name: '酷日暖阳' },
          forest: { name: '森林' },
          dusk: { name: '落日霞光' },
          porcelain: { name: '青花瓷' },
          starry: { name: '深邃星空' },
          aurora: { name: '北境流光' }
        }
      },
      console: {
        center: '中心控制台',
        workspace: '租户控制台',
        team: '团队控制台',
        centerShort: '中心',
        workspaceShort: '租户',
        teamShort: '团队'
      },
      status: {
        invited: '邀请中',
        none: '无实例',
        active: '启用',
        suspended: '停用',
        archived: '归档',
        paused: '暂停',
        connected: '已连接',
        warning: '告警',
        creating: '创建中',
        starting: '启动中',
        running: '运行中',
        stopped: '已停止',
        degraded: '降级',
        pending: '等待中',
        scheduled: '已调度',
        queued: '排队中',
        rejected: '已拒绝',
        evicted: '已驱逐',
        unhealthy: '异常',
        failed: '失败',
        missing: '丢失',
        unknown: '未知',
        recovering: '恢复中',
        enabled: '启用',
        disabled: '停用'
      },
      nav: {
        tenants: '租户与授权',
        tenantUsers: '成员管理',
        tenantLlm: 'API 与供应商',
        tenantModels: '可用模型',
        instances: '实例编排',
        usage: '用量与配额',
        teamOverview: '团队总览',
        teamMembers: '团队成员',
        teamModels: '团队模型',
        teamUsage: '团队用量'
      },
      roles: {
        systemAdmin: '系统管理员',
        platformOperator: '平台运营管理员',
        licenseAdmin: '授权管理员',
        platformAuditor: '平台审计员',
        tenantAdmin: '租户管理员',
        apiAdmin: 'API 管理员',
        modelAdmin: '模型管理员',
        usageAdmin: '用量管理员',
        teamOwner: '团队负责人',
        member: '成员'
      },
      admin: {
        eyebrow: 'KeeCo / 租户优先',
        title: 'KeeCo 管理台',
        description: '先管理租户与授权，再进入租户配置 API、模型和成员。',
        tenantList: '租户与授权',
        tenantDescription: '管理租户、授权套餐、席位和平台级启停。',
        centerScope: 'KeeCo',
        tenantScope: '当前租户',
        currentTeam: '当前团队',
        enterTenant: '进入租户控制台',
        backToTenants: '返回中心控制台',
        backToWorkspace: '返回租户控制台',
        createTenant: '创建租户',
        tenantCode: '租户标识',
        tenantOwner: '租户负责人',
        licensePlan: '授权套餐',
        licensedSeats: '授权席位',
        licenseExpiresAt: '授权到期',
        llmProfile: 'API 配置',
        modelPolicy: '模型策略',
        tenantModels: '可用模型列表',
        tenantAvailableModels: '租户可用模型',
        teamMembers: '团队成员',
        teamModels: '团队模型',
        teamUsage: '团队用量',
        teamQuota: '团队配额',
        defaultOpenModels: '默认开放模型',
        availableToUsers: '用户可见',
        defaultForNewUsers: '新用户默认开放',
        createUserInTenant: '添加成员',
        userModelScope: '成员模型范围',
        allModelsOpen: '全部开放',
        allModelsOpenHint: '默认全部开放，成员继承租户当前可用模型。',
        customModelsHint: '关闭后，可从租户模型列表里指定该成员可用模型。',
        selectUserModels: '选择成员模型',
        llmGatewayConfig: 'API 与供应商',
        authMode: '认证方式',
        rpmLimit: 'RPM 上限',
        tpmLimit: 'TPM 上限',
        firstWin: 'First Win 快速闭环',
        createAccount: '创建成员',
        grantModel: '授权模型',
        createInstance: '创建实例',
        gatewayMetering: '网关计量',
        createAccountDesc: '账号、角色、平台范围',
        grantModelDesc: 'Qwen / DeepSeek 可见性',
        gatewayMeteringDesc: 'Token、费用、配额归因',
        resourceWaterline: '资源水位',
        runtimeEvents: '运行事件',
        schedulingQueue: '调度队列',
        memberList: '成员列表',
        modelCatalog: '模型目录',
        grantPolicy: '授权策略',
        logicalInstances: '逻辑实例与运行容器',
        usageTrend: '本周 Token 趋势',
        quotaRisk: '配额风险',
        instanceHint: '成员绑定稳定逻辑实例；Docker 容器只是当前运行目标，可被重建或迁移。',
        drawerTitle: '成员详情',
        usersDescription: '按状态、团队和模型授权管理成员访问。',
        modelsDescription: '维护模型目录、授权范围和启停状态。',
        instancesDescription: '查看逻辑实例与当前运行目标，处理调度和重建。',
        usageDescription: '跟踪 Token、费用和配额风险。',
        teamOverviewDescription: '查看当前团队的成员、模型、用量和配额风险。',
        teamMembersDescription: '管理团队内成员、角色和负责人。',
        teamModelsDescription: '管理团队可用模型和默认模型范围。',
        teamUsageDescription: '按成员、模型和实例查看团队 Token 与费用。',
        teamModelHint: '团队模型只能从租户已开放模型中授权，不能越过租户边界。',
        teamQuotaHint: '团队配额用于团队内成员和模型调用的用量归因。',
        queueOwner: '对象',
        queueReason: '原因',
        waitTime: '等待时长',
        quotaRiskTeam: '市场运营部有 2 个实例正在等待 small 规格资源。',
        quotaRiskBudget: 'KeeCo 月度费用剩余额度 62%，模型网关未触发阻断。',
        quotaRiskPlan: '建议在周五演示前提升运行实例上限到 50。'
      },
      app: {
        eyebrow: '应用',
        title: '我的 AI 应用',
        currentAccess: '当前入口',
        usageOverview: '本月用量',
        quotaRemaining: '剩余额度',
        monthlyUsage: 'Token 用量',
        costUsage: '费用用量',
        accessPolicy: '访问策略',
        modelPermission: '模型权限',
        instanceStatus: '实例状态',
        instanceHealth: '运行健康',
        availableModels: '可用模型',
        weekUsage: '本周使用',
        applyRecovery: '申请恢复',
        latestEvent: '最新事件',
        runtimeTarget: '运行目标',
        updatedAt: '更新时间',
        activityLog: '实例事件',
        routeStatus: '路由状态',
        personalQuota: '个人额度',
        gatewayNotice: '用户中心不需要配置 API Key，所有请求都经过统一模型网关。'
      }
    }
  },
  'en-US': {
    translation: {
      errors: {
        oauth_state_invalid:
          'This authorization has expired or was already used. Start Feishu sign-in again.',
        oauth_origin_invalid:
          'The callback origin does not match. Start sign-in from this site again.',
        feishu_disabled: 'Feishu sign-in is not enabled. Contact the platform administrator.',
        feishu_exchange_failed: 'Feishu authorization could not be verified. Start sign-in again.',
        feishu_identity_failed:
          'Could not retrieve your Feishu identity. Authorize again and retry.',
        feishu_registration_failed:
          'Account setup could not be completed. Start Feishu sign-in again, or contact the platform administrator if this persists.',
        feishu_personal_app_registration_failed:
          'Feishu registration did not finish. Please try again.',
        external_identity_org_mismatch:
          'Your Feishu organization does not match the existing identity. Use the original Feishu identity or contact an administrator.',
        external_identity_unbound:
          'This external identity is not linked to an account. Contact the platform administrator.',
        bound_user_inactive:
          'This account or its access has been disabled. Contact an administrator.',
        account_unavailable: 'This account is unavailable. Contact an administrator.',
        E100001: 'Account not found. Check the account and try again.',
        E100002: 'Incorrect password. Try again.',
        E100003: 'This account is inactive. Contact your administrator.',
        E100004: 'This workspace is inactive. Contact the platform administrator.',
        E100005: 'This work email is not allowed to access the workspace.',
        E100006: 'This account cannot access this entry. Use an account with the required role.',
        E100007: 'Too many failed attempts. Try again later.',
        E100008: 'Invalid account or credentials. Check your details and try again.',
        E100009: 'Sign-in is temporarily unavailable. Try again later.',
        E100010: 'Enter your work email and password.',
        E100011: 'Your sign-in session has expired. Sign in again.',
        E100012: 'The identity service is temporarily unavailable. Try again later.',
        E100013: 'Another account is signed in. Sign out before continuing.',
        E100014: 'Too many requests. Please wait and try again.',
        E100015: 'This Feishu organization is not connected to a workspace.',
        E100016: 'Allow access to your Feishu email address to sign in.',
        E200001: 'Select or specify a model for this request.',
        E200002: 'The requested model was not found. Check the model name and try again.',
        E200003: 'You are not authorized to use this model. Ask an administrator for access.',
        E200004: 'No default model is selected. Choose a default model in your preferences.',
        E200005: 'The selected model does not support this protocol.',
        E200006: 'The upstream model service request failed. Try again later.',
        E200007: 'This credential is not permitted to make the gateway request.',
        E200008: 'Gateway quota exceeded. Try again later or contact an administrator.',
        E200009: 'Too many gateway requests. Please wait and try again.',
        E200010: 'The gateway request is invalid. Check the parameters and try again.',
        E200011:
          'No authorized provider route is available for this request. Ask an administrator to check the model route configuration.',
        loginAttemptFeedback:
          '{{message}} Remaining attempts ({{remaining}}/{{maximum}}); resets in {{retryAfterSeconds}}s.'
      },
      common: {
        appName: 'KeeCo',
        tenant: 'Default tenant',
        refresh: 'Refresh',
        createEmployee: 'Create member',
        search: 'Search members, instances, models',
        language: 'Language',
        theme: 'Theme',
        tenantLabel: 'Tenant',
        model: 'Model',
        member: 'Member',
        name: 'Name',
        email: 'Email',
        provider: 'Provider',
        status: 'Status',
        action: 'Action',
        detail: 'Details',
        quota: 'Quota',
        cost: 'Cost',
        tokens: 'Token',
        stableUrl: 'Stable URL',
        role: 'Role',
        department: 'Department',
        all: 'All',
        enabled: 'Enabled',
        disabled: 'Disabled',
        cpu: 'CPU',
        memory: 'Memory',
        close: 'Close',
        cancel: 'Cancel',
        confirm: 'Confirm',
        dateRangeToday: 'Today',
        dateRangeWeek: 'This week',
        dateRangeMonth: 'This month',
        dateRangeYear: 'This year',
        dateRangeBilling: 'Billing cycle',
        dateRangeRecent7: 'Last 7 days',
        dateRangeBillingPeriod: 'This billing period'
      },
      metric: {
        tenantCount: 'Tenants',
        activeEmployees: 'Active Members',
        availableModels: 'Available Models',
        runningInstances: 'Running Instances',
        todayRequests: 'Requests Today',
        monthlyCost: 'Monthly Cost'
      },
      shell: {
        settings: 'Settings',
        settingsAria: 'Site settings',
        preferences: 'Display preferences',
        siteManagement: 'Site management',
        appearance: 'General',
        appearanceDescription: 'Language, theme and preferences',
        themeColors: 'Theme colors',
        themeColorsDescription: 'Affects global buttons, status, and business accent colors',
        siteInfo: 'Site information',
        siteInfoDescription: 'Tenant, app, and gateway status',
        docsDescription: 'Open platform documentation',
        securityDescription: 'Review security and permission settings',
        gateway: 'Gateway',
        scope: 'Scope',
        version: 'Version',
        docs: 'Docs',
        security: 'Security',
        privacy: 'Privacy',
        rights: 'All rights reserved'
      },
      sidebarAccount: {
        openMenu: 'Open account menu for {{name}}',
        menuLabel: 'Account and settings',
        manageAccount: 'Account and settings',
        settingsGroup: 'Settings',
        appearanceHint: 'Theme mode and color packages',
        accountHint: 'Profile and security',
        enterpriseAuthHint: 'Third-party sign-in and SSO',
        aboutHint: 'Product info and version',
        helpHint: 'Help resources and feedback',
        returnCenter: 'Back to Platform Center',
        returnCenterHint: 'Return to platform tenant management',
        logoutHint: 'End the current session'
      },
      auth: {
        welcome: 'Sign in',
        subtitle: 'Enterprise AI platform · unified model gateway',
        enterpriseSecurity: 'Enterprise security',
        termsOfService: 'Terms of service',
        heroLineOne: 'Make AI part of',
        heroLineTwoLead: 'every team\u2019s ',
        heroHighlight: 'daily work',
        heroSubtitle: 'Enterprise AI center for unified Agent instance management',
        tenantId: 'Workspace ID',
        tenantIdPlaceholder: 'Leave blank to match by email',
        email: 'Email',
        emailPlaceholder: 'you@example.com',
        accountLabel: 'Email or username',
        accountPlaceholder: 'Enter email or username',
        accountRequired: 'Enter email or username',
        password: 'Password',
        passwordPlaceholder: 'Enter password',
        passwordRequired: 'Enter password',
        rememberMe: 'Remember me',
        staySignedIn: 'Stay signed in',
        alternative: 'or',
        forgotPassword: 'Forgot password?',
        forgotPasswordSubmitting: 'Submitting…',
        forgotPasswordAccepted:
          'If the account exists, reset instructions will be sent to that email',
        forgotPasswordFailed: 'Password reset request failed. Please try again later.',
        currentPassword: 'Current password',
        currentPasswordRequired: 'Enter the current password',
        changePasswordRequired: 'Set a new password first',
        changePasswordTitle: 'Set new password',
        changePasswordDescription:
          'This account signed in with an initial password. Set a new long-term password to continue.',
        changePasswordOk: 'Save and enter',
        changePasswordCancel: 'Sign out',
        changePasswordSuccess: 'Password updated',
        changePasswordFailed: 'Password update failed',
        newPassword: 'New password',
        newPasswordRequired: 'Enter a new password',
        newPasswordMin: 'New password must be at least 8 characters',
        confirmPassword: 'Confirm password',
        confirmPasswordRequired: 'Enter the new password again',
        confirmPasswordMismatch: 'The two passwords do not match',
        signIn: 'Sign in',
        signingIn: 'Signing in…',
        or: 'Or sign in with',
        ssoComingSoon: 'Coming soon',
        socialLoginDivider: 'Or sign in with',
        socialLoginDeveloping: 'In development',
        wecom: 'WeCom',
        wecomNotConfigured: 'WeCom sign-in is not configured',
        dingtalk: 'DingTalk',
        dingtalkLogin: 'Sign in with DingTalk',
        dingtalkNotConfigured: 'DingTalk login is not configured',
        dingtalkLoginFailed: 'DingTalk sign-in failed. Please try again later.',
        dingtalkStateInvalid: 'DingTalk sign-in state expired. Start again.',
        feishu: 'Feishu',
        feishuLogin: 'Sign in with Feishu',
        feishuProgress: {
          redirect: 'Opening Feishu',
          redirectHint: 'Approve sign-in in Feishu',
          callback: 'Verifying your Feishu identity',
          callbackHint: 'You’ll return automatically after verification',
          profile: 'Basic profile',
          profileHint: 'Your Feishu name and account ID confirm your identity.',
          email: 'Email address',
          emailHint: 'Your Feishu email helps match your {{product}} account.',
          workspace: 'Return to your workspace',
          workspaceHint: 'You’ll return to the page you were on after sign-in.'
        },
        feishuNotConfigured: 'Feishu login is not configured',
        feishuLoginFailed: 'Feishu sign-in failed. Please try again later.',
        feishuOrgNotBound:
          'This Feishu organization is not connected yet. Ask your workspace admin to bind the Feishu Tenant Key.',
        feishuEmailScopeRequired:
          'Feishu did not return your email. Ask the app administrator to enable the email permission, then authorize again.',
        passwordMode: 'Password',
        passwordModeHint: 'Sign in with account and password',
        emailOtpMode: 'Email code',
        emailOtpModeHint: 'Receive a code via work email',
        loginModeSwitch: 'Choose sign-in method',
        enterpriseEmailLabel: 'Work email',
        enterpriseEmailPlaceholder: 'Enter your work email',
        enterpriseEmailRequired: 'Enter your work email',
        emailOtpSend: 'Send code',
        emailOtpResend: 'Resend code',
        emailOtpResendIn: 'Resend in {{seconds}}s',
        emailOtpSending: 'Sending…',
        emailOtpSent: 'Verification code sent. Check your inbox.',
        emailOtpSendFailed: 'Could not send the verification code. Try again later.',
        emailOtpRateLimited: 'Too many requests. Please wait and try again.',
        emailOtpCode: 'Verification code',
        emailOtpCodeRequired: 'Enter the verification code',
        emailOtpCodePlaceholder: 'Enter the 6-digit code',
        loginLocked: 'Too many failed attempts. Try again later.',
        wecomLogin: 'Sign in with WeCom',
        wecomLoginFailed: 'WeCom sign-in failed. Please try again later.',
        oauthStateInvalid: 'Sign-in state expired. Start again.',
        processingEyebrow: 'Secure sign-in',
        processingTitle: 'Completing sign-in',
        processingDescription: 'Verifying your identity and preparing the workspace.',
        processingIdentity: 'Verifying sign-in…',
        processingSlow: 'This is taking longer than expected. Please keep this page open.',
        processingFailed: 'Identity authentication failed',
        backToLogin: 'Back to sign-in',
        unsigned: 'Signed out',
        unsignedHint: 'Sign in to sync sessions and personal capabilities',
        sessionExpired: 'Session expired',
        sessionExpiredDescription: 'Your sign-in has expired. Sign in again to continue.',
        sessionExpiredOk: 'Sign in again',
        historyAfterLogin: 'Sign in to see recent sessions',
        unsignedEmptyHint: 'Sync sessions, catalogs, and personal capabilities',
        goToSignIn: 'Sign in',
        catalogAfterLogin: 'Sign in to view the catalog',
        agentsAfterLogin: 'Sign in to view agents',
        skillsAfterLogin: 'Sign in to view skills',
        pluginsAfterLogin: 'Sign in to view plugins',
        workflowsAfterLogin: 'Sign in to view workflows',
        modelsAfterLogin: 'Sign in to view models',
        searchAfterLogin: 'Sign in to search conversations and capabilities',
        profileAfterLogin: 'Sign in to view your profile',
        launchAfterLogin: 'Sign in to launch this agent',
        workspaceAfterLogin: 'Sign in to open this workspace',
        chooseTenant: 'Choose a workspace to enter',
        chooseTenantDescription: 'This email exists in multiple workspaces. Pick one.',
        chooseAccess: 'Choose how to sign in',
        chooseAccessDescription: 'Select the platform, tenant console, or app.',
        switchAccessGroup: 'Management',
        switchAccessFailed: 'Unable to switch access. Sign in again and retry.',
        switchContextHint: 'Switch to {{tenant}}',
        consoleEntry: 'Console',
        platformEntry: 'Platform',
        workspaceEntry: 'Back to workspace',
        switchTo: {
          platform: 'Platform',
          admin: 'Console',
          app: 'Back to app'
        },
        surface: {
          platform: 'Platform administration',
          admin: 'Tenant administration',
          app: 'App'
        },
        enter: 'Enter',
        invalidCredentials: 'Invalid email or password',
        accountNotFound: 'Account not found. Check the account and try again.',
        passwordIncorrect: 'Incorrect password. Try again.',
        accountSessionConflict:
          'Another account is already signed in to this app. Sign out before continuing.',
        logout: 'Sign out',
        logoutConfirm: 'Sign out of the current account?',
        logoutOk: 'Sign out',
        logoutCancel: 'Cancel',
        brandTagline: 'Enterprise AI infrastructure',
        capabilityPill:
          'Multi-tenant management · container orchestration · intelligent monitoring · audit trail',
        cardSubtitle: 'Enterprise AI center for unified Agent instance management',
        platformEntrance: 'Secure, unified, observable AI platform entrance',
        capabilitySecurityTitle: 'Data security',
        capabilitySecurityDescription: 'Encrypted transport and access protection',
        capabilityElasticTitle: 'Container orchestration',
        capabilityElasticDescription: 'Reliable scheduling and delivery',
        capabilityTenantTitle: 'Tenant isolation',
        capabilityTenantDescription: 'Resource isolation and compliance',
        capabilityOpenTitle: 'Ecosystem access',
        capabilityOpenDescription: 'Standard APIs and ecosystem compatibility',
        featureUnified: 'Instance control',
        featureElastic: 'Quota policies',
        featureControl: 'Access governance',
        featureOps: 'Ops observability',
        featureSecurity: 'Enterprise-grade security',
        featureGateway: 'Unified multi-model gateway',
        featureQuota: 'Elastic quota & usage',
        languageSwitch: 'Switch interface language',
        loginStoryLines: [
          { body: 'Every journey begins with a slender light' },
          { body: 'We meet by that light, and find direction in each other' },
          { body: 'From one reply, to walking side by side' },
          { body: 'Intelligence remembers each choice, and hears unspoken wishes' },
          { body: 'Scattered experience gathers into echo along the way' },
          { body: 'One spark of inspiration lights a constellation for all' },
          { body: 'Memory begins to settle, and wisdom starts to grow' },
          { body: 'Step by step we go, toward farther places still' },
          { body: 'When today becomes the future we once longed for' },
          { body: 'A new story sets sail from the next slender light' }
        ],
        loginDawnStoryLines: [
          { body: 'Daylight crosses the clouds, and a new morning gently unfolds' },
          { body: 'Morning wakes the horizon and the ideas still waiting within us' },
          { body: 'Every thought finds its direction in the early light' },
          { body: 'Intelligence follows the glow and catches each passing spark' },
          { body: 'When experience meets, the answer slowly becomes clear' },
          { body: 'Work is more than arrival; it is a journey of growing together' },
          { body: 'We carry yesterday forward into everything we create today' },
          { body: 'From here, ordinary days begin to shine' },
          { body: 'As dawn fills the window, new possibilities begin to grow' },
          { body: 'The light is here, and a new story is waiting for you' }
        ],
        loginCardSubtitle: 'Continue with your account',
        passwordIntroEyebrow: 'First sign-in',
        passwordIntroTitleLead: 'Create a private password',
        passwordIntroTitleTrail: 'Protect your account',
        passwordIntroSubtitle:
          'The initial password is only for first-time verification. Update it to continue to your workspace.',
        passwordGuidanceTitle: 'For a safer password',
        passwordGuidanceLength: 'Use at least 8 characters',
        passwordGuidanceGuessing: 'Avoid names, email addresses, or easy guesses',
        passwordGuidanceUnique: 'Do not reuse a password from another account',
        tenantIntroEyebrow: 'Multiple workspaces',
        tenantIntroTitleLead: 'Choose a workspace',
        tenantIntroTitleTrail: 'Use the right access',
        tenantIntroSubtitle:
          'Your account may have different roles and resources in each workspace. Choose where you want to continue.',
        tenantGuidanceTitle: 'Before you continue',
        tenantGuidanceName: 'Check the workspace name',
        tenantGuidanceIsolation: 'Workspace data stays separate',
        tenantGuidanceAccess: 'Your role and resources load after selection',
        tenantCardTitle: 'Workspace selection',
        accessIntroEyebrow: 'Multiple identities',
        accessIntroTitleLead: 'Choose an identity',
        accessIntroTitleTrail: 'Enter the right workspace',
        accessIntroSubtitle:
          'This account can have platform, tenant administration, or app access. Choose the context to activate.',
        accessGuidanceTitle: 'Before you continue',
        accessGuidancePlatform: 'Check the platform or workspace',
        accessGuidanceRole: 'Confirm the role for this session',
        accessGuidanceActivation: 'Activate the selected workspace',
        accessCardTitle: 'Identity and platform selection',
        transitionEyebrow: 'Account security check',
        transitionHeroTitleLead: 'Secure your account',
        transitionHeroTitleTrail: 'Enter your workspace',
        transitionHeroSubtitle:
          'Once complete, we will take you to the workspace linked to this account.',
        transitionStatusLabel: 'Account readiness',
        transitionStepIdentity: 'Account verified',
        transitionStepTenant: 'Workspace matched',
        transitionStepAccess: 'Access ready',
        transitionCardTitle: 'Account security',
        transitionExpiredTitle: 'Sign-in handoff expired',
        transitionExpiredDescription:
          'Return to sign in again, or verify with the current password to continue.',
        transitionBackToLogin: 'Back to sign in',
        transitionFlowIdentity: 'Identity',
        transitionFlowTenant: 'Tenant',
        transitionFlowGateway: 'Model gateway',
        transitionFlowRuntime: 'Runtime entry',
        transitionFlowTelemetry: 'Audit and telemetry'
      },
      theme: {
        system: 'System',
        light: 'Light',
        dark: 'Dark',
        colors: {
          primary: 'Primary',
          info: 'Info',
          success: 'Success',
          warning: 'Warning',
          error: 'Error'
        },
        packages: {
          default: { name: 'KeeCo Default' },
          deepsea: { name: 'Deep Sea' },
          sunshine: { name: 'Warm Sun' },
          forest: { name: 'Forest' },
          dusk: { name: 'Sunset Glow' },
          porcelain: { name: 'Blue Porcelain' },
          starry: { name: 'Deep Starry' },
          aurora: { name: 'Aurora' }
        }
      },
      console: {
        center: 'Center Console',
        workspace: 'Tenant Console',
        team: 'Team Console',
        centerShort: 'Center',
        workspaceShort: 'Tenant',
        teamShort: 'Team'
      },
      status: {
        invited: 'Invited',
        none: 'No Instance',
        active: 'Active',
        suspended: 'Suspended',
        archived: 'Archived',
        paused: 'Paused',
        connected: 'Connected',
        warning: 'Warning',
        creating: 'Creating',
        starting: 'Starting',
        running: 'Running',
        stopped: 'Stopped',
        degraded: 'Degraded',
        pending: 'Pending',
        scheduled: 'Scheduled',
        queued: 'Queued',
        rejected: 'Rejected',
        evicted: 'Evicted',
        unhealthy: 'Unhealthy',
        failed: 'Failed',
        missing: 'Missing',
        unknown: 'Unknown',
        recovering: 'Recovering',
        enabled: 'Enabled',
        disabled: 'Disabled'
      },
      nav: {
        tenants: 'Tenants & Licensing',
        tenantUsers: 'Members',
        tenantLlm: 'APIs & Providers',
        tenantModels: 'Available Models',
        instances: 'Instances',
        usage: 'Usage',
        teamOverview: 'Team Overview',
        teamMembers: 'Team Members',
        teamModels: 'Team Models',
        teamUsage: 'Team Usage'
      },
      roles: {
        systemAdmin: 'System Admin',
        platformOperator: 'Platform Operator',
        licenseAdmin: 'License Admin',
        platformAuditor: 'Platform Auditor',
        tenantAdmin: 'Tenant Admin',
        apiAdmin: 'API Admin',
        modelAdmin: 'Model Admin',
        usageAdmin: 'Usage Admin',
        teamOwner: 'Team Owner',
        member: 'Member'
      },
      admin: {
        eyebrow: 'KeeCo / tenant first',
        title: 'KeeCo Administration',
        description:
          'Manage tenants and licenses first, then configure APIs, models, and members inside each tenant.',
        tenantList: 'Tenants & Licensing',
        tenantDescription: 'Manage tenants, license plans, seats, and platform-level availability.',
        centerScope: 'KeeCo',
        tenantScope: 'Current Tenant',
        currentTeam: 'Current Team',
        enterTenant: 'Open Tenant Console',
        backToTenants: 'Back to Center',
        backToWorkspace: 'Back to Tenant Console',
        createTenant: 'Create Tenant',
        tenantCode: 'Tenant Code',
        tenantOwner: 'Tenant Owner',
        licensePlan: 'License Plan',
        licensedSeats: 'Licensed Seats',
        licenseExpiresAt: 'License Expires',
        llmProfile: 'API Profile',
        modelPolicy: 'Model Policy',
        tenantModels: 'Available Models',
        tenantAvailableModels: 'Tenant Available Models',
        teamMembers: 'Team Members',
        teamModels: 'Team Models',
        teamUsage: 'Team Usage',
        teamQuota: 'Team Quota',
        defaultOpenModels: 'Default Open Models',
        availableToUsers: 'Visible to Users',
        defaultForNewUsers: 'Default for New Users',
        createUserInTenant: 'Add Member',
        userModelScope: 'Member Model Scope',
        allModelsOpen: 'Open All Models',
        allModelsOpenHint:
          'Default is open-all. The member inherits all currently available tenant models.',
        customModelsHint: 'Turn this off to select member-level models from the tenant model list.',
        selectUserModels: 'Select Member Models',
        llmGatewayConfig: 'APIs & Providers',
        authMode: 'Auth Mode',
        rpmLimit: 'RPM Limit',
        tpmLimit: 'TPM Limit',
        firstWin: 'First Win Flow',
        createAccount: 'Create member',
        grantModel: 'Grant models',
        createInstance: 'Create instance',
        gatewayMetering: 'Gateway metering',
        createAccountDesc: 'Account, role, tenant',
        grantModelDesc: 'Qwen / DeepSeek visibility',
        gatewayMeteringDesc: 'Token, cost, quota attribution',
        resourceWaterline: 'Resource Waterline',
        runtimeEvents: 'Runtime Events',
        schedulingQueue: 'Scheduling Queue',
        memberList: 'Member List',
        modelCatalog: 'Model Catalog',
        grantPolicy: 'Grant Policies',
        logicalInstances: 'Logical Instances',
        usageTrend: 'Weekly Token Trend',
        quotaRisk: 'Quota Risk',
        instanceHint:
          'Users bind to stable logical instances; Docker containers are runtime targets that can be rebuilt or moved.',
        drawerTitle: 'Member Details',
        usersDescription: 'Manage member access by status, team, and model grants.',
        modelsDescription: 'Maintain model catalog, grant scope, and availability.',
        instancesDescription:
          'Inspect logical instances, runtime targets, scheduling, and rebuilds.',
        usageDescription: 'Track Token, spend, and quota risk.',
        teamOverviewDescription: 'Review team members, models, usage, and quota risk.',
        teamMembersDescription: 'Manage team members, roles, and ownership.',
        teamModelsDescription: 'Manage team model access and default model scope.',
        teamUsageDescription: 'Review team Token and spend by member, model, and instance.',
        teamModelHint:
          'Team models must be granted from tenant-available models and cannot bypass tenant boundaries.',
        teamQuotaHint: 'Team quota attributes model usage across members in this team.',
        queueOwner: 'Owner',
        queueReason: 'Reason',
        waitTime: 'Wait time',
        quotaRiskTeam: 'Two Marketing instances are waiting for small profile capacity.',
        quotaRiskBudget: 'Default tenant has 62% monthly budget remaining with no gateway block.',
        quotaRiskPlan: 'Raise the running instance cap to 50 before the Friday demo.'
      },
      app: {
        eyebrow: 'User Center',
        title: 'My AI User Center',
        currentAccess: 'Current Access',
        usageOverview: 'Monthly Usage',
        quotaRemaining: 'Quota Remaining',
        monthlyUsage: 'Token Usage',
        costUsage: 'Cost Usage',
        accessPolicy: 'Access Policy',
        modelPermission: 'Model Access',
        instanceStatus: 'Instance Status',
        instanceHealth: 'Runtime Health',
        availableModels: 'Available Models',
        weekUsage: 'Weekly Usage',
        applyRecovery: 'Request Recovery',
        latestEvent: 'Latest Event',
        runtimeTarget: 'Runtime Target',
        updatedAt: 'Updated',
        activityLog: 'Instance Events',
        routeStatus: 'Route Status',
        personalQuota: 'Personal Quota',
        gatewayNotice:
          'No API key setup is needed in User Center. All requests go through the model gateway.'
      }
    }
  }
};

type TranslationResource = Record<string, unknown>;

const localeOverrides = {
  'zh-CN': zhCNLocale,
  'en-US': enUSLocale
} satisfies Record<LanguageCode, TranslationResource>;

const localeBase: Record<LanguageCode, 'zh-CN' | 'en-US'> = {
  'zh-CN': 'zh-CN',
  'en-US': 'en-US'
};

const resources = Object.fromEntries(
  (Object.keys(localeOverrides) as LanguageCode[]).map((language) => [
    language,
    {
      interface: language === 'en-US' ? interfaceEn : interfaceZh,
      translation: mergeTranslations(
        baseResources[localeBase[language]].translation as TranslationResource,
        localeOverrides[language]
      )
    }
  ])
) as Record<string, { translation: TranslationResource; interface: TranslationResource }>;

function mergeTranslations(
  base: TranslationResource,
  override: TranslationResource
): TranslationResource {
  const result: TranslationResource = { ...base };

  for (const [key, value] of Object.entries(override)) {
    const current = result[key];
    result[key] =
      isTranslationRecord(current) && isTranslationRecord(value)
        ? mergeTranslations(current, value)
        : value;
  }

  return result;
}

function isTranslationRecord(value: unknown): value is TranslationResource {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function setupI18n(initialLanguage: LanguageCode = readStoredLanguage()) {
  if (i18n.isInitialized) {
    return i18n;
  }

  void i18n.use(initReactI18next).init({
    resources,
    lng: normalizeLanguage(initialLanguage),
    supportedLngs: ['zh-CN', 'en-US'],
    load: 'currentOnly',
    fallbackLng: 'zh-CN',
    interpolation: {
      escapeValue: false
    }
  });
  i18n.on('languageChanged', (language) => {
    const normalized = normalizeLanguage(language);
    if (language !== normalized) {
      void i18n.changeLanguage(normalized);
      return;
    }
    persistLanguage(normalized);
  });
  persistLanguage(normalizeLanguage(initialLanguage));
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (event) => {
      if (event.key !== null && event.key !== LANGUAGE_STORAGE_KEY) return;
      const language = readStoredLanguage();
      if (language === i18n.language) return;
      void changeInterfaceLanguage(language).catch(reportLanguageFailure);
    });
  }

  const host = languageHost();
  if (host) {
    // The host survives API-origin changes and browser storage resets. Serialize bootstrap
    // with explicit changes so a late read cannot overwrite the user's new choice.
    languageWrite = languageWrite
      .catch(() => {})
      .then(async () => {
        if (host.getLanguage) {
          const language = await host.getLanguage();
          if (!isLanguageCode(language)) throw new Error('invalid_host_language');
          await i18n.changeLanguage(language);
        } else {
          await host.setLanguage?.(normalizeLanguage(i18n.language));
        }
      });
    void languageWrite.catch(reportLanguageFailure);
  }
  return i18n;
}

function reportLanguageFailure() {
  window.dispatchEvent(new CustomEvent('keeco:language-save-failed'));
}

type LanguageHost = {
  getLanguage?(): Promise<LanguageCode>;
  setLanguage?(language: LanguageCode): Promise<void>;
};
function languageHost(): LanguageHost | undefined {
  return typeof window === 'undefined'
    ? undefined
    : (window as Window & { keecoHost?: LanguageHost }).keecoHost;
}
let languageWrite: Promise<unknown> = Promise.resolve();
export function changeInterfaceLanguage(value: LanguageCode): Promise<void> {
  const change = languageWrite
    .catch(() => {})
    .then(async () => {
      // Confirm persistence before updating the UI. Failure is shown by the caller.
      await languageHost()?.setLanguage?.(value);
      if (typeof window !== 'undefined') window.localStorage.setItem(LANGUAGE_STORAGE_KEY, value);
      await i18n.changeLanguage(value);
    });
  languageWrite = change;
  return change;
}
export { i18n };
