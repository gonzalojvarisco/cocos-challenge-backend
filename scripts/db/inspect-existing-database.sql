-- Read-only inspection of an existing database before applying migrations
-- (ADR 0003, "Pre-initialized databases"). Built for the PostgreSQL instance
-- provided by the challenge, which is already initialized with
-- database/database.sql.
--
-- Usage, from the project root: the connection string is NEON_DATABASE_URL in
-- .env.neon, which Git and the Docker build context ignore. It is passed only
-- with --env-file and expanded inside the container, so it never appears on
-- the host command line.
--
--   docker run --rm --env-file .env.neon \
--     -v "$PWD/scripts/db:/scripts:ro" postgres:18.7-trixie \
--     sh -c 'psql "$NEON_DATABASE_URL" -X -f /scripts/inspect-existing-database.sql'
--
-- In Git Bash on Windows, prefix the command with MSYS_NO_PATHCONV=1 and use
-- "$(pwd -W)" instead of "$PWD". For another pre-initialized database, use an
-- env file that defines the same variable.
--
-- Connection poolers in transaction mode (such as Neon's) are supported: every
-- statement runs inside one transaction, and psql variables are client-side.
--
-- Guarantees:
-- - Everything runs in one READ ONLY transaction that is rolled back: any
--   write fails. The script stops if the session is not read-only.
-- - Sequences are read from pg_sequences; nextval() and setval() are never
--   called.
-- - Only metadata, booleans and counts are printed: no rows, no personal or
--   financial values, and no role, host or database names.
--
-- How to read it: every check prints a verdict. OK, OK (baseline),
-- OK (migrated) and PENDING are expected; anything else needs review before
-- migrating.
--
-- Expectations: the baseline of database/database.sql plus migrations 0000 to
-- 0005. Update the migration flags before section 3, and sections 3, 4, 5, 6,
-- 7, 9 and 10, with every new migration. An object or a NOT NULL that a
-- migration adds is PENDING while the history does not record that migration,
-- and MISSING once it does: the migration ran but the object is gone. A
-- constraint that a later migration redefines keeps its previous definition in
-- section 4, so a database migrated only up to the earlier stage reads PENDING.
-- Without a readable history every migration counts as not applied (section 7
-- reports why).

\set ON_ERROR_STOP on
\set QUIET on
\pset pager off
\pset null '(null)'

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '5s';

SELECT current_setting('transaction_read_only') = 'on' AS read_only \gset
\if :read_only
\else
  DO $$ BEGIN RAISE EXCEPTION 'The session is not read-only: inspection aborted.'; END $$;
\endif

-- ---------------------------------------------------------------------------
\echo '== 1. Environment'
SELECT current_setting('server_version') AS server_version,
       current_setting('server_version_num')::int / 10000 AS major_version,
       current_setting('TimeZone') AS time_zone,
       current_setting('server_encoding') AS encoding,
       current_setting('transaction_read_only') AS read_only,
       CASE WHEN current_setting('server_version_num')::int / 10000 = 18
            THEN 'OK' ELSE 'REVIEW (tests run on PostgreSQL 18)' END AS verdict;

-- ---------------------------------------------------------------------------
\echo '== 2. Expected tables and privileges'
-- Migrations need: CREATE on the database (schema "drizzle") and ownership of
-- the tables (ALTER TABLE). The application needs SELECT, INSERT and UPDATE.
SELECT r.rolsuper AS is_superuser,
       has_database_privilege(current_database(), 'CREATE') AS can_create_schemas,
       CASE WHEN r.rolsuper OR has_database_privilege(current_database(), 'CREATE')
            THEN 'OK' ELSE 'REVIEW: the migrator cannot create the "drizzle" schema' END AS verdict
FROM pg_roles r
WHERE r.rolname = current_user;

WITH expected(table_name) AS (
  VALUES ('users'), ('instruments'), ('orders'), ('marketdata')
)
, checked AS (
  -- has_table_privilege with a list is true if ANY privilege is held: check each one.
  SELECT e.table_name, c.oid, c.relrowsecurity,
         c.oid IS NOT NULL AND pg_has_role(current_user, c.relowner, 'MEMBER') AS can_alter,
         c.oid IS NOT NULL AND has_table_privilege(c.oid, 'SELECT')
           AND has_table_privilege(c.oid, 'INSERT')
           AND has_table_privilege(c.oid, 'UPDATE') AS can_read_write
  FROM expected e
  LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || e.table_name)
)
SELECT table_name,
       oid IS NOT NULL AS present,
       can_alter,
       can_read_write,
       coalesce(relrowsecurity, false) AS row_level_security,
       CASE
         WHEN oid IS NULL THEN 'MISSING'
         WHEN NOT can_alter THEN 'REVIEW: not the owner, migrations cannot alter it'
         WHEN NOT can_read_write THEN 'REVIEW: missing SELECT, INSERT or UPDATE'
         WHEN relrowsecurity THEN 'REVIEW: row level security enabled'
         ELSE 'OK'
       END AS verdict
