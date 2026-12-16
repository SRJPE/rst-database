/**
 * Lab results for genetic samples, stored as the lab sent them.
 *
 * Every program's lab returns a different CSV layout (YBFMP's GEM Lab sends
 * FinalGeneticID/GeneticID1-4/Probability1-4/Greb1L/GSI/...; other labs send
 * other columns), so results live in one JSONB column keyed by the lab's own
 * header names instead of a fixed set of columns. The dashboard's CSV import
 * writes it; the dashboard shows whichever keys a program's samples have.
 * lab_results_columns keeps the lab's header order, which JSONB doesn't.
 *
 * Production has five lab columns that were added by hand and are in no
 * migration (genetic_ID, probability1, genetic_ID2, probability2,
 * genetic_method). Their values are copied into lab_results once, under the
 * GEM Lab header names, and the columns are left in place, marked deprecated.
 * Column names are looked up case-insensitively because the exact casing in
 * production ("genetic_ID" vs genetic_id) isn't recorded anywhere.
 *
 * Also adds updated_at so genetics PUTs can use the same stale-write (409)
 * check as trap visits and catch records.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.up = function (knex) {
  return knex.raw(`
    ALTER TABLE genetic_sampling_data
      ADD COLUMN IF NOT EXISTS lab_results JSONB NULL,
      ADD COLUMN IF NOT EXISTS lab_results_columns TEXT[] NULL,
      ADD COLUMN IF NOT EXISTS lab_results_imported_at TIMESTAMPTZ NULL,
      ADD COLUMN IF NOT EXISTS lab_results_source TEXT NULL,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP;

    UPDATE genetic_sampling_data SET updated_at = CURRENT_TIMESTAMP WHERE updated_at IS NULL;

    CREATE INDEX IF NOT EXISTS genetic_sampling_data_sample_id_idx
      ON genetic_sampling_data (sample_id);
    CREATE INDEX IF NOT EXISTS genetic_sampling_data_lab_results_idx
      ON genetic_sampling_data USING GIN (lab_results);

    DO $$
    DECLARE
      legacy RECORD;
      pairs TEXT := '';
      headers TEXT[] := '{}';
      col TEXT;
    BEGIN
      -- (actual column name, lab header name) for each hand-added column present
      FOR legacy IN
        SELECT c.column_name, m.header
        FROM information_schema.columns c
        JOIN (VALUES
          (1, 'genetic_id', 'FinalGeneticID'),
          (2, 'probability1', 'Probability1'),
          (3, 'genetic_id2', 'GeneticID2'),
          (4, 'probability2', 'Probability2'),
          (5, 'genetic_method', 'Genetic_Protocol_Assay')
        ) AS m(ord, lower_name, header) ON lower(c.column_name) = m.lower_name
        WHERE c.table_schema = current_schema()
          AND c.table_name = 'genetic_sampling_data'
        ORDER BY m.ord
      LOOP
        col := legacy.column_name;
        pairs := pairs || format('%L, %I, ', legacy.header, col);
        headers := headers || legacy.header;
        EXECUTE format(
          'COMMENT ON COLUMN genetic_sampling_data.%I IS %L',
          col,
          'Deprecated: lab results live in lab_results (key ' || legacy.header || ')'
        );
      END LOOP;

      IF pairs <> '' THEN
        EXECUTE format(
          'UPDATE genetic_sampling_data
             SET lab_results = NULLIF(jsonb_strip_nulls(jsonb_build_object(%s)), ''{}''::jsonb)
           WHERE lab_results IS NULL',
          left(pairs, length(pairs) - 2)
        );

        -- Header order for the dashboard's columns (JSONB doesn't keep key order).
        UPDATE genetic_sampling_data
           SET lab_results_columns = ARRAY(
             SELECT h FROM unnest(headers) WITH ORDINALITY AS t(h, i)
             WHERE lab_results ->> h IS NOT NULL ORDER BY i)
         WHERE lab_results IS NOT NULL AND lab_results_columns IS NULL;
      END IF;
    END
    $$;
  `)
}

/**
 * Leaves the hand-added legacy columns (and their values) untouched; only
 * removes what this migration added. Their deprecation comments are cleared.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.down = function (knex) {
  return knex.raw(`
    DO $$
    DECLARE
      col TEXT;
    BEGIN
      FOR col IN
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'genetic_sampling_data'
          AND lower(column_name) IN ('genetic_id', 'probability1', 'genetic_id2', 'probability2', 'genetic_method')
      LOOP
        EXECUTE format('COMMENT ON COLUMN genetic_sampling_data.%I IS NULL', col);
      END LOOP;
    END
    $$;

    DROP INDEX IF EXISTS genetic_sampling_data_lab_results_idx;
    DROP INDEX IF EXISTS genetic_sampling_data_sample_id_idx;

    ALTER TABLE genetic_sampling_data
      DROP COLUMN IF EXISTS updated_at,
      DROP COLUMN IF EXISTS lab_results_source,
      DROP COLUMN IF EXISTS lab_results_imported_at,
      DROP COLUMN IF EXISTS lab_results_columns,
      DROP COLUMN IF EXISTS lab_results;
  `)
}
