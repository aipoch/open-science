import {
  CodeXml,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  Heading6,
  List,
  ListOrdered,
  Quote,
  SquareCheck,
  Type,
  Table2,
  type LucideIcon
} from 'lucide-react'
import type { ManuscriptBlockStyle } from './block-format'

export const blockIcons: Record<ManuscriptBlockStyle | 'table', LucideIcon> = {
  p: Type,
  h1: Heading1,
  h2: Heading2,
  h3: Heading3,
  h4: Heading4,
  h5: Heading5,
  h6: Heading6,
  ol: ListOrdered,
  ul: List,
  pre: CodeXml,
  blockquote: Quote,
  task: SquareCheck,
  table: Table2
}
