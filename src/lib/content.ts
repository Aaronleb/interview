import siteJson from '../../content/site.json'
import type { Question, SiteConfig, Topic, TopicMeta } from '../types'
import { parseFrontmatter } from './frontmatter'

const site = siteJson as SiteConfig

const topicModules = import.meta.glob('../../content/topics/*/topic.json', {
  eager: true,
  import: 'default',
}) as Record<string, TopicMeta>

const questionModules = import.meta.glob('../../content/topics/*/*.md', {
  eager: true,
  query: '?raw',
  import: 'default',
}) as Record<string, string>

function topicIdFromPath(path: string): string {
  const match = path.match(/topics\/([^/]+)\//)
  if (!match) {
    throw new Error(`无法从路径解析知识点：${path}`)
  }
  return match[1]
}

function questionIdFromPath(path: string): string {
  const file = path.split('/').pop() ?? ''
  return file.replace(/\.md$/, '')
}

function toQuestion(path: string, raw: string): Question {
  const { data, content } = parseFrontmatter(raw)
  const topicId = topicIdFromPath(path)
  const id = questionIdFromPath(path)
  const title = data.title?.trim() || id
  const summary = data.summary?.trim() || content.replace(/\s+/g, ' ').slice(0, 80)

  return {
    id,
    topicId,
    title,
    order: Number(data.order || 0),
    difficulty: data.difficulty?.trim() || undefined,
    frequency: data.frequency?.trim() || undefined,
    summary,
    body: content.trim(),
  }
}

const questionsByTopic = new Map<string, Question[]>()

for (const [path, raw] of Object.entries(questionModules)) {
  const question = toQuestion(path, raw)
  const list = questionsByTopic.get(question.topicId) ?? []
  list.push(question)
  questionsByTopic.set(question.topicId, list)
}

for (const list of questionsByTopic.values()) {
  list.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title, 'zh-CN'))
}

const topics: Topic[] = Object.values(topicModules)
  .map((meta) => ({
    ...meta,
    questions: questionsByTopic.get(meta.id) ?? [],
  }))
  .sort((a, b) => {
    const groupOrder = site.groups.findIndex((group) => group.id === a.group)
      - site.groups.findIndex((group) => group.id === b.group)
    if (groupOrder !== 0) return groupOrder
    return a.order - b.order || a.title.localeCompare(b.title, 'zh-CN')
  })

const topicMap = new Map(topics.map((topic) => [topic.id, topic]))

export function getSite(): SiteConfig {
  return site
}

export function getTopics(): Topic[] {
  return topics
}

export function getTopic(topicId: string): Topic | undefined {
  return topicMap.get(topicId)
}

export function getQuestion(topicId: string, questionId: string): Question | undefined {
  return getTopic(topicId)?.questions.find((question) => question.id === questionId)
}

export function getAdjacentQuestions(topicId: string, questionId: string): {
  prev?: Question
  next?: Question
} {
  const questions = getTopic(topicId)?.questions ?? []
  const index = questions.findIndex((question) => question.id === questionId)
  if (index === -1) return {}
  return {
    prev: questions[index - 1],
    next: questions[index + 1],
  }
}

export function getQuestionCount(): number {
  return topics.reduce((sum, topic) => sum + topic.questions.length, 0)
}

export function getGroupedTopics(): Array<{ id: string; title: string; topics: Topic[] }> {
  return site.groups
    .map((group) => ({
      ...group,
      topics: topics.filter((topic) => topic.group === group.id),
    }))
    .filter((group) => group.topics.length > 0)
}