FROM checked
ORDER BY table_name;

SELECT count(*) = 4 AS all_tables_present
FROM (VALUES ('users'), ('instruments'), ('orders'), ('marketdata')) t(name)
WHERE to_regclass('public.' || t.name) IS NOT NULL \gset

\if :all_tables_present
\else
  \echo 'Some expected tables are missing: the remaining checks are skipped.'
  ROLLBACK;
  \quit
\endif

-- Migration flags: whether the history records each migration, by its
-- created_at, which is what the migrator compares (section 7). They decide
-- PENDING or MISSING in sections 3, 4 and 5, and feed section 9. All false
-- without a readable history. \gset unsets variables for NULL values, hence
-- the coalesce.
\set applied_0001 false
\set applied_0002 false
\set applied_0003 false
\set applied_0004 false
\set applied_0005 false
SELECT coalesce((SELECT has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT')
                 FROM pg_namespace n
                 JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = '__drizzle_migrations'
                                AND c.relkind = 'r'
                 WHERE n.nspname = 'drizzle'), false) AS history_readable \gset
\if :history_readable
  SELECT coalesce(bool_or(created_at = 1796682746113), false) AS applied_0001,
         coalesce(bool_or(created_at = 1796682754668), false) AS applied_0002,
         coalesce(bool_or(created_at = 1796816140180), false) AS applied_0003,
         coalesce(bool_or(created_at = 1796823025566), false) AS applied_0004,
         coalesce(bool_or(created_at = 1796823028768), false) AS applied_0005
  FROM drizzle.__drizzle_migrations \gset
\endif

