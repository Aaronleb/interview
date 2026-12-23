import type { SearchHit, Topic } from '../types'

function normalize(value: string): string {
  return value.trim().toLowerCase()
}

export function searchCatalog(topics: Topic[], query: string): SearchHit[] {
  const keyword = normalize(query)
  if (!keyword) return []

  const hits: SearchHit[] = []

  for (const topic of topics) {
    const topicHaystack = `${topic.title} ${topic.description}`.toLowerCase()
    if (topicHaystack.includes(keyword)) {
      hits.push({
        type: 'topic',
        topicId: topic.id,
        title: topic.title,
        subtitle: topic.description,
        href: `/topics/${topic.id}`,
      })
    }

    for (const question of topic.questions) {
      const haystack = `${question.title} ${question.summary} ${question.body}`.toLowerCase()
      if (haystack.includes(keyword)) {
        hits.push({
          type: 'question',
          topicId: topic.id,
          questionId: question.id,
          title: question.title,
          subtitle: `${topic.title} · ${question.summary}`,
          href: `/topics/${topic.id}/${question.id}`,
        })
      }
    }
  }

  return hits.slice(0, 20)
}

export function filterTopics(topics: Topic[], query: string): Topic[] {
  const keyword = normalize(query)
  if (!keyword) return topics

  return topics
    .map((topic) => {
      const topicMatched = `${topic.title} ${topic.description}`.toLowerCase().includes(keyword)
      const questions = topic.questions.filter((question) =>
        `${question.title} ${question.summary} ${question.body}`.toLowerCase().includes(keyword),
      )
      if (topicMatched) return topic
      if (questions.length === 0) return null
      return { ...topic, questions }
    })
    .filter((topic): topic is Topic => topic !== null)
}
