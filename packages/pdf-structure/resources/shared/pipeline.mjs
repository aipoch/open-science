// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */

/**
 * Ordered pass primitives. Array order is behavior in every helper: earlier entries win
 * (`firstResult`) or run first and feed later ones (`applyPasses`).
 *
 * @template T
 * @template {unknown[]} A
 * @typedef {{ readonly name: string, readonly run: (...args: A) => T | null | undefined }} Strategy
 */

/**
 * First non-nullish strategy result, matching a left-to-right `a ?? b ?? c` chain: later
 * strategies are not evaluated once one returns a value.
 * @template T
 * @template {unknown[]} A
 * @param {readonly Strategy<T, A>[]} strategies
 * @param {A} args
 * @returns {T | undefined}
 */
export function firstResult(strategies, ...args) {
  for (const strategy of strategies) {
    const result = strategy.run(...args)
    if (result != null) return result
  }
  return undefined
}

/**
 * Thread a value through passes. A pass returning nullish leaves the value unchanged, matching
 * `value = pass(value, ...) ?? value`.
 * @template T
 * @template {unknown[]} A
 * @param {T} initial
 * @param {readonly { readonly name: string, readonly run: (value: T, ...args: A) => T | null | undefined }[]} passes
 * @param {A} args
 * @returns {T}
 */
export function applyPasses(initial, passes, ...args) {
  let value = initial
  for (const pass of passes) value = pass.run(value, ...args) ?? value
  return value
}
