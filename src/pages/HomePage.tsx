import { Link } from 'react-router-dom'
import { Icon } from '../components/Icons'
import { getGroupedTopics, getQuestionCount, getSite, getTopics } from '../lib/content'
import { getTopicVisual } from '../lib/topicVisuals'

export function HomePage() {
  const site = getSite()
  const topics = getTopics()
  const groups = getGroupedTopics()
  const questionCount = getQuestionCount()
  const activeTopicsCount = topics.filter((topic) => topic.questions.length > 0).length
  const featuredTopic = topics.find((topic) => topic.questions.length > 0) ?? topics[0]

  return (
    <div className="home">
      <section className="hero">
        <div className="hero__bg" aria-hidden="true" />
        <div className="hero__content">
          <p className="eyebrow hero__eyebrow">
            <span className="status-dot" />
            {site.scope}
          </p>
          <h1>
            {site.title}
            <span className="hero__title-divider">·</span>
            <span className="hero__gradient-text">Java 面试进阶指南</span>
          </h1>
          <p className="hero__lead">{site.description}</p>
          <div className="hero__actions">
            {featuredTopic ? (
              <Link
                to={
                  featuredTopic.questions[0]
                    ? `/topics/${featuredTopic.id}/${featuredTopic.questions[0].id}`
                    : `/topics/${featuredTopic.id}`
                }
                className="button button--primary"
              >
                <span>开始复习</span>
                <Icon name="arrow-right" size={16} />
              </Link>
            ) : null}
            <a href="#topics" className="button button--secondary">
              <Icon name="compass" size={16} />
              <span>浏览知识点</span>
            </a>
          </div>
        </div>

        <div className="hero__visual" aria-hidden="true">
          <div className="hero-code-card">
            <div className="hero-code-card__bar">
              <span className="hero-code-card__dots">
                <i />
                <i />
                <i />
              </span>
              <span>Interview.java</span>
            </div>
            <pre>
              <code>
                <span className="hero-code-line">
                  <span className="tok-kw">public class</span> <span className="tok-type">Interview</span> {'{'}
                </span>
                <span className="hero-code-line">
                  {'  '}<span className="tok-kw">static</span> String <span className="tok-fn">prepare</span>() {'{'}
                </span>
                <span className="hero-code-line">
                  {'    '}<span className="tok-kw">return</span> <span className="tok-str">"offer"</span>;
                </span>
                <span className="hero-code-line">{'  }'}</span>
                <span className="hero-code-line">{'}'}</span>
              </code>
            </pre>
            <div className="hero-code-card__tags">
              <span>JVM 内存模型</span>
              <span>并发编程</span>
              <span>Spring IoC</span>
            </div>
          </div>
        </div>

        <dl className="hero__stats">
          <div className="hero-stat">
            <dt>
              <Icon name="layers" size={15} />
              知识点
            </dt>
            <dd>{topics.length}</dd>
          </div>
          <div className="hero-stat">
            <dt>
              <Icon name="file-text" size={15} />
              收录题目
            </dt>
            <dd>{questionCount}</dd>
          </div>
          <div className="hero-stat">
            <dt>
              <Icon name="compass" size={15} />
              适用人群
            </dt>
            <dd className="hero-stat__text">{site.audience}</dd>
          </div>
          <div className="hero-stat">
            <dt>
              <Icon name="sparkles" size={15} />
              核心用途
            </dt>
            <dd className="hero-stat__text hero-stat__text--small">{site.purpose}</dd>
          </div>
        </dl>
      </section>

      <div id="topics" className="topic-groups">
        {groups.map((group) => {
          const groupQuestions = group.topics.reduce((sum, topic) => sum + topic.questions.length, 0)
          return (
            <section key={group.id} className="topic-group" aria-labelledby={`group-${group.id}`}>
              <div className="section-heading">
                <div className="section-heading__title">
                  <h2 id={`group-${group.id}`}>{group.title}</h2>
                  <span className="count-badge">{group.topics.length} 个专题</span>
                </div>
                <p>{groupQuestions > 0 ? `已收录 ${groupQuestions} 道题` : '专题持续整理中'}</p>
              </div>
              <div className="topic-grid">
                {group.topics.map((topic) => {
                  const visual = getTopicVisual(topic.id, topic.title)
                  const hasQuestions = topic.questions.length > 0
                  return (
                    <Link
                      key={topic.id}
                      to={`/topics/${topic.id}`}
                      className={hasQuestions ? 'topic-card' : 'topic-card is-empty'}
                    >
                      <div className="topic-card__top">
                        <span className={`topic-card__icon topic-tone-${visual.tone}`}>
                          <Icon name={visual.icon} size={22} />
                        </span>
                        <span className={hasQuestions ? 'topic-card__badge' : 'topic-card__badge is-coming'}>
                          {hasQuestions ? (
                            <>
                              <Icon name="file-text" size={12} />
                              {topic.questions.length} 道题
                            </>
                          ) : (
                            <>
                              <span className="coming-dot" />
                              即将上线
                            </>
                          )}
                        </span>
                      </div>
                      <h3>{topic.title}</h3>
                      <p>{topic.description}</p>
                      <div className="topic-card__footer">
                        <span>{hasQuestions ? '进入专题' : '查看筹备进度'}</span>
                        <span className="topic-card__arrow">
                          <Icon name="arrow-right" size={15} />
                        </span>
                      </div>
                    </Link>
                  )
                })}
              </div>
            </section>
          )
        })}
      </div>

      <section className="home-note">
        <span className="home-note__icon">
          <Icon name="book" size={20} />
        </span>
        <div>
          <strong>系统化整理，持续更新中</strong>
          <p>
            已开放 {activeTopicsCount} 个专题、{questionCount} 道详解题目；其余专题正在筹备，可按专题逐步复习。
          </p>
        </div>
      </section>
    </div>
  )
}
