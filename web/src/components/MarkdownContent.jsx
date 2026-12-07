import ReactMarkdown from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { safeMarkdownUrl } from '../markdown.js'
import { rehypeMentions } from '../mentions.js'

export default function MarkdownContent({ content, agents = [], humans = [], mentionIds = [], allowAll = true }) {
  return <div className="message-content markdown-content">
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkBreaks]}
      rehypePlugins={[[rehypeMentions, { agents, humans, mentionIds, allowAll }]]}
      skipHtml
      urlTransform={safeMarkdownUrl}
      components={{
        a({ href, children, node, ...props }) {
          void node
          if (!href) return <span className="unsafe-link">{children}</span>
          const external = /^https?:/i.test(href)
          return <a href={href} {...props} {...external ? { target: '_blank', rel: 'noreferrer noopener' } : {}}>{children}</a>
        },
        img({ src, alt, node, ...props }) {
          void node
          if (!src) return <span>{alt || ''}</span>
          return <img src={src} alt={alt || ''} {...props} />
        },
      }}
    >
      {String(content || '')}
    </ReactMarkdown>
  </div>
}
