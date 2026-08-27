/**
 * IELTS 口语练习内置题库：按 Part + 话题分类的高频题。
 * 题目为英文（贴近真题风格），话题名为中文（导航与记录归属用）。
 * 「AI 换一批」由 Provider 的 generateSpeakingTopic 兜底，本文件只服务离线即用。
 *
 * Part 1 题目排列原则（对话流式）：
 *   每个话题内的题目按「自然对话流」排列：
 *   身份/概况 → 具体细节 → 日常习惯 → 个人偏好 → 对比/变化 → 深度反思/未来
 *   前一题的回答自然引出下一题，不跳跃、不重复。
 *   练习时取前 6 道，顺序固定不变。
 */
import type { SpeakingPart, SpeakingQuestion } from '@/types'
import { uid } from '@/lib/utils'

/** 一个话题条目：Part 1/3 为题目列表，Part 2 为话题卡列表 */
export interface SpeakingBankTopic {
  topic: string
  questions?: string[]
  cards?: Array<{ question: string; prompts: string[] }>
}

/** Part 1 组题量：2 道 warm-up + 6 道话题题 = 8 道 */
const WARMUP_SIZE = 2
const TOPIC_SIZE = 6

export const SPEAKING_BANK: Record<SpeakingPart, SpeakingBankTopic[]> = {
  part1: [
    /* ═══════════════════════════════════════════════════════
     * 家乡 Hometown
     * 对话流：你从哪来 → 住了多久 → 喜欢什么 → 不满什么 → 未来打算
     * ═══════════════════════════════════════════════════════ */
    {
      topic: '家乡',
      questions: [
        'Where is your hometown and what is it like?',           // 1 起点：介绍家乡
        'How long have you been living there?',                  // 2 承接：住了多久
        'What do you like most about your hometown?',            // 3 正面：最喜欢什么
        'Is there anything you would like to change?',           // 4 转折：想改什么
        'Is your hometown a popular place for tourists?',        // 5 外部视角：游客多吗
        'Do you think you will stay in your hometown?',          // 6 收束：未来打算
        'What is the best thing about living there?',            // 7 [备选] 深度反思
        'What is the weather usually like in your hometown?',    // 8 [备选] 环境补充
      ],
    },

    /* ═══════════════════════════════════════════════════════
     * 学习工作 Study / Work
     * 对话流：你做什么 → 怎么通勤 → 喜欢什么 → 不满什么 → 未来方向
     * ═══════════════════════════════════════════════════════ */
    {
      topic: '学习工作',
      questions: [
        'What do you do — are you a student or do you work?',    // 1 起点：身份
        'How do you usually get to your workplace or university?',// 2 承接：日常通勤
        'What do you like most about your study or work?',        // 3 正面：最喜欢
        'Is there anything you dislike about it?',               // 4 转折：不满
        'Do you prefer working alone or with others?',           // 5 偏好：独处还是合作
        'What kind of job do you hope to do in the future?',     // 6 收束：未来展望
        'What skills are important for your job or studies?',     // 7 [备选] 反思
        'What subject did you enjoy most at school?',             // 8 [备选] 过去回顾
      ],
    },

    /* ═══════════════════════════════════════════════════════
     * 兴趣爱好 Hobbies
     * 对话流：空闲做什么 → 坚持多久 → 花多少时间 → 室内还是户外 → 朋友一起吗
     * ═══════════════════════════════════════════════════════ */
    {
      topic: '兴趣爱好',
      questions: [
        'What do you usually do in your free time?',              // 1 起点：总体介绍
        'Do you have a hobby you have kept for a long time?',     // 2 承接：坚持多久
        'How much time do you spend on your hobbies every week?', // 3 具体：时间投入
        'Do you prefer indoor or outdoor activities? Why?',       // 4 偏好：类型
        'Do your friends share the same hobbies as you?',         // 5 社交：朋友一起吗
        'Is there a new hobby you would like to take up?',        // 6 收束：未来想法
        'Did you have different hobbies as a child?',             // 7 [备选] 过去对比
        'Do you think hobbies are important for people? Why?',    // 8 [备选] 深度反思
      ],
    },

    /* ═══════════════════════════════════════════════════════
     * 日常生活 Daily Life
     * 对话流：典型的一天 → 早上几点起 → 晚上做什么 → 周末呢 → 最忙的时候 → 未来会变吗
     * ═══════════════════════════════════════════════════════ */
    {
      topic: '日常生活',
      questions: [
        'What is a typical day like for you?',                    // 1 起点：总体概况
        'What time do you usually get up, and why?',              // 2 承接：早上细节
        'How do you usually spend your evenings?',                // 3 延伸：晚上
        'What do you usually do at weekends?',                    // 4 变化：周末不同
        'What is the busiest part of your day?',                  // 5 聚焦：最忙的时候
        'Has your daily routine changed much in recent years?',   // 6 收束：变化与反思
        'Do you usually follow a routine?',                       // 7 [备选] 习惯模式
        'Do you prefer a busy schedule or a relaxed one?',        // 8 [备选] 偏好
      ],
    },

    /* ═══════════════════════════════════════════════════════
     * 家人朋友 Family & Friends
     * 对话流：和家人时间多吗 → 和谁一起多 → 一起做什么 → 有新朋友吗 → 独处还是社交
     * ═══════════════════════════════════════════════════════ */
    {
      topic: '家人朋友',
      questions: [
        'Do you spend much time with your family?',                // 1 起点：家庭基本情况
        'Who do you usually spend your free time with?',           // 2 承接：家人还是朋友
        'What do you and your friends like to do together?',       // 3 具体：一起做什么
        'How often do you see your family members?',               // 4 频率：多久见一次
        'Have you made any new friends recently?',                 // 5 近况：新朋友
        'Do you prefer to spend time alone or with others?',       // 6 收束：独处还是社交
        'Is it important to have close friends? Why?',             // 7 [备选] 反思
        'Do you think family or friends are more important?',      // 8 [备选] 深度对比
      ],
    },

    /* ═══════════════════════════════════════════════════════
     * 食物 Food
     * 对话流：平时吃什么 → 会做饭吗 → 在家还是外面吃 → 尝试外国菜吗 → 喜欢什么口味
     * ═══════════════════════════════════════════════════════ */
    {
      topic: '食物',
      questions: [
        'What kind of food do you usually eat?',                  // 1 起点：总体饮食
        'Can you cook? What dish are you best at?',               // 2 技能：做饭
        'Do you prefer eating at home or eating out?',             // 3 偏好：在家还是外面
        'Do you like trying food from other countries?',           // 4 探索：外国菜
        'How often do you eat fast food?',                         // 5 习惯：快餐频率
        'Has your taste in food changed over the years?',          // 6 收束：口味变化
        'Is the food in your hometown famous for anything?',       // 7 [备选] 地方特色
        'Is there any food you really dislike?',                   // 8 [备选] 不喜欢的
      ],
    },

    /* ═══════════════════════════════════════════════════════
     * 天气季节 Weather & Seasons
     * 对话流：这里天气怎样 → 喜欢什么季节 → 喜欢热还是冷 → 下雨天做什么 → 会看天气预报吗
     * ═══════════════════════════════════════════════════════ */
    {
      topic: '天气季节',
      questions: [
        'What is the weather usually like in your hometown?',      // 1 起点：总体天气
        'Which season do you like best? Why?',                     // 2 偏好：最喜欢哪个季节
        'Do you prefer hot weather or cold weather?',              // 3 对比：热还是冷
        'What do you like to do on rainy days?',                   // 4 行为：下雨天做什么
        'Do you usually check the weather forecast?',              // 5 习惯：看预报吗
        'How has the weather changed in your area?',               // 6 收束：变化
        'What is your favourite season for going outside?',        // 7 [备选] 户外偏好
        'Does the weather affect your mood?',                      // 8 [备选] 深度反思
      ],
    },

    /* ═══════════════════════════════════════════════════════
     * 旅行 Travel
     * 对话流：喜欢旅行吗 → 上次去了哪 → 一个人还是结伴 → 出发前准备什么 → 最难忘的一次
     * ═══════════════════════════════════════════════════════ */
    {
      topic: '旅行',
      questions: [
        'Do you like travelling? Why?',                            // 1 起点：态度
        'Where did you go on your last trip?',                     // 2 承接：最近经历
        'Do you prefer travelling alone or with others?',          // 3 偏好：独自还是结伴
        'What do you usually prepare before a trip?',              // 4 习惯：出发前准备
        'Do you prefer staying in hotels or other accommodation?', // 5 偏好：住宿类型
        'What is the most memorable trip you have taken?',         // 6 收束：最难忘的一次
        'How do you usually plan your trips?',                     // 7 [备选] 计划方式
        'Is there a place you dream of visiting?',                 // 8 [备选] 未来梦想
      ],
    },
  ],
  part2: [
    {
      topic: '人物',
      cards: [
        {
          question: 'Describe a teacher who had a great influence on you.',
          prompts: ['Who the teacher was', 'What subject he or she taught', 'How the teacher influenced you', 'And explain why you still remember him or her'],
        },
        {
          question: 'Describe a neighbour who often helps others.',
          prompts: ['Who this neighbour is', 'How you got to know him or her', 'What kind of help he or she gives', 'And explain how you feel about this neighbour'],
        },
        {
          question: 'Describe a family member you enjoy spending time with.',
          prompts: ['Who this person is', 'What you usually do together', 'How often you see each other', 'And explain why you enjoy their company'],
        },
      ],
    },
    {
      topic: '地点',
      cards: [
        {
          question: 'Describe a city you have visited and liked.',
          prompts: ['Which city it is', 'When you went there', 'What you did there', 'And explain why you liked it'],
        },
        {
          question: 'Describe a place where you like to relax.',
          prompts: ['Where it is', 'What it looks like', 'How often you go there', 'And explain why you find it relaxing'],
        },
        {
          question: 'Describe a café or restaurant you often visit.',
          prompts: ['Where it is', 'What it looks like', 'What you usually do or eat there', 'And explain why you like going there'],
        },
      ],
    },
    {
      topic: '物品',
      cards: [
        {
          question: 'Describe a gift that means a lot to you.',
          prompts: ['What the gift is', 'Who gave it to you', 'When you received it', 'And explain why it is special to you'],
        },
        {
          question: 'Describe an electronic device you use every day.',
          prompts: ['What the device is', 'How you use it', 'How it has changed your life', 'And explain why it is important to you'],
        },
        {
          question: 'Describe a book that has influenced you.',
          prompts: ['What the book is', 'How you first came across it', 'What it is about', 'And explain how it influenced you'],
        },
      ],
    },
    {
      topic: '经历',
      cards: [
        {
          question: 'Describe an unforgettable trip you have taken.',
          prompts: ['Where you went', 'Who you went with', 'What you did there', 'And explain why it was unforgettable'],
        },
        {
          question: 'Describe a time when you overcame a difficulty.',
          prompts: ['What the difficulty was', 'How you dealt with it', 'Who helped you', 'And explain how you felt afterwards'],
        },
        {
          question: 'Describe a new skill you have learned.',
          prompts: ['What the skill is', 'Why you decided to learn it', 'How you learned it', 'And explain how it has helped you'],
        },
      ],
    },
  ],
  part3: [
    {
      topic: '教育',
      questions: [
        'Should schools focus more on practical skills than on academic knowledge?',
        'What makes a good teacher in your opinion?',
        'Do you think university education is necessary for success?',
        'How has education changed in your country in recent years?',
        'Should children start learning a foreign language at an early age?',
      ],
    },
    {
      topic: '科技',
      questions: [
        'How has the internet changed the way people communicate?',
        'Do you think people spend too much time on their phones?',
        'What are the benefits and drawbacks of artificial intelligence?',
        'Should children be allowed to use electronic devices from a young age?',
        'How might technology change our lives in the next twenty years?',
      ],
    },
    {
      topic: '环境',
      questions: [
        'What can individuals do to protect the environment in daily life?',
        'Who should take more responsibility — governments or individuals?',
        'Do you think people in your country are more environmentally aware than before?',
        'What are the biggest environmental problems facing the world today?',
        'Should companies be punished for polluting the environment?',
      ],
    },
    {
      topic: '文化传统',
      questions: [
        'Why is it important to preserve traditional culture?',
        'How are traditional festivals celebrated in your country?',
        'Do young people today care enough about traditions?',
        'How has globalisation affected traditional cultures?',
        'Should traditional skills and crafts be protected? How?',
      ],
    },
    {
      topic: '社交媒体',
      questions: [
        'Why are social media so popular among young people?',
        'Do social media have a positive or negative effect on friendships?',
        'Should parents monitor their children\'s social media use?',
        'How has social media changed the way people get news?',
        'Will social media still be popular in twenty years?',
      ],
    },
  ],
}

