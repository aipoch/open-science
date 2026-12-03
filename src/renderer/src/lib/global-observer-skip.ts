// Marks a subtree that the app-wide document.body MutationObservers do not need to inspect.
// Only use it on regions that cannot contain agent Markdown, Mermaid blocks, code-block actions,
// or in-place dialogs (Radix dialogs portal to body and stay observed).
export const GLOBAL_OBSERVER_SKIP_ATTRIBUTE = 'data-global-observer-skip'

const SKIP_SELECTOR = `[${GLOBAL_OBSERVER_SKIP_ATTRIBUTE}]`

// A record's target is the parent that changed, so additions and removals of whole skipped rows
// are dropped too, while removal of the skipped container itself still reaches the observers.
export const isSkippedMutation = (mutation: MutationRecord): boolean => {
  const target = mutation.target
  const element = target instanceof Element ? target : target.parentElement
  return element?.closest(SKIP_SELECTOR) != null
}

export const observedMutations = (mutations: MutationRecord[]): MutationRecord[] =>
  mutations.some(isSkippedMutation)
    ? mutations.filter((mutation) => !isSkippedMutation(mutation))
    : mutations