-- ---------------------------------------------------------------------------
\echo '== 3. Columns: type, collation, default and nullability (baseline vs. migrated)'
-- stage: who creates the column; tightened_by: the migration that makes a
-- baseline column NOT NULL; collation: NULL for the database default.
WITH applied(stage, applied) AS (
  -- The migration flags set before section 3.
  VALUES ('0001', :'applied_0001'::boolean), ('0002', :'applied_0002'::boolean),
         ('0003', :'applied_0003'::boolean), ('0004', :'applied_0004'::boolean),
         ('0005', :'applied_0005'::boolean)
),
expected_baseline(table_name, column_name, data_type, nullable_baseline, nullable_migrated, serial) AS (
  VALUES
    ('users', 'id', 'integer', false, false, true),
    ('users', 'email', 'character varying(255)', true, true, false),
    ('users', 'accountnumber', 'character varying(20)', true, true, false),
    ('instruments', 'id', 'integer', false, false, true),
    ('instruments', 'ticker', 'character varying(10)', true, true, false),
    ('instruments', 'name', 'character varying(255)', true, true, false),
    ('instruments', 'type', 'character varying(10)', true, true, false),
    ('orders', 'id', 'integer', false, false, true),
    ('orders', 'instrumentid', 'integer', true, false, false),
    ('orders', 'userid', 'integer', true, false, false),
    ('orders', 'size', 'integer', true, false, false),
    ('orders', 'price', 'numeric(10,2)', true, false, false),
    ('orders', 'type', 'character varying(10)', true, false, false),
    ('orders', 'side', 'character varying(10)', true, false, false),
    ('orders', 'status', 'character varying(20)', true, false, false),
    ('orders', 'datetime', 'timestamp without time zone', true, false, false),
    ('marketdata', 'id', 'integer', false, false, true),
    ('marketdata', 'instrumentid', 'integer', true, false, false),
    ('marketdata', 'high', 'numeric(10,2)', true, true, false),
    ('marketdata', 'low', 'numeric(10,2)', true, true, false),
    ('marketdata', 'open', 'numeric(10,2)', true, true, false),
    ('marketdata', 'close', 'numeric(10,2)', true, true, false),
    ('marketdata', 'previousclose', 'numeric(10,2)', true, true, false),
    ('marketdata', 'date', 'date', true, false, false)
),
expected AS (
  SELECT b.*, 'baseline' AS stage, NULL::text AS collation_name,
         CASE WHEN b.nullable_baseline <> b.nullable_migrated
              THEN CASE b.table_name WHEN 'orders' THEN '0001' WHEN 'marketdata' THEN '0002' END
         END AS tightened_by
  FROM expected_baseline b
  UNION ALL
  SELECT t.table_name, t.column_name, t.data_type, t.nullable_baseline, t.nullable_migrated,
         false, '0005', t.collation_name, NULL
  FROM (VALUES
    ('order_submissions', 'userid', 'integer', false, false, NULL),
    ('order_submissions', 'idempotency_key', 'character varying(255)', false, false, 'C'),
    ('order_submissions', 'orderid', 'integer', false, false, NULL),
    ('order_submissions', 'amount', 'numeric(10,2)', true, true, NULL),
    ('order_submissions', 'status', 'character varying(20)', false, false, NULL)
  ) t(table_name, column_name, data_type, nullable_baseline, nullable_migrated, collation_name)
),
actual AS (
  SELECT table_name::text,
         column_name::text,
         CASE data_type
           WHEN 'character varying' THEN format('character varying(%s)', character_maximum_length)
           WHEN 'numeric' THEN format('numeric(%s,%s)', numeric_precision, numeric_scale)
           ELSE data_type
         END AS data_type,
         is_nullable = 'YES' AS nullable,
         coalesce(column_default LIKE 'nextval(%', false) AS serial,
         collation_name::text AS collation_name
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name IN ('users', 'instruments', 'orders', 'marketdata', 'order_submissions')
)
SELECT coalesce(e.table_name, a.table_name) AS table_name,
       coalesce(e.column_name, a.column_name) AS column_name,
       a.data_type,
       a.collation_name,
       a.nullable,
       CASE
         WHEN a.column_name IS NULL AND e.stage = 'baseline' THEN 'MISSING'
         WHEN a.column_name IS NULL AND s.applied THEN 'MISSING (migration ' || e.stage || ' applied)'
         WHEN a.column_name IS NULL THEN 'PENDING (migration ' || e.stage || ')'
         WHEN e.column_name IS NULL THEN 'REVIEW: extra column'
         WHEN a.data_type <> e.data_type THEN 'TYPE DIFFERS (expected ' || e.data_type || ')'
         WHEN a.collation_name IS DISTINCT FROM e.collation_name
           THEN 'COLLATION DIFFERS (expected ' || coalesce(e.collation_name, 'the default') || ')'
         WHEN a.serial <> e.serial THEN 'DEFAULT DIFFERS'
         WHEN e.stage <> 'baseline' AND a.nullable <> e.nullable_migrated THEN 'NULLABILITY DIFFERS'
         WHEN e.stage <> 'baseline' THEN 'OK (migrated)'
         WHEN a.nullable = e.nullable_baseline AND a.nullable = e.nullable_migrated THEN 'OK'
         WHEN a.nullable = e.nullable_baseline AND t.applied
           THEN 'MISSING NOT NULL (migration ' || e.tightened_by || ' applied)'
         WHEN a.nullable = e.nullable_baseline THEN 'OK (baseline)'
         WHEN a.nullable = e.nullable_migrated THEN 'OK (migrated)'
         ELSE 'NULLABILITY DIFFERS'
       END AS verdict
FROM expected e
FULL JOIN actual a ON a.table_name = e.table_name AND a.column_name = e.column_name
LEFT JOIN applied s ON s.stage = e.stage
LEFT JOIN applied t ON t.stage = e.tightened_by
ORDER BY 1, 2;

