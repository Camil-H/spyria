import type { ChatVisibility } from '@spyria/kernel'
import { Bot, Hash, MessageCircle } from 'lucide-react'

export const chatTypeIconOf = (type: 'channel' | 'runtime', visibility?: ChatVisibility) => {
  if (visibility === 'direct') return { Icon: MessageCircle, label: 'Direct message' }
  return type === 'channel' ? { Icon: Hash, label: 'Channel' } : { Icon: Bot, label: 'AI chat' }
}
