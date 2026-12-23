import { memo, type CSSProperties, type ReactNode } from 'react'

import { cn } from '@/lib/utils'
import { useAnimatedPresentationHeight } from './use-animated-presentation-height'

type AnimatedPresentationContainerProps = {
  active: boolean
  contentLength: number
  children: ReactNode
}

const AnimatedPresentationContainer = memo(
  ({ active, contentLength, children }: AnimatedPresentationContainerProps): React.JSX.Element => {
    const { attachNode, height, transition, maskHeight, settle } = useAnimatedPresentationHeight(
      active,
      contentLength
    )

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
            aria-hidden="true"
            data-agent-markdown-presentation-mask=""
            className="agent-markdown-presentation-mask"
            style={
              {
                '--reveal-start': `${height - maskHeight}px`,
                '--reveal-end': `${height}px`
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