-- ---------------------------------------------------------------------------
\echo '== 4. Constraints: compared by kind, columns, referenced table and normalized definition'
-- NOT NULL constraints (kind "n" since PostgreSQL 18) are covered by section 3.
-- previous_definition and redefined_by: the definition before a later
-- migration redefined the constraint, and that migration.
WITH applied(stage, applied) AS (
  -- The migration flags set before section 3.
  VALUES ('0001', :'applied_0001'::boolean), ('0002', :'applied_0002'::boolean),
         ('0003', :'applied_0003'::boolean), ('0004', :'applied_0004'::boolean),
         ('0005', :'applied_0005'::boolean)
),
expected(constraint_name, table_name, kind, columns, ref_table, ref_columns, definition, stage,
              previous_definition, redefined_by) AS (
  VALUES
    ('users_pkey', 'users', 'p', '{id}', NULL, NULL, NULL, 'baseline', NULL, NULL),
    ('instruments_pkey', 'instruments', 'p', '{id}', NULL, NULL, NULL, 'baseline', NULL, NULL),
    ('orders_pkey', 'orders', 'p', '{id}', NULL, NULL, NULL, 'baseline', NULL, NULL),
    ('marketdata_pkey', 'marketdata', 'p', '{id}', NULL, NULL, NULL, 'baseline', NULL, NULL),
    ('orders_instrumentid_fkey', 'orders', 'f', '{instrumentid}', 'instruments', '{id}', NULL, 'baseline', NULL, NULL),
    ('orders_userid_fkey', 'orders', 'f', '{userid}', 'users', '{id}', NULL, 'baseline', NULL, NULL),
    ('marketdata_instrumentid_fkey', 'marketdata', 'f', '{instrumentid}', 'instruments', '{id}', NULL, 'baseline', NULL, NULL),
    ('orders_side_check', 'orders', 'c', '{side}', NULL, NULL,
     $$CHECK (((side)::text = ANY ((ARRAY['BUY'::character varying, 'SELL'::character varying, 'CASH_IN'::character varying, 'CASH_OUT'::character varying])::text[])))$$, '0001', NULL, NULL),
    ('orders_type_check', 'orders', 'c', '{type}', NULL, NULL,
     $$CHECK (((type)::text = ANY ((ARRAY['MARKET'::character varying, 'LIMIT'::character varying])::text[])))$$, '0001', NULL, NULL),
    ('orders_status_check', 'orders', 'c', '{status}', NULL, NULL,
     $$CHECK (((status)::text = ANY ((ARRAY['NEW'::character varying, 'FILLED'::character varying, 'REJECTED'::character varying, 'CANCELLED'::character varying])::text[])))$$, '0001', NULL, NULL),
    ('orders_size_check', 'orders', 'c', '{size}', NULL, NULL, $$CHECK ((size > 0))$$, '0001', NULL, NULL),
    -- Added by 0001 as price > 0; 0003 redefines it to exclude NaN (PF-01).
    ('orders_price_check', 'orders', 'c', '{price}', NULL, NULL,
     $$CHECK (((price > (0)::numeric) AND (price <> 'NaN'::numeric)))$$, '0001',
     $$CHECK ((price > (0)::numeric))$$, '0003'),
    ('marketdata_instrumentid_date_key', 'marketdata', 'u', '{instrumentid,date}', NULL, NULL, NULL, '0002', NULL, NULL),
    -- The target of the composite foreign key of order_submissions (ADR 0007).
    ('orders_userid_id_key', 'orders', 'u', '{userid,id}', NULL, NULL, NULL, '0004', NULL, NULL),
    ('order_submissions_pkey', 'order_submissions', 'p', '{userid,idempotency_key}', NULL, NULL, NULL, '0005', NULL, NULL),
    ('order_submissions_orderid_key', 'order_submissions', 'u', '{orderid}', NULL, NULL, NULL, '0005', NULL, NULL),
    ('order_submissions_userid_orderid_fkey', 'order_submissions', 'f', '{userid,orderid}', 'orders', '{userid,id}', NULL, '0005', NULL, NULL),
    ('order_submissions_idempotency_key_check', 'order_submissions', 'c', '{idempotency_key}', NULL, NULL,
     $$CHECK (((idempotency_key)::text ~ '^[A-Za-z0-9._~-]{1,255}$'::text))$$, '0005', NULL, NULL),
    ('order_submissions_amount_check', 'order_submissions', 'c', '{amount}', NULL, NULL,
     $$CHECK (((amount IS NULL) OR ((amount > (0)::numeric) AND (amount <> 'NaN'::numeric))))$$, '0005', NULL, NULL),
    ('order_submissions_status_check', 'order_submissions', 'c', '{status}', NULL, NULL,
     $$CHECK (((status)::text = ANY ((ARRAY['NEW'::character varying, 'FILLED'::character varying, 'REJECTED'::character varying])::text[])))$$, '0005', NULL, NULL)
),
actual AS (
  SELECT con.conname::text AS constraint_name,
         con.conrelid::regclass::text AS table_name,
         con.contype::text AS kind,
         (SELECT array_agg(att.attname::text ORDER BY k.ord)
            FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
            JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum)::text AS columns,
         CASE WHEN con.contype = 'f' THEN con.confrelid::regclass::text END AS ref_table,
         (SELECT array_agg(att.attname::text ORDER BY k.ord)
            FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
            JOIN pg_attribute att ON att.attrelid = con.confrelid AND att.attnum = k.attnum)::text AS ref_columns,
         pg_get_constraintdef(con.oid) AS definition,
         con.convalidated AS validated
  FROM pg_constraint con
  -- to_regclass: NULL, and no error, before migration 0005 creates the table.
  WHERE con.conrelid IN ('public.users'::regclass, 'public.instruments'::regclass,
                         'public.orders'::regclass, 'public.marketdata'::regclass,
                         to_regclass('public.order_submissions'))
    AND con.contype <> 'n'
),
normalized AS (
  -- Ignores casts, parentheses and spacing, which vary between versions, and
  -- the NOT VALID suffix, reported on its own.
  SELECT e.*, a.constraint_name AS actual_name, a.kind AS actual_kind,
         a.columns AS actual_columns, a.ref_table AS actual_ref_table,
         a.ref_columns AS actual_ref_columns, a.validated AS actual_validated,
         regexp_replace(regexp_replace(lower(a.definition), ' not valid$', ''),
                        '::[a-z ]+(\[\])?|[()[:space:]]', '', 'g') AS actual_def,
         regexp_replace(lower(e.definition), '::[a-z ]+(\[\])?|[()[:space:]]', '', 'g') AS expected_def,
         regexp_replace(lower(e.previous_definition), '::[a-z ]+(\[\])?|[()[:space:]]', '', 'g') AS previous_def,
         coalesce(s.applied, false) AS stage_applied,
         coalesce(r.applied, false) AS redefinition_applied
  FROM expected e
  FULL JOIN actual a ON a.constraint_name = e.constraint_name AND a.table_name = e.table_name
  LEFT JOIN applied s ON s.stage = e.stage
  LEFT JOIN applied r ON r.stage = e.redefined_by
)
SELECT coalesce(constraint_name, actual_name) AS constraint_name,
       coalesce(table_name, '') AS table_name,
       coalesce(stage, '') AS added_by,
       CASE
         WHEN constraint_name IS NULL THEN 'REVIEW: extra constraint (' || actual_kind || ')'
         WHEN actual_name IS NULL AND stage = 'baseline' THEN 'MISSING'
         WHEN actual_name IS NULL AND stage_applied THEN 'MISSING (migration ' || stage || ' applied)'
         WHEN actual_name IS NULL THEN 'PENDING (migration ' || stage || ')'
         WHEN actual_kind <> kind OR actual_columns <> columns
              OR actual_ref_table IS DISTINCT FROM ref_table
              OR actual_ref_columns IS DISTINCT FROM ref_columns THEN 'DIFFERS'
         WHEN definition IS NOT NULL AND actual_def <> expected_def AND actual_def = previous_def
              AND NOT redefinition_applied
           THEN 'PENDING (migration ' || redefined_by || ' redefines it)'
         WHEN definition IS NOT NULL AND actual_def <> expected_def THEN 'DEFINITION DIFFERS'
         WHEN NOT actual_validated THEN 'NOT VALID: existing rows were not checked'
         WHEN stage = 'baseline' THEN 'OK'
         ELSE 'OK (migrated)'
       END AS verdict
