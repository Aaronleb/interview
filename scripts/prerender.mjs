import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dist = 'dist'
const html = readFileSync(join(dist, 'index.html'), 'utf8')
const topicsDir = 'content/topics'
const routes = []
const basePath = process.env.VITE_BASE_PATH || '/'

for (const topic of readdirSync(topicsDir)) {
  const dir = join(topicsDir, topic)
  if (!statSync(dir).isDirectory()) continue
  routes.push(`/topics/${topic}`)
  for (const file of readdirSync(dir)) {
    if (file.endsWith('.md')) {
      routes.push(`/topics/${topic}/${file.replace(/\.md$/, '')}`)
    }
  }
}

for (const route of routes) {
  const dir = join(dist, route)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.html'), html)
}

copyFileSync(join(dist, 'index.html'), join(dist, '404.html'))
console.log(`Prerendered ${routes.length} routes for base ${basePath}`)
