import { Link, useParams } from 'react-router-dom'
import { Icon } from '../components/Icons'
import { MarkdownView } from '../components/MarkdownView'
import { Toc } from '../components/Toc'
import { getAdjacentQuestions, getQuestion, getTopic } from '../lib/content'
import { extractToc } from '../lib/markdown'
import { getDifficultyClass } from '../lib/topicVisuals'
import { NotFoundPage } from './NotFoundPage'

export function QuestionPage() {
  const { topicId = '', questionId = '' } = useParams()
  const topic = getTopic(topicId)
  const question = getQuestion(topicId, questionId)

  if (!topic || !question) return <NotFoundPage />

  const toc = extractToc(question.body)
  const { prev, next } = getAdjacentQuestions(topicId, questionId)
  const position = topic.questions.findIndex((item) => item.id === question.id) + 1

  return (
    <div className={toc.length > 0 ? 'question-page has-toc' : 'question-page'}>
      <article className="question-article">
        <nav className="breadcrumb" aria-label="面包屑">
          <Link to="/" className="breadcrumb__home">
            <Icon name="book" size={14} />
            首页
          </Link>
          <Icon name="chevron-right" size={13} className="breadcrumb__sep" />
          <Link to={`/topics/${topic.id}`}>{topic.title}</Link>
          <Icon name="chevron-right" size={13} className="breadcrumb__sep" />
          <span className="breadcrumb__current">{question.title}</span>
        </nav>

        <header className="question-hero">
          <div className="question-hero__topline">
            <div className="tag-row">
              {question.difficulty ? (
                <span className={`tag ${getDifficultyClass(question.difficulty)}`}>
                  {question.difficulty}
                </span>
              ) : null}
              {question.frequency ? <span className="tag tag--accent">{question.frequency}</span> : null}
            </div>
            <span className="question-hero__position">
              第 {position} / {topic.questions.length} 题
            </span>
          </div>
          <h1>{question.title}</h1>
          <p className="question-hero__summary">{question.summary}</p>
        </header>

        {toc.length > 0 ? (
          <details className="toc-mobile">
            <summary>
              <span>
                <Icon name="list" size={15} />
                本页目录
              </span>
              <Icon name="chevron-down" size={15} className="toc-mobile__chevron" />
            </summary>
            <Toc items={toc} hideTitle />
          </details>
        ) : null}

        <MarkdownView source={question.body} />

        <nav className="pager" aria-label="题目翻页">
          {prev ? (
            <Link to={`/topics/${topic.id}/${prev.id}`} className="pager__link">
              <small>
                <Icon name="arrow-left" size={14} />
                上一题
              </small>
              <strong>{prev.title}</strong>
            </Link>
          ) : (
            <span className="pager__placeholder" />
          )}
          {next ? (
            <Link to={`/topics/${topic.id}/${next.id}`} className="pager__link pager__link--next">
              <small>
                下一题
                <Icon name="arrow-right" size={14} />
              </small>
              <strong>{next.title}</strong>
            </Link>
          ) : (
            <span className="pager__placeholder" />
          )}
        </nav>
      </article>
      {toc.length > 0 ? (
        <aside className="question-toc">
          <Toc items={toc} />
        </aside>
      ) : null}
    </div>
  )
}