FROM normalized
ORDER BY 2, 1;

-- ---------------------------------------------------------------------------
\echo '== 5. Indexes'
WITH applied(stage, applied) AS (
  -- The migration flags set before section 3.
  VALUES ('0001', :'applied_0001'::boolean), ('0002', :'applied_0002'::boolean),
         ('0003', :'applied_0003'::boolean), ('0004', :'applied_0004'::boolean),
         ('0005', :'applied_0005'::boolean)
),
expected(index_name, table_name, columns, is_unique, stage) AS (
  VALUES
    ('users_pkey', 'users', '{id}', true, 'baseline'),
    ('instruments_pkey', 'instruments', '{id}', true, 'baseline'),
    ('orders_pkey', 'orders', '{id}', true, 'baseline'),
    ('marketdata_pkey', 'marketdata', '{id}', true, 'baseline'),
    ('orders_userid_datetime_id_idx', 'orders', '{userid,datetime,id}', false, '0001'),
    ('marketdata_instrumentid_date_key', 'marketdata', '{instrumentid,date}', true, '0002'),
    ('orders_userid_id_key', 'orders', '{userid,id}', true, '0004'),
    ('order_submissions_pkey', 'order_submissions', '{userid,idempotency_key}', true, '0005'),
    ('order_submissions_orderid_key', 'order_submissions', '{orderid}', true, '0005')
),
actual AS (
  SELECT ic.relname::text AS index_name,
         i.indrelid::regclass::text AS table_name,
         (SELECT array_agg(att.attname::text ORDER BY k.ord)
            FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
            JOIN pg_attribute att ON att.attrelid = i.indrelid AND att.attnum = k.attnum)::text AS columns,
         i.indisunique AS is_unique,
         i.indisvalid AS is_valid,
         i.indpred IS NOT NULL OR i.indexprs IS NOT NULL AS partial_or_expression
  FROM pg_index i
  JOIN pg_class ic ON ic.oid = i.indexrelid
  WHERE i.indrelid IN ('public.users'::regclass, 'public.instruments'::regclass,
                       'public.orders'::regclass, 'public.marketdata'::regclass,
                       to_regclass('public.order_submissions'))
)
SELECT coalesce(e.index_name, a.index_name) AS index_name,
       coalesce(e.table_name, a.table_name) AS table_name,
       coalesce(e.stage, '') AS added_by,
       CASE
         WHEN e.index_name IS NULL THEN 'REVIEW: extra index'
         WHEN a.index_name IS NULL AND e.stage = 'baseline' THEN 'MISSING'
         WHEN a.index_name IS NULL AND s.applied THEN 'MISSING (migration ' || e.stage || ' applied)'
         WHEN a.index_name IS NULL THEN 'PENDING (migration ' || e.stage || ')'
         WHEN a.columns <> e.columns OR a.is_unique <> e.is_unique
              OR a.partial_or_expression THEN 'DIFFERS'
         WHEN NOT a.is_valid THEN 'INVALID INDEX'
         WHEN e.stage = 'baseline' THEN 'OK'
         ELSE 'OK (migrated)'
       END AS verdict
