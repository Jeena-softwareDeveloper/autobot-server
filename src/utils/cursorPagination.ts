export interface CursorPaginationInput {
  cursor?: string;
  limit: number;
}

export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export function normalizeCursorPagination(
  cursor?: string,
  limit?: number
): CursorPaginationInput {
  const safeLimit = Math.min(Math.max(limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  return {
    cursor,
    limit: safeLimit
  };
}

export function buildCursorPage<T extends { id: string }>(
  rows: T[],
  limit: number
): CursorPage<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const lastItem = items[items.length - 1];
  return {
    items,
    nextCursor: hasMore && lastItem ? lastItem.id : null,
    hasMore
  };
}
