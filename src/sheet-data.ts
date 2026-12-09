import type { ResultSetHeader } from 'mysql2/promise';
import type { Pool } from './db.ts';

// The import keeps a copy of the source. A domain/month deletion also applies to future imports.
export const visibleSheetRows = `(
  SELECT imported.* FROM sheet_rows imported
  WHERE NOT EXISTS (
    SELECT 1 FROM sheet_month_deletions deleted
    WHERE deleted.domain = imported.domain AND deleted.month = imported.month
  )
)`;

export async function deleteSheetMonth(pool: Pool, domain: string, month: string, editor: string) {
  const [result] = await pool.query<ResultSetHeader>(
    `INSERT INTO sheet_month_deletions (domain, month, deleted_by)
     SELECT domain, month, ? FROM sheet_rows WHERE domain = ? AND month = ? LIMIT 1
     ON DUPLICATE KEY UPDATE deleted_at = sheet_month_deletions.deleted_at`,
    [editor, domain, month],
  );
  return result.affectedRows > 0;
}
