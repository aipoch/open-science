import { Alert, type AlertProps } from '@/components/ui/alert'

/** Recoverable library errors share a compact surface; field validation stays by its input. */
export function LiteratureAlert(
  props: Omit<AlertProps, 'variant'> & { variant?: 'inline' | 'card' }
): React.JSX.Element {
  return <Alert level="warning" role="alert" {...props} />
}
