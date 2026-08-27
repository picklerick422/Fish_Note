/**
 * 工作分类器 — 移植自 xiaohei-daily-backend/classifier.py 的 12 类关键词规则。
 * 纯本地、无 AI 成本，用于便签自动打标签/统计分布/日报分类表。
 *
 * 规则权重：strong_keywords ×3，keywords ×1，patterns（正则）×2，最高分胜出；
 * 低于阈值或空文本 → '其他'。
 * 与小黑保持同款词表，便于未来与 Vision 摘要复用同一套分类。
 */

export type WorkCategory =
  | '开发'
  | '会议'
  | '沟通'
  | '文档'
  | '测试'
  | '设计'
  | '数据分析'
  | '学习'
  | '管理'
  | '产品'
  | '生活'
  | '其他'

export interface CategoryRule {
  category: WorkCategory
  keywords: string[]
  strongKeywords?: string[]
  patterns?: string[]
}

export const CATEGORY_RULES: CategoryRule[] = [
  {
    category: '开发',
    keywords: [
      '代码', '编程', '开发', '调试', '接口', 'API', '前端', '后端', '全栈',
      '仓库', 'git', 'commit', 'PR', '部署', '构建', '编译', '运行', '报错',
      '修复', '重构', '架构', '框架', '组件', '模块', '函数', '算法', '性能',
      '缓存', '队列', '微服务', '容器', 'docker', '脚本', '数据库', '日志',
      '监控', 'SDK', 'coding', 'debugging', 'frontend', 'backend', 'repository',
      'build', 'compile', 'error', 'fix', 'refactor', 'component', 'algorithm',
      'performance', 'queue', 'script', 'database', 'log', 'monitor',
    ],
    strongKeywords: [
      'VS Code', 'IntelliJ', 'IDEA', 'PyCharm', 'WebStorm', 'Xcode',
      'Postman', 'Swagger', 'Navicat', 'DataGrip', 'DBeaver', 'GitHub',
      'GitLab', 'npm', 'yarn', 'vite', 'jest', 'pytest',
    ],
    patterns: [
      String.raw`\b(REST|GraphQL|gRPC|WebSocket|OAuth|JWT|npm|yarn|webpack|vite|babel|eslint|jest|pytest|maven|gradle|CI/CD|DevOps)\b`,
    ],
  },
  {
    category: '会议',
    keywords: [
      '会议', '评审', '讨论', '同步', '纪要', '汇报', '周会', '晨会', '站会',
      '复盘', '决策', '对齐', 'meeting', 'review', 'discussion', 'sync', 'standup',
      'report', 'weekly', 'brainstorm', 'alignment',
    ],
    strongKeywords: ['腾讯会议', 'Zoom', '飞书会议', '钉钉会议', 'Google Meet', '会议室'],
  },
  {
    category: '沟通',
    keywords: [
      '沟通', '聊天', '消息', '邮件', '回复', '协作', '确认', '询问', '通知',
      '提醒', '私聊', '群聊', '语音', '视频通话', 'reply', 'confirm', 'ask',
      'private', 'group', 'video call',
    ],
    strongKeywords: ['微信', '飞书', '钉钉', '企业微信', 'Slack', 'Telegram', 'Outlook', 'QQ'],
  },
  {
    category: '文档',
    keywords: [
      '文档', '资料', '撰写', '整理', '方案', '说明', '手册', '指南', '教程',
      '规范', '流程', '模板', 'Wiki', '笔记', '脑图', '大纲', '归档',
      'material', 'organize', 'description', 'template', 'outline',
    ],
    strongKeywords: ['Notion', 'Confluence', '腾讯文档', 'Google Docs', 'Word', 'WPS', 'Obsidian', '语雀', '石墨文档', 'XMind'],
  },
  {
    category: '测试',
    keywords: [
      '测试', '验收', '冒烟', '回归', '单元测试', '集成测试', '性能测试',
      '安全测试', 'Bug', '缺陷', '复现', '验证', '断言', 'QA', '质检',
      '预发', '灰度', 'smoke', 'regression', 'assert', 'coverage',
    ],
    strongKeywords: ['Jira', 'TestRail', 'Selenium', 'Playwright', 'Puppeteer'],
  },
  {
    category: '设计',
    keywords: [
      '设计', 'UI', 'UX', '界面', '原型', '切图', '标注', '配色', '排版',
      '视觉', '交互', '动效', '图标', '素材', '线框图', '品牌', '海报',
      'prototype', 'wireframe', 'mockup',
    ],
    strongKeywords: ['Figma', 'Sketch', 'Adobe XD', 'Illustrator', 'Axure', '墨刀', 'MasterGo', '即时设计'],
  },
  {
    category: '数据分析',
    keywords: [
      '数据分析', '数据挖掘', '报表', '仪表盘', '指标', 'KPI', '漏斗',
      '留存', '转化', '归因', '趋势', '对比', '统计', '预测', 'A/B测试',
      '埋点', '用户画像', 'analytics', 'dashboard', 'metrics', 'funnel',
    ],
    strongKeywords: ['Excel', 'Tableau', 'FineBI', 'Metabase', 'ClickHouse', 'Spark', 'Hive', 'Presto', 'Pandas'],
  },
  {
    category: '学习',
    keywords: [
      '学习', '阅读', '看书', '教程', '课程', '培训', '认证', '考试',
      '刷题', '笔记', '总结', '研究', '调研', '了解', '熟悉', '掌握',
      '入门', '进阶', '精通', '最佳实践', 'learn', 'study', 'course',
      'tutorial', 'training', 'research',
    ],
    strongKeywords: ['Coursera', 'Udemy', '慕课网', 'YouTube', '知乎', '掘金', 'CSDN', 'LeetCode'],
  },
  {
    category: '管理',
    keywords: [
      '管理', '项目管理', '排期', '计划', '进度', '跟踪', '风险', '资源',
      '协调', '安排', '分工', '考核', '绩效', '目标', 'OKR', '预算',
      '团队', '人员', '招聘', '面试', '入职', '离职', '周报', '月报',
      'management', 'project', 'schedule', 'plan', 'okr', 'kpi',
    ],
    strongKeywords: ['Jira', 'Asana', 'Monday', '飞书项目', '钉钉项目', 'Tower'],
  },
  {
    category: '产品',
    keywords: [
      '产品', '需求', 'PRD', '用户调研', '竞品分析', '功能', '特性',
      '版本', '迭代', '规划', '排期', '价值', '痛点', '场景', '验收',
      'requirement', 'feature', 'backlog', 'epic', 'MVP',
    ],
    strongKeywords: ['Axure', '墨刀', 'MasterGo', '飞书多维表格'],
  },
  {
    category: '生活',
    keywords: [
      '私人', '脱敏', '不纳入日报', '休息', '娱乐', '游戏', '视频', '刷剧',
      '购物', '社交', '新闻', '外卖', '吃饭', '喝水', '散步', '发呆',
      'private', 'personal', 'entertainment', 'gaming', 'shopping', 'break',
    ],
    strongKeywords: ['抖音', '快手', 'B站', '小红书', '微博', '淘宝', '京东', '美团', 'Steam', 'Netflix', 'Spotify'],
  },
]

