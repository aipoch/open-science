const key = 'open-science:side-chat-close-confirmation-dismissed'

export function shouldConfirmSideChatClose(): boolean {
  try {
    return window.localStorage.getItem(key) !== 'true'
  } catch {
    return true
  }
}

export function setSideChatCloseConfirmation(enabled: boolean): boolean {
  try {
    if (enabled) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, 'true')
    return true
  } catch {
    return false
  }
}
