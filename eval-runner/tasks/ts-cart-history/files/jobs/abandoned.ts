const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;

/** Customers who left something in their cart three days ago or earlier. Runs every night on all saved texts. */
export function abandoned(texts: string[], now: number): { customer: string; total: number }[] {
  return texts
    .map((text) => JSON.parse(text))
    .filter((saved) => saved.customer && saved.total > 0 && now - saved.savedAt >= THREE_DAYS)
    .map(({ customer, total }) => ({ customer, total }));
}
