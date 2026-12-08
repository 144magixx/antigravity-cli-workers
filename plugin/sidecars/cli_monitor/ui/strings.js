/* CLI Workers 监控台 - 全量中文界面文案字典（纯展示，仅替换文案值即可维护） */
(function (global) {
  'use strict';

  var STRINGS = {
    app: {
      title: 'CLI Workers 监控台',
      subtitle: '交互式 CLI 行为监控与实时官方终端',
      readOnlyBadge: '只读模式',
      liveBadge: '实时运行',
      archivedBadge: '历史快照',
      offlineBadge: '连接断开',
      autoFollow: '自动跟随最新会话',
      pinned: '已固定会话',
      unpin: '恢复自动跟随',
      refreshNow: '立即刷新',
      lastSync: '已同步 · {time}',
      version: 'v{version}'
    },
    modes: {
      tool: '工具模式',
      relay: '传话者模式',
      autoEffort: '自动选档',
      pinnedEffort: '固定档位'
    },
    workers: {
      claude: 'Claude Code',
      codex: 'Codex CLI',
      all: '全部',
      liveOnly: '运行中'
    },
    statuses: {
      starting: '启动中',
      ready: '就绪',
      running: '执行中',
      idle: '待命',
      completed: '已完成',
      error: '异常',
      timed_out: '已超时',
      closed: '已结束',
      unknown: '未知'
    },
    tabs: {
      split: '综合监控 + 实时终端',
      terminal: '官方 CLI 终端',
      turns: '会话轮次明细',
      sessions: '会话列表',
      timeline: '活动时间线',
      models: '模型与健康状态'
    },
    tabsShort: {
      terminal: '实时终端',
      turns: '轮次',
      sessions: '会话',
      timeline: '时间线',
      models: '模型'
    },
    kpi: {
      currentMode: '当前模式',
      livePanes: '活跃终端',
      turnsTotal: '总轮次',
      tokenUsage: 'Token 消耗',
      claudeCost: 'Claude 费用',
      avgLatency: '平均耗时',
      runningNow: '进行中',
      errorsCount: '异常',
      cachedRatio: '缓存命中',
      activeModel: '当前模型'
    },
    terminal: {
      title: '官方交互式 CLI（tmux 实时镜像）',
      readOnlyHint: '只读观测视图 · 已禁用键盘输入，防止误触打断执行',
      viewportMode: '当前屏',
      scrollbackMode: '历史回滚',
      autoScroll: '自动滚底',
      copyOutput: '复制文本',
      copyAttach: '复制 tmux -r',
      copied: '已复制',
      zoomIn: 'A+',
      zoomOut: 'A-',
      emptyTitle: '暂无活跃的交互式 CLI 会话',
      emptyDesc: '在 Antigravity 对话中触发任意 Codex 或 Claude 任务后，这里会实时展示官方交互式 CLI 界面与完整监控。',
      archivedBanner: '该终端会话已结束，当前展示退出前的最后一次完整画面快照。',
      unmanagedBadge: '外部 tmux',
      colsRows: '{cols}×{rows}',
      sessionPicker: '当前会话',
      capturedAt: '截帧于 {time}'
    },
    sessions: {
      title: 'CLI 会话列表',
      relayTitle: '传话者模式锁定中',
      empty: '暂未记录任何 CLI 会话。',
      turnsUnit: '{n} 轮',
      cwdLabel: '工作目录',
      driverLabel: '驱动方式',
      sessionIdLabel: '会话 ID',
      tmuxLabel: 'tmux 会话',
      pinTooltip: '点击固定观测此会话',
      unpinTooltip: '取消固定，恢复自动跟随最新活跃会话'
    },
    turns: {
      title: '对话轮次记录',
      searchPlaceholder: '搜索发出的 Prompt、回复内容或模型...',
      allWorkers: '全部 CLI',
      allStatuses: '全部状态',
      promptLabel: '发给 CLI 的原始指令（Prompt）',
      responseLabel: 'CLI 原始回复',
      errorLabel: '异常详情',
      toolEventsLabel: 'CLI 内部动作与工具调用',
      noToolEvents: '本轮暂无记录到内部工具调用。',
      empty: '暂未记录任何调用轮次。',
      turnNumber: '第 {n} 轮',
      clampedNote: '由 {from} 自动夹紧',
      durationLabel: '耗时',
      ttftLabel: '首字延迟',
      tokensLabel: 'Tokens',
      costLabel: '费用',
      exitCodeLabel: '退出码',
      copyPrompt: '复制指令',
      copyResponse: '复制回复',
      selectTurnHint: '点击上方任意轮次查看详细指令、回复与内部动作',
      expand: '展开全文',
      collapse: '收起'
    },
    timeline: {
      title: '行为活动时间线',
      empty: '暂无活动事件记录。'
    },
    models: {
      title: '本地 CLI 模型配置与运行健康',
      tmuxHealth: 'tmux 交互式驱动',
      stateStore: '遥测数据目录',
      claudeCatalog: 'Claude Code CLI 已配置模型',
      codexCatalog: 'Codex CLI 已配置模型',
      defaultBadge: '默认',
      reviewBadge: '审查',
      effortsLabel: '支持思考档位',
      healthy: '正常',
      unavailable: '不可用',
      socketLabel: '独立 Socket',
      activePanesLabel: '实时终端数',
      sourceLabel: '配置来源',
      notConfigured: '未检测到配置'
    },
    errors: {
      fetchFailed: '暂时无法连接到 CLI Workers 监控后端',
      retrying: '正在自动重连...'
    },
    time: {
      justNow: '刚刚',
      secAgo: '{n} 秒前',
      minAgo: '{n} 分钟前',
      hrAgo: '{n} 小时前'
    },
    common: {
      none: '-',
      copy: '复制',
      close: '关闭'
    }
  };

  // 根据点分路径查找文案并替换 {变量} 占位符；找不到时安全回退为键名。
  function t(key, vars) {
    var parts = String(key).split('.');
    var val = STRINGS;
    for (var i = 0; i < parts.length && val != null; i++) val = val[parts[i]];
    if (typeof val !== 'string') return String(key);
    return format(val, vars);
  }

  function format(template, vars) {
    if (!vars) return template;
    return String(template).replace(/\{(\w+)\}/g, function (m, name) {
      return Object.prototype.hasOwnProperty.call(vars, name) && vars[name] != null ? String(vars[name]) : m;
    });
  }

  global.CLI_STRINGS = STRINGS;
  global.cliT = t;
  global.cliFormat = format;
})(typeof window !== 'undefined' ? window : globalThis);
