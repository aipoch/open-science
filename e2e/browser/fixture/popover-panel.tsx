import '@/assets/main.css'
import { createRoot } from 'react-dom/client'
import { Button } from '@/components/ui/button'
import { Popover, PopoverClose, PopoverPanel, PopoverTrigger } from '@/components/ui/popover'

const query = new URLSearchParams(window.location.search)
const side =
  query.get('side') === 'left' ? 'left' : query.get('side') === 'right' ? 'right' : 'bottom'
document.documentElement.classList.toggle('dark', query.get('theme') === 'dark')

createRoot(document.getElementById('root')!).render(
  <Popover>
    <PopoverTrigger asChild>
      <Button
        variant="outline"
        className="fixed top-[344px] h-8"
        style={side === 'left' ? { right: 120 } : { left: 120 }}
      >
        Edit details
      </Button>
    </PopoverTrigger>
    <PopoverPanel
      aria-label="Edit details"
      side={side}
      align="center"
      footer={
        <PopoverClose asChild>
          <Button size="xs">Done</Button>
        </PopoverClose>
      }
    >
      <div className="h-20">
        <p className="font-medium">Details</p>
        <p className="mt-2 text-muted-foreground">Changes apply to the current entry.</p>
      </div>
    </PopoverPanel>
  </Popover>
)
