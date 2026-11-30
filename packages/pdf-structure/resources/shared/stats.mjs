// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */

/**
 * Upper median: the element at `floor(n / 2)` of an ascending copy. Empty input yields undefined.
 * @param {readonly number[]} values
 */
export const upperMedian = (values) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
