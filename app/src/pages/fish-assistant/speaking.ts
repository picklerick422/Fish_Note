/**
 * IELTS 口语练习内置题库：按 Part + 话题分类的高频题。
 * 题目为英文（贴近真题风格），话题名为中文（导航与记录归属用）。
 * 「AI 换一批」由 Provider 的 generateSpeakingTopic 兜底，本文件只服务离线即用。
 */
import type { SpeakingPart, SpeakingQuestion } from '@/types'
import { uid } from '@/lib/utils'

/** 一个话题条目：Part 1/3 为题目列表，Part 2 为话题卡列表 */
export interface SpeakingBankTopic {
  topic: string
  questions?: string[]
  cards?: Array<{ question: string; prompts: string[] }>
}

/** Part 1 组题量（从话题题目中随机抽取） */
const GROUP_SIZE = 4

export const SPEAKING_BANK: Record<SpeakingPart, SpeakingBankTopic[]> = {
  part1: [
    {
      topic: '家乡',
      questions: [
        'Where is your hometown and what is it like?',
        'How long have you been living there?',
        'What do you like most about your hometown?',
        'Is there anything you would like to change about your hometown?',
        'Do you think you will stay in your hometown in the future?',
      ],
    },
    {
      topic: '学习工作',
      questions: [
        'What do you do — are you a student or do you work?',
        'What do you like most about your study or work?',
        'Is there anything you dislike about your studies or your job?',
        'What subject did you enjoy most at school?',
        'What kind of job do you hope to do in the future?',
      ],
    },
    {
      topic: '兴趣爱好',
      questions: [
        'What do you usually do in your free time?',
        'Do you have a hobby you have kept for a long time?',
        'Do you prefer indoor or outdoor activities? Why?',
        'Is there a new hobby you would like to take up?',
        'Do you think hobbies are important for people? Why?',
      ],
    },
    {
      topic: '日常生活',
      questions: [
        'What is a typical day like for you?',
        'What time do you usually get up, and why?',
        'How do you usually spend your evenings?',
        'What do you usually do at weekends?',
        'Has your daily routine changed much in recent years?',
      ],
    },
    {
      topic: '家人朋友',
      questions: [
        'Do you spend much time with your family?',
        'Who do you usually spend your free time with — family or friends?',
        'What do you and your friends like to do together?',
        'Is it important to have close friends? Why?',
        'Do you prefer to spend time alone or with others?',
      ],
    },
    {
      topic: '食物',
      questions: [
        'What kind of food do you usually eat?',
        'Can you cook? What dish are you best at?',
        'Do you prefer eating at home or eating out?',
        'Is the food in your hometown famous for anything?',
        'Has your taste in food changed over the years?',
      ],
    },
    {
      topic: '天气季节',
      questions: [
        'What is the weather usually like in your hometown?',
        'Which season do you like best? Why?',
        'Do you prefer hot weather or cold weather?',
        'Does the weather affect your mood?',
        'What do you like to do on rainy days?',
      ],
    },
    {
      topic: '旅行',
      questions: [
        'Do you like travelling? Why?',
        'Where did you go on your last trip?',
        'Do you prefer travelling alone or with others?',
        'Is there a place you dream of visiting?',
        'What do you usually prepare before a trip?',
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
        'Who should take more responsibility for environmental protection — governments or individuals?',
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
        'Should parents monitor their children’s social media use?',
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

/** 按话题组题：Part 1/3 随机抽 GROUP_SIZE 道（不足则全取），Part 2 随机抽 1 张卡 */
export function sampleSpeakingGroup(part: SpeakingPart, topicName: string): SpeakingQuestion[] {
  const entry = SPEAKING_BANK[part].find((t) => t.topic === topicName)
  if (!entry) return []
  if (part === 'part2') {
    const cards = entry.cards ?? []
    const card = cards[Math.floor(Math.random() * cards.length)]
    return card ? [makeQuestion(part, topicName, card.question, card.prompts)] : []
  }
  return shuffle(entry.questions ?? []).slice(0, GROUP_SIZE).map((q) => makeQuestion(part, topicName, q))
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
  part1: '日常生活话题快问快答，练基础表达与流利度',
  part2: '话题卡独白，练结构展开与细节描述',
  part3: '观点讨论，练论证逻辑与高分句式',
}
