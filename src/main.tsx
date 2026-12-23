import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import './styles/app.css'
import './styles/code.css'

const root = document.getElementById('root')
if (!root) {
  throw new Error('找不到根节点 #root')
}

const basename = import.meta.env.BASE_URL.replace(/\/$/, '') || '/'

createRoot(root).render(
  <StrictMode>
    <BrowserRouter basename={basename}>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
