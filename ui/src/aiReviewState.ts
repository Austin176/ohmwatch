// SPDX-License-Identifier: AGPL-3.0-only
export function preservePreviousReview(complete: boolean | undefined, warningCount: number, count: number) {
  return count === 0 && (complete === false || warningCount > 0);
}