FROM expected e
FULL JOIN actual a ON a.index_name = e.index_name
LEFT JOIN applied s ON s.stage = e.stage
ORDER BY 2, 1;

-- ---------------------------------------------------------------------------
\echo '== 6. Other objects that could interfere (no rows: nothing else in the database)'
-- The "drizzle" schema holds the migration history, checked in section 7.
SELECT 'schema' AS kind, n.nspname::text AS name, 'REVIEW' AS verdict
FROM pg_namespace n
WHERE n.nspname NOT IN ('public', 'information_schema', 'drizzle')
  AND n.nspname NOT LIKE 'pg\_%'
UNION ALL
SELECT CASE c.relkind WHEN 'r' THEN 'table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view'
                      WHEN 'p' THEN 'partitioned table' WHEN 'f' THEN 'foreign table' END,
       c.relname::text, 'REVIEW'
FROM pg_class c
WHERE c.relnamespace = 'public'::regnamespace
  AND c.relkind IN ('r', 'v', 'm', 'p', 'f')
  AND c.relname NOT IN ('users', 'instruments', 'orders', 'marketdata', 'order_submissions')
UNION ALL
SELECT 'trigger', t.tgname::text, 'REVIEW'
FROM pg_trigger t
WHERE NOT t.tgisinternal
  AND t.tgrelid IN ('public.users'::regclass, 'public.instruments'::regclass,
                    'public.orders'::regclass, 'public.marketdata'::regclass,
                    to_regclass('public.order_submissions'))
UNION ALL
SELECT 'policy', p.polname::text, 'REVIEW'
FROM pg_policy p
WHERE p.polrelid IN ('public.users'::regclass, 'public.instruments'::regclass,
                     'public.orders'::regclass, 'public.marketdata'::regclass,
                     to_regclass('public.order_submissions'))
UNION ALL
SELECT 'extension', e.extname::text, 'INFO'
FROM pg_extension e
WHERE e.extname <> 'plpgsql'
ORDER BY 1, 2;

-- ---------------------------------------------------------------------------
\echo '== 7. Migration history (drizzle.__drizzle_migrations)'
-- The migrator compares only timestamps: it applies a migration if its
-- created_at is newer than the newest applied entry, and skips it otherwise
-- (risk R2). It needs CREATE on the database (section 2), USAGE and CREATE on
-- the "drizzle" schema, and SELECT and INSERT on the history table.
-- Names are looked up in pg_class, which needs no privilege on the schema.
-- \gset unsets variables for NULL values, hence the coalesce.
SELECT n.oid IS NOT NULL AS has_schema,
       c.oid IS NOT NULL AS has_history,
       coalesce(n.oid, 0) AS schema_oid,
       coalesce(c.oid, 0) AS history_oid
