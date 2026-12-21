-- Content fingerprint of every table in the public schema: row count and an
-- md5 over all rows in a fixed order. Two databases with identical output
-- hold identical data. The order uses the "C" collation, so the result does
-- not depend on the server's locale (production and a throwaway restore
-- cluster may differ). Read-only; safe to run against production with
-- PGOPTIONS=-cdefault_transaction_read_only=on.
SELECT format(
  'SELECT %L AS table_name, count(*) AS row_count, '
  'coalesce(md5(string_agg(fp_row::text, %L ORDER BY fp_row::text COLLATE "C")), %L) AS content_md5 '
  'FROM %I.%I fp_row',
  tablename, E'\n', 'empty', schemaname, tablename)
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename COLLATE "C"
\gexec
