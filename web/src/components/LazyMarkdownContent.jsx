import { lazy, Suspense } from 'react'

// react-markdown 全链路（micromark/GFM/breaks）约占主包三分之一。
// 懒加载独立 chunk：与消息接口并行下载，多数情况渲染前已就绪；
// 未就绪时先按纯文本兜底（同容器样式，不打断阅读），chunk 到达后无缝替换。
const MarkdownContent = lazy(() => import('./MarkdownContent.jsx'))

export default function LazyMarkdownContent({ content, ...rest }) {
  return (
    <Suspense fallback={<div className="message-content markdown-content">{String(content || '')}</div>}>
      <MarkdownContent content={content} {...rest} />
    </Suspense>
  )
}
