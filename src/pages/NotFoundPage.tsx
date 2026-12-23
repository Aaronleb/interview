import { Link } from 'react-router-dom'
import { Icon } from '../components/Icons'

export function NotFoundPage() {
  return (
    <div className="empty-state empty-state--404">
      <p className="empty-state__code">404</p>
      <div className="empty-state__illustration">
        <Icon name="compass" size={28} />
      </div>
      <h1>页面不存在</h1>
      <p>没有找到对应的知识点或题目，可能是链接已失效或地址有误。</p>
      <Link to="/" className="button button--primary">
        <Icon name="arrow-left" size={16} />
        <span>返回首页</span>
      </Link>
    </div>
  )
}
