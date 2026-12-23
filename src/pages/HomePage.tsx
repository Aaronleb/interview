import { Link } from 'react-router-dom'
import { getGroupedTopics, getQuestionCount, getSite, getTopics } from '../lib/content'

export function HomePage() {
  const site = getSite()
  const topics = getTopics()
  const groups = getGroupedTopics()

  return (
    <div className="home">
      <section className="hero">
        <p className="eyebrow">{site.scope}</p>
        <h1>{site.title}</h1>
        <p className="hero__lead">{site.description}</p>
        <dl className="hero__stats">
          <div>
            <dt>知识点</dt>
            <dd>{topics.length}</dd>
          </div>
          <div>
            <dt>题目</dt>
            <dd>{getQuestionCount()}</dd>
          </div>
          <div>
            <dt>使用人员</dt>
            <dd>{site.audience}</dd>
          </div>
          <div>
            <dt>文档作用</dt>
            <dd>{site.purpose}</dd>
          </div>
        </dl>
      </section>

      {groups.map((group) => (
        <section key={group.id} className="topic-group">
          <div className="section-heading">
            <h2>{group.title}</h2>
            <p>{group.topics.length} 个知识点</p>
          </div>
          <div className="topic-grid">
            {group.topics.map((topic) => (
              <Link key={topic.id} to={`/topics/${topic.id}`} className="topic-card">
                <div className="topic-card__meta">
                  <span>{topic.questions.length} 题</span>
                </div>
                <h3>{topic.title}</h3>
                <p>{topic.description}</p>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}