FROM (SELECT 1) one
LEFT JOIN pg_namespace n ON n.nspname = 'drizzle'
LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = '__drizzle_migrations' AND c.relkind = 'r' \gset
\if :has_history
  SELECT has_schema_privilege(:schema_oid::oid, 'USAGE') AS can_use_schema,
         has_schema_privilege(:schema_oid::oid, 'CREATE') AS can_create_in_schema,
         has_table_privilege(:history_oid::oid, 'SELECT') AS can_read_history,
         has_table_privilege(:history_oid::oid, 'INSERT') AS can_write_history,
         CASE WHEN has_schema_privilege(:schema_oid::oid, 'USAGE')
                   AND has_schema_privilege(:schema_oid::oid, 'CREATE')
                   AND has_table_privilege(:history_oid::oid, 'SELECT')
                   AND has_table_privilege(:history_oid::oid, 'INSERT')
              THEN 'OK' ELSE 'REVIEW: the migrator cannot use the history' END AS verdict;
  SELECT has_schema_privilege(:schema_oid::oid, 'USAGE')
         AND has_table_privilege(:history_oid::oid, 'SELECT') AS can_read_history \gset
  \if :can_read_history
    WITH expected(migration, created_at, hash) AS (
      VALUES
        ('0000_baseline', 1796682630143::bigint, '5c0e6c06c0cb52d1376a17fe9b8c16d47ec2880714ebe4dcd6c8826fdd814117'),
        ('0001_orders_integrity', 1796682746113::bigint, 'a9852e31b8f56ee9ff6ad2878ed36f5166fba19be6258b4249703896cfb5296c'),
        ('0002_marketdata_integrity', 1796682754668::bigint, '7e57ff240daab5327fdd250688bd599edf93927a5b6aa0532e3fe76329ac7059'),
        ('0003_orders_price_not_nan', 1796816140180::bigint, '00046ef3fb8a8c46d98bf3ab2b2aa31da8f67a24d5622b289b8168d6dae761b3'),
        ('0004_orders_userid_id_key', 1796823025566::bigint, 'f97c2c06fab4d5d668a4139a91a27557fddc8f5ccf93fb58c29d3db720c670bf'),
        ('0005_order_submissions', 1796823028768::bigint, '4ad590d80997a41b41ee26bed63c4d4c21a21799747a2587a73bf56b1f5dfc51')
    ),
    applied AS (
      SELECT id, hash, created_at FROM drizzle.__drizzle_migrations
    )
    SELECT coalesce(e.migration, '(not in this repository)') AS migration,
           a.id AS applied_id,
           CASE
             WHEN a.id IS NULL AND e.created_at <= (SELECT max(created_at) FROM applied)
               THEN 'SKIPPED: a newer entry is applied, the migrator would never run it'
             WHEN a.id IS NULL THEN 'PENDING'
             WHEN e.migration IS NULL THEN 'REVIEW: entry not in this repository'
             WHEN a.hash IS DISTINCT FROM e.hash THEN 'HASH DIFFERS'
             ELSE 'APPLIED'
           END AS verdict
    FROM expected e
    FULL JOIN applied a ON a.created_at = e.created_at
    ORDER BY coalesce(e.created_at, a.created_at), a.id;
  \else
    \echo 'REVIEW: a migration history exists but this role cannot read it.'
  \endif
  SELECT count(*) AS other_relations_in_drizzle_schema
  FROM pg_class c
  WHERE c.relnamespace = :schema_oid::oid AND c.oid <> :history_oid::oid
    AND c.relkind IN ('r', 'v', 'm', 'p', 'f');
\elif :has_schema
  \echo 'REVIEW: a "drizzle" schema exists without a migration history.'
\else
  \echo 'No migration history: every migration is PENDING (expected for a database built only from database.sql).'
\endif

-- ---------------------------------------------------------------------------
\echo '== 8. Sequences (read from pg_sequences, never advanced)'
WITH tables(table_name, max_id) AS (
  SELECT 'users', (SELECT max(id) FROM public.users)
  UNION ALL SELECT 'instruments', (SELECT max(id) FROM public.instruments)
  UNION ALL SELECT 'orders', (SELECT max(id) FROM public.orders)
  UNION ALL SELECT 'marketdata', (SELECT max(id) FROM public.marketdata)
),
sequences AS (
  SELECT t.table_name, t.max_id,
         to_regclass(pg_get_serial_sequence('public.' || t.table_name, 'id')) AS seq
  FROM tables t
)
SELECT s.table_name,
       s.seq IS NOT NULL AS owned_sequence,
       s.seq IS NOT NULL AND has_sequence_privilege(s.seq, 'SELECT') AS readable,
       s.seq IS NOT NULL AND has_sequence_privilege(s.seq, 'USAGE') AS usable_by_application,
       CASE
         WHEN s.seq IS NULL THEN 'MISSING'
         WHEN NOT has_sequence_privilege(s.seq, 'SELECT') THEN 'REVIEW: cannot read the sequence'
         WHEN NOT has_sequence_privilege(s.seq, 'USAGE') THEN 'REVIEW: the application cannot use it'
         WHEN coalesce(ps.last_value + ps.increment_by, ps.start_value) > coalesce(s.max_id, 0) THEN 'OK'
         ELSE 'BEHIND max(id): inserts would fail'
       END AS verdict
FROM sequences s
LEFT JOIN pg_class sc ON sc.oid = s.seq
LEFT JOIN pg_namespace sn ON sn.oid = sc.relnamespace
LEFT JOIN pg_sequences ps ON ps.schemaname = sn.nspname AND ps.sequencename = sc.relname
ORDER BY 1;

