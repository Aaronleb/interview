# 面试笔记

这是一个用于复习和维护 Java 面试知识的前端知识库。左侧菜单按知识点导航，每个知识点下列出题目，每道题都有独立详解页。

原仓库是 VuePress 文档站。本次重构保留了全部既有知识点和笔记，并把内容迁移到更容易维护的 Markdown 结构中。

## 本地开发

需要 Node.js 22 或更高版本。

```bash
npm install
npm run dev
```

浏览器打开 [http://127.0.0.1:5173](http://127.0.0.1:5173)。

常用快捷键：

- `⌘K` / `Ctrl+K` 或 `/`：打开全局搜索
- 侧边栏输入框：过滤知识点和题目

## 构建

```bash
npm run build
npm run preview
```

`npm run build` 会先做 TypeScript 检查，再打包静态资源，并为每个知识点和题目路由生成可直接访问的 `index.html`。产物在 `dist/`。

## 内容结构

```text
content/
  site.json                 # 站点标题、分组
  _template.md              # 新题目模板
  topics/
    jvm/
      topic.json            # 知识点信息
      what-is-gc.md         # 一道题一个文件
      jvm-components.md
    spring/
      topic.json
  legacy/vuepress/          # 重构前的原始 Markdown，便于对照
public/img/                 # 题目配图
```

当前知识点：

- Java 基础：JVM、高并发、设计模式、算法基础
- Java 框架：MyBatis、Spring、Spring Cloud
- 中间件：MQ

其中 JVM 的 5 道原题、正文和配图已全部迁入。其余知识点在原仓库中只有目录或空文件，因此会显示为“暂无题目”，可按下面的流程继续补充。

## 新增知识点

1. 在 `content/topics/` 下新建目录，目录名使用英文短横线，例如 `redis`。
2. 在该目录写入 `topic.json`：

```json
{
  "id": "redis",
  "title": "Redis",
  "group": "middleware",
  "order": 2,
  "description": "缓存、持久化、集群与常见面试题。"
}
```

`group` 必须是 `content/site.json` 里已有的分组：`basic`、`framework` 或 `middleware`。如果要新增分组，先改 `site.json` 的 `groups`。

3. 重启或刷新开发服务器后，新知识点会出现在菜单中。

## 新增题目

1. 复制 `content/_template.md` 到对应知识点目录，例如 `content/topics/redis/cache-penetration.md`。
2. 修改 front matter：

```md
---
title: 什么是缓存穿透？
order: 1
difficulty: 中等
frequency: 高频
summary: 查询不存在的数据时，请求绕过缓存直达数据库。
---
```

字段说明：

- `title`：题目标题，必填
- `order`：同一知识点内的排序，数字越小越靠前
- `difficulty`：可选，如 `基础` / `中等` / `困难`
- `frequency`：可选，如 `高频` / `中频`
- `summary`：列表页摘要

3. 在 front matter 下方撰写详解。支持标题、列表、表格、引用、代码块和图片。
4. 图片放到 `public/img/`，正文中写成 `![说明](/img/文件名.png)`。
5. 文件名会成为题目路由，例如 `/topics/redis/cache-penetration`。

较长答案如果使用 `##` / `###` 标题，详解页会自动生成目录。

提示块写法：

```md
> [!NOTE]
> 这里写补充说明。

> [!TIP]
> 这里写答题提示。

> [!WARNING]
> 这里写容易答错的地方。
```

## 维护建议

- 一道题只放一个 Markdown 文件，不要再把整个知识点写进同一篇长文。
- 修改 `topic.json` 的 `title`、`description`、`order` 即可调整菜单展示。
- 删除题目时直接删除对应 Markdown 文件。
- 原始 VuePress 文件保存在 `content/legacy/vuepress/`，日常维护请改 `content/topics/`。
