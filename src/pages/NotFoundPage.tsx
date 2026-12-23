import { Link } from 'react-router-dom'

export function NotFoundPage() {
  return (
    <div className="empty-state">
      <h1>页面不存在</h1>
      <p>没有找到对应的知识点或题目。</p>
      <Link to="/" className="text-link">
        返回首页
      </Link>
    </div>
  )
}