/** 洗牌（Fisher-Yates） */
function shuffle<T>(arr: T[]): T[] {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

function makeQuestion(part: SpeakingPart, topic: string, question: string, prompts?: string[]): SpeakingQuestion {
  return { id: uid('sq'), part, topic, question, prompts }
}

/**
 * Part 1 warm-up 通用题（固定顺序，不 shuffle）
 * 按对话逻辑分组：身份 → 日常 → 偏好，每次取前 2 道
 */
const WARMUP_QUESTIONS = [
  // 身份与背景
  'Where are you from?',
  'Do you work or are you a student?',
  // 日常与习惯
  'What do you do every day?',
  'Do you live in a house or a flat?',
  // 偏好与观点
  'What is your favourite season?',
  'Are you originally from this city?',
]

/** 按话题组题：Part 1 = 2 warm-up + 6 话题题（共 8 道）；Part 3 随机抽 TOPIC_SIZE 道；Part 2 抽 1 张卡 */
export function sampleSpeakingGroup(part: SpeakingPart, topicName: string): SpeakingQuestion[] {
  const entry = SPEAKING_BANK[part].find((t) => t.topic === topicName)
  if (!entry) return []
  if (part === 'part2') {
    const cards = entry.cards ?? []
    const card = cards[Math.floor(Math.random() * cards.length)]
    return card ? [makeQuestion(part, topicName, card.question, card.prompts)] : []
  }
  if (part === 'part1') {
    // warm-up：固定顺序取前 2 道（不 shuffle，保持对话逻辑）
    const warmup = WARMUP_QUESTIONS.slice(0, WARMUP_SIZE).map((q) => makeQuestion(part, topicName, q))
    // 话题题：严格按题库顺序取前 6 道（对话流式：概况→细节→偏好→反思→展望）
    const topic = (entry.questions ?? []).slice(0, TOPIC_SIZE).map((q) => makeQuestion(part, topicName, q))
    return [...warmup, ...topic]
  }
  return shuffle(entry.questions ?? []).slice(0, TOPIC_SIZE).map((q) => makeQuestion(part, topicName, q))
}

/** 「随机一组」：从当前 Part 随机挑一个话题并组题 */
export function randomSpeakingGroup(part: SpeakingPart): SpeakingQuestion[] {
  const topics = SPEAKING_BANK[part]
  const t = topics[Math.floor(Math.random() * topics.length)]
  return sampleSpeakingGroup(part, t.topic)
}

export const PART_LABELS: Record<SpeakingPart, string> = {
  part1: 'Part 1 日常问答',
  part2: 'Part 2 话题卡',
  part3: 'Part 3 讨论观点',
}

export const PART_DESCS: Record<SpeakingPart, string> = {
  part1: '对话式快问快答（2 道 warm-up + 6 道话题题），练自然表达',
  part2: '话题卡独白，练结构展开与细节描述',
  part3: '观点讨论，练论证逻辑与高分句式',
}