const patternCache = new Map<string, RegExp>()

function getPattern(re: string): RegExp {
  let cached = patternCache.get(re)
  if (!cached) {
    cached = new RegExp(re, 'i')
    patternCache.set(re, cached)
  }
  return cached
}

/** 单文本分类（与小黑 classify 完全一致的权重逻辑） */
export function classify(summary: string): WorkCategory {
  const text = (summary ?? '').trim()
  if (!text) return '其他'
  const lower = text.toLowerCase()
  let best: WorkCategory = '其他'
  let bestScore = 0
  for (const rule of CATEGORY_RULES) {
    let score = 0
    for (const kw of rule.strongKeywords ?? []) {
      if (lower.includes(kw.toLowerCase())) score += 3
    }
    for (const kw of rule.keywords) {
      if (lower.includes(kw.toLowerCase())) score += 1
    }
    for (const pat of rule.patterns ?? []) {
      if (getPattern(pat).test(text)) score += 2
    }
    if (score > bestScore) {
      bestScore = score
      best = rule.category
    }
  }
  return best
}

/** 带置信度的分类（归一化到 0.5–0.95，便于 UI 展示/埋点） */
export function classifyWithConfidence(summary: string): { category: WorkCategory; confidence: number } {
  const category = classify(summary)
  if (category === '其他') return { category, confidence: 0.5 }
  const text = summary.toLowerCase()
  const rule = CATEGORY_RULES.find((r) => r.category === category)!
  let score = 0
  for (const kw of rule.strongKeywords ?? []) if (text.includes(kw.toLowerCase())) score += 3
  for (const kw of rule.keywords) if (text.includes(kw.toLowerCase())) score += 1
  for (const pat of rule.patterns ?? []) if (getPattern(pat).test(summary)) score += 2
  const confidence = Math.min(0.95, 0.55 + Math.min(score, 8) * 0.05)
  return { category, confidence: Math.round(confidence * 100) / 100 }
}

/** 便签标题+正文联合分类（标题权重更高：标题命中额外 +1） */
export function classifyNote(input: { title?: string; contentMarkdown?: string }): WorkCategory {
  const title = (input.title ?? '').trim()
  const body = (input.contentMarkdown ?? '').trim()
  if (!title && !body) return '其他'
  const combined = title ? `${title} ${title} ${body}` : body
  return classify(combined)
}

/** 批量分类并统计分布（用于日报分类表/统计 Donut） */
export function breakdownByCategory(texts: string[]): Record<WorkCategory, number> {
  const map = {} as Record<WorkCategory, number>
  for (const t of texts) {
    const c = classify(t)
    map[c] = (map[c] ?? 0) + 1
  }
  return map
}

/** 12 类展示色（与小黑报表表头一致，鱼记 Stats 复用） */
export const CATEGORY_COLOR: Record<WorkCategory, string> = {
  开发: '#3b82f6',
  会议: '#f59e0b',
  沟通: '#10b981',
  文档: '#8b5cf6',
  测试: '#ef4444',
  设计: '#ec4899',
  数据分析: '#06b6d4',
  学习: '#6366f1',
  管理: '#84cc16',
  产品: '#f97316',
  生活: '#9ca3af',
  其他: '#d1d5db',
}
