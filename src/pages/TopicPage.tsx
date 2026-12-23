import { Link, useParams } from 'react-router-dom'
import { getSite, getTopic } from '../lib/content'
import { NotFoundPage } from './NotFoundPage'

export function TopicPage() {
  const { topicId = '' } = useParams()
  const topic = getTopic(topicId)
  const site = getSite()

  if (!topic) return <NotFoundPage />

  const groupTitle = site.groups.find((group) => group.id === topic.group)?.title ?? '知识点'

  return (
    <div className="topic-page">
      <nav className="breadcrumb" aria-label="面包屑">
        <Link to="/">首页</Link>
        <span>/</span>
        <span>{groupTitle}</span>
        <span>/</span>
        <span>{topic.title}</span>
      </nav>
      <header className="topic-hero">
        <p className="eyebrow">{groupTitle}</p>
        <h1>{topic.title}</h1>
        <p>{topic.description}</p>
        <p className="muted">
          {topic.questions.length > 0 ? `共 ${topic.questions.length} 道题目` : '题目正在整理中'}
        </p>
      </header>

      {topic.questions.length === 0 ? (
        <div className="empty-state">
          <h2>这个知识点还没有题目</h2>
          <p>题目整理完成后会出现在这里。你可以先从左侧菜单进入其他知识点继续复习。</p>
        </div>
      ) : (
        <ol className="question-list">
          {topic.questions.map((question, index) => (
            <li key={question.id}>
              <Link to={`/topics/${topic.id}/${question.id}`} className="question-card">
                <span className="question-card__index">{String(index + 1).padStart(2, '0')}</span>
                <div>
                  <div className="tag-row">
                    {question.difficulty ? <span className="tag">{question.difficulty}</span> : null}
                    {question.frequency ? <span className="tag tag--accent">{question.frequency}</span> : null}
                  </div>
                  <h2>{question.title}</h2>
                  <p>{question.summary}</p>
                </div>
                <span className="question-card__go">阅读详解</span>
              </Link>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
