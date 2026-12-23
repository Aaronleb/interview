import type { IconName } from '../components/Icons'

export type TopicTone = 'indigo' | 'cyan' | 'violet' | 'emerald' | 'amber' | 'blue' | 'rose' | 'orange'

const VISUALS: Record<string, { icon: IconName; tone: TopicTone; short: string }> = {
  jvm: { icon: 'cpu', tone: 'indigo', short: 'JVM' },
  concurrent: { icon: 'zap', tone: 'amber', short: '并发' },
  'design-patterns': { icon: 'shapes', tone: 'violet', short: '设计' },
  algorithm: { icon: 'git-branch', tone: 'emerald', short: '算法' },
  spring: { icon: 'leaf', tone: 'emerald', short: 'Spr' },
  mybatis: { icon: 'database', tone: 'blue', short: 'SQL' },
  'spring-cloud': { icon: 'cloud', tone: 'cyan', short: 'Cloud' },
  mq: { icon: 'message', tone: 'orange', short: 'MQ' },
  mysql: { icon: 'database', tone: 'rose', short: 'MySQL' },
  redis: { icon: 'layers', tone: 'cyan', short: 'Redis' },
}

export function getTopicVisual(topicId: string, title = '') {
  return (
    VISUALS[topicId] ?? {
      icon: 'book' as IconName,
      tone: 'indigo' as TopicTone,
      short: title.slice(0, 2) || topicId.slice(0, 3).toUpperCase(),
    }
  )
}

export function getDifficultyClass(difficulty?: string): string {
  if (!difficulty) return ''
  if (/基础|简单|入门|easy/i.test(difficulty)) return 'tag--easy'
  if (/中等|进阶|medium/i.test(difficulty)) return 'tag--medium'
  if (/困难|高级|难|hard/i.test(difficulty)) return 'tag--hard'
  return ''
}
