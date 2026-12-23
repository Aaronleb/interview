import { Link, useParams } from 'react-router-dom'
import { MarkdownView } from '../components/MarkdownView'
import { Toc } from '../components/Toc'
import { getAdjacentQuestions, getQuestion, getTopic } from '../lib/content'
import { extractToc } from '../lib/markdown'
import { NotFoundPage } from './NotFoundPage'

export function QuestionPage() {
  const { topicId = '', questionId = '' } = useParams()
  const topic = getTopic(topicId)
  const question = getQuestion(topicId, questionId)

  if (!topic || !question) return <NotFoundPage />

  const toc = extractToc(question.body)
  const { prev, next } = getAdjacentQuestions(topicId, questionId)

  return (
    <div className={toc.length > 0 ? 'question-page has-toc' : 'question-page'}>
      <article className="question-article">
        <nav className="breadcrumb" aria-label="面包屑">
          <Link to="/">首页</Link>
          <span>/</span>
          <Link to={`/topics/${topic.id}`}>{topic.title}</Link>
          <span>/</span>
          <span>{question.title}</span>
        </nav>
        <header className="question-hero">
          <div className="tag-row">
            {question.difficulty ? <span className="tag">{question.difficulty}</span> : null}
            {question.frequency ? <span className="tag tag--accent">{question.frequency}</span> : null}
          </div>
          <h1>{question.title}</h1>
          <p>{question.summary}</p>
        </header>
        {toc.length > 0 ? (
          <details className="toc-mobile">
            <summary>本页目录</summary>
            <Toc items={toc} hideTitle />
          </details>
        ) : null}
        <MarkdownView source={question.body} />
        <nav className="pager" aria-label="题目翻页">
          {prev ? (
            <Link to={`/topics/${topic.id}/${prev.id}`} className="pager__link">
              <small>上一题</small>
              <strong>{prev.title}</strong>
            </Link>
          ) : (
            <span />
          )}
          {next ? (
            <Link to={`/topics/${topic.id}/${next.id}`} className="pager__link pager__link--next">
              <small>下一题</small>
              <strong>{next.title}</strong>
            </Link>
          ) : (
            <span />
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