-- ---------------------------------------------------------------------------
\echo '== 9. Existing data against pending migrations (counts only)'
WITH o AS (
  SELECT count(*) FILTER (WHERE instrumentid IS NULL) AS instrumentid_null,
         count(*) FILTER (WHERE userid IS NULL) AS userid_null,
         count(*) FILTER (WHERE size IS NULL) AS size_null,
         count(*) FILTER (WHERE price IS NULL) AS price_null,
         count(*) FILTER (WHERE type IS NULL) AS type_null,
         count(*) FILTER (WHERE side IS NULL) AS side_null,
         count(*) FILTER (WHERE status IS NULL) AS status_null,
         count(*) FILTER (WHERE datetime IS NULL) AS datetime_null,
         count(*) FILTER (WHERE side NOT IN ('BUY', 'SELL', 'CASH_IN', 'CASH_OUT')) AS side_invalid,
         count(*) FILTER (WHERE type NOT IN ('MARKET', 'LIMIT')) AS type_invalid,
         count(*) FILTER (WHERE status NOT IN ('NEW', 'FILLED', 'REJECTED', 'CANCELLED')) AS status_invalid,
         count(*) FILTER (WHERE size <= 0) AS size_not_positive,
         count(*) FILTER (WHERE price <= 0) AS price_not_positive,
         -- NaN sorts above every number, so price <= 0 never counts it.
         count(*) FILTER (WHERE price = 'NaN') AS price_nan
  FROM public.orders
),
m AS (
  SELECT count(*) FILTER (WHERE instrumentid IS NULL) AS instrumentid_null,
         count(*) FILTER (WHERE date IS NULL) AS date_null,
         (SELECT count(*) FROM (
            SELECT 1 FROM public.marketdata
            WHERE instrumentid IS NOT NULL AND date IS NOT NULL
            GROUP BY instrumentid, date HAVING count(*) > 1) d) AS duplicate_instrument_dates
  FROM public.marketdata
)
SELECT c.check_name, c.migration, c.violations,
       CASE WHEN c.violations = 0 THEN 'OK' ELSE 'BLOCKS migration ' || c.migration END AS verdict
FROM o, m, LATERAL (VALUES
  ('orders.instrumentid IS NULL', '0001', o.instrumentid_null),
  ('orders.userid IS NULL', '0001', o.userid_null),
  ('orders.size IS NULL', '0001', o.size_null),
  ('orders.price IS NULL', '0001', o.price_null),
  ('orders.type IS NULL', '0001', o.type_null),
  ('orders.side IS NULL', '0001', o.side_null),
  ('orders.status IS NULL', '0001', o.status_null),
  ('orders.datetime IS NULL', '0001', o.datetime_null),
  ('orders.side not in BUY, SELL, CASH_IN, CASH_OUT', '0001', o.side_invalid),
  ('orders.type not in MARKET, LIMIT', '0001', o.type_invalid),
  ('orders.status not in NEW, FILLED, REJECTED, CANCELLED', '0001', o.status_invalid),
  ('orders.size <= 0', '0001', o.size_not_positive),
  ('orders.price <= 0', '0001', o.price_not_positive),
  ('orders.price is NaN', '0003', o.price_nan),
  ('marketdata.instrumentid IS NULL', '0002', m.instrumentid_null),
  ('marketdata.date IS NULL', '0002', m.date_null),
  ('marketdata duplicate (instrumentid, date)', '0002', m.duplicate_instrument_dates),
  -- 0004 cannot fail on data (id is already unique) and 0005 creates an empty
  -- table, but both fail if their objects already exist without the migration.
  ('orders_userid_id_key exists without migration 0004', '0004',
   CASE WHEN NOT :'applied_0004'::boolean AND EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'orders_userid_id_key'
            AND conrelid = 'public.orders'::regclass) THEN 1 ELSE 0 END::bigint),
  ('order_submissions exists without migration 0005', '0005',
   CASE WHEN NOT :'applied_0005'::boolean AND to_regclass('public.order_submissions') IS NOT NULL
        THEN 1 ELSE 0 END::bigint)
) c(check_name, migration, violations);

-- ---------------------------------------------------------------------------
\echo '== 10. Volume (row counts)'
SELECT 'users' AS table_name, count(*) AS row_count FROM public.users
UNION ALL SELECT 'instruments', count(*) FROM public.instruments
UNION ALL SELECT 'orders', count(*) FROM public.orders
UNION ALL SELECT 'marketdata', count(*) FROM public.marketdata;

SELECT to_regclass('public.order_submissions') IS NOT NULL AS has_order_submissions \gset
\if :has_order_submissions
  SELECT 'order_submissions' AS table_name, count(*) AS row_count FROM public.order_submissions;
\else
  \echo 'order_submissions: not created yet (migration 0005 pending).'
\endif

ROLLBACK;
\echo '== Done: read-only transaction rolled back.'
