export type ThemeMode = 'light' | 'dark'

export interface SiteGroup {
  id: string
  title: string
}

export interface SiteConfig {
  title: string
  subtitle: string
  description: string
  audience: string
  purpose: string
  scope: string
  groups: SiteGroup[]
}

export interface TopicMeta {
  id: string
  title: string
  group: string
  order: number
  description: string
}

export interface Question {
  id: string
  topicId: string
  title: string
  order: number
  difficulty?: string
  frequency?: string
  summary: string
  body: string
}

export interface Topic extends TopicMeta {
  questions: Question[]
}

export interface TocItem {
  id: string
  text: string
  level: number
}

export interface SearchHit {
  type: 'topic' | 'question'
  topicId: string
  questionId?: string
  title: string
  subtitle: string
  href: string
}
