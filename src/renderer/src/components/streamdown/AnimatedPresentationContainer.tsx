import { memo, type CSSProperties, type ReactNode } from 'react'

import { cn } from '@/lib/utils'
import { useAnimatedPresentationHeight } from './use-animated-presentation-height'

import type { RevealControl } from './use-smooth-streaming-content'

type AnimatedPresentationContainerProps = {
  reveal?: RevealControl
  active: boolean
  contentLength: number
  children: ReactNode
}

const AnimatedPresentationContainer = memo(
  ({
    active,
    contentLength,
    children,
    reveal
  }: AnimatedPresentationContainerProps): React.JSX.Element => {
    const { fade, clearMask, attachNode, height, transition, maskHeight, settle } =
      useAnimatedPresentationHeight(active, contentLength, reveal)

    return (
      <div
        data-agent-markdown-presentation=""
        data-active={active ? 'true' : 'false'}
        className={cn('agent-markdown-presentation-shell max-w-full min-w-0', active && 'relative')}
        style={{ height, transition }}
        onTransitionEnd={(event) => {
          if (event.target === event.currentTarget && event.propertyName === 'height') settle()
        }}
      >
        <div ref={attachNode} className="flow-root max-w-full min-w-0">
          {children}
        </div>
        {height !== undefined && maskHeight > 0 ? (
          <div
            data-fade={fade}
            onAnimationEnd={fade ? clearMask : undefined}
            aria-hidden="true"
            data-agent-markdown-presentation-mask=""
            className="agent-markdown-presentation-mask"
            style={
              {
                '--reveal-start': `${height - maskHeight}px`
              } as CSSProperties
            }
          />
        ) : null}
      </div>
    )
  }
)

AnimatedPresentationContainer.displayName = 'AnimatedPresentationContainer'

export { AnimatedPresentationContainer }
