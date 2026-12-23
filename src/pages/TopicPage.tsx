import { Link, useParams } from 'react-router-dom'
import { Icon } from '../components/Icons'
import { getSite, getTopic } from '../lib/content'
import { getDifficultyClass, getTopicVisual } from '../lib/topicVisuals'
import { NotFoundPage } from './NotFoundPage'

export function TopicPage() {
  const { topicId = '' } = useParams()
  const topic = getTopic(topicId)
  const site = getSite()

  if (!topic) return <NotFoundPage />

  const groupTitle = site.groups.find((group) => group.id === topic.group)?.title ?? '知识点'
  const visual = getTopicVisual(topic.id, topic.title)
  const highFrequencyCount = topic.questions.filter((question) => question.frequency?.includes('高频')).length

  return (
    <div className="topic-page">
      <nav className="breadcrumb" aria-label="面包屑">
        <Link to="/" className="breadcrumb__home">
          <Icon name="book" size={14} />
          首页
        </Link>
        <Icon name="chevron-right" size={13} className="breadcrumb__sep" />
        <Link to="/#topics">{groupTitle}</Link>
        <Icon name="chevron-right" size={13} className="breadcrumb__sep" />
        <span className="breadcrumb__current">{topic.title}</span>
      </nav>

      <header className="topic-hero">
        <div className="topic-hero__main">
          <span className={`topic-hero__icon topic-tone-${visual.tone}`}>
            <Icon name={visual.icon} size={30} />
          </span>
          <div>
            <p className="eyebrow">{groupTitle}</p>
            <h1>{topic.title}</h1>
            <p className="topic-hero__desc">{topic.description}</p>
          </div>
        </div>
        <div className="topic-hero__meta">
          <span className="meta-chip">
            <Icon name="file-text" size={14} />
            {topic.questions.length > 0 ? `共 ${topic.questions.length} 道题目` : '题目整理中'}
          </span>
          {highFrequencyCount > 0 ? (
            <span className="meta-chip meta-chip--accent">
              <Icon name="zap" size={14} />
              {highFrequencyCount} 道高频题
            </span>
          ) : null}
          {topic.questions.length === 0 ? (
            <span className="meta-chip meta-chip--muted">Coming soon</span>
          ) : null}
        </div>
      </header>

      {topic.questions.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state__illustration">
            <Icon name="sparkles" size={28} />
          </div>
          <span className="empty-state__eyebrow">Coming soon</span>
          <h2>这个知识点正在精心整理中</h2>
          <p>题目与详解正在筹备，很快会出现在这里。你可以先前往其他已开放专题继续复习。</p>
          <Link to="/" className="button button--primary">
            <Icon name="arrow-left" size={16} />
            <span>返回知识库首页</span>
          </Link>
        </div>
      ) : (
        <section aria-label={`${topic.title} 题目列表`}>
          <div className="list-toolbar">
            <h2>全部题目</h2>
            <span className="muted">按推荐复习顺序排列</span>
          </div>
          <ol className="question-list">
            {topic.questions.map((question, index) => (
              <li key={question.id}>
                <Link to={`/topics/${topic.id}/${question.id}`} className="question-card">
                  <span className="question-card__index">{String(index + 1).padStart(2, '0')}</span>
                  <div className="question-card__body">
                    <div className="tag-row">
                      {question.difficulty ? (
                        <span className={`tag ${getDifficultyClass(question.difficulty)}`}>
                          {question.difficulty}
                        </span>
                      ) : null}
                      {question.frequency ? (
                        <span className="tag tag--accent">{question.frequency}</span>
                      ) : null}
                    </div>
                    <h2>{question.title}</h2>
                    <p>{question.summary}</p>
                  </div>
                  <span className="question-card__go">
                    <span>阅读详解</span>
                    <span className="question-card__go-icon">
                      <Icon name="arrow-right" size={15} />
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  )
}
