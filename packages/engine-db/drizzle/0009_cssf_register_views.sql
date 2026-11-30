-- 0009 CSSF register replica: read models over what the CSSF source already stores (no table changes).
--   The engine copies the CSSF eDesk register every day (job cssf_census 10:30: every entity type, exact totals,
--   entities no longer listed are marked "gone"; job cssf_fetch: details + licence lines, refreshed every 7 days).
--   Raw data: staging.source_records (source 'cssf', latest facts in `released`), clean.licences (lines with
--   first/last seen and end date: never deleted), core.changes (events), ops.census_snapshots (daily totals).
--   * mart.cssf_register  — one row per CSSF entity, as listed today or when it left the list.
--   * mart.cssf_licences  — every licence / status / service / compartment line, current and ended.
--   * mart.cssf_movements — who entered / left the list, licences gained / lost, renames, type changes…
--     Events of the first full copy (the static baseline, up to ops.settings 'cssf_baseline'.until) are flagged
--     baseline = true so "movements" can show only real changes.
-- Rollback: DROP VIEW mart.cssf_movements, mart.cssf_licences, mart.cssf_register; DELETE FROM ops.settings WHERE key = 'cssf_baseline';

INSERT INTO ops.settings (key, value, updated_by)
VALUES ('cssf_baseline', '{"until": "2026-11-28T00:00:00Z", "note": "first full copy of the CSSF register (2026-11-21 → 2026-11-27)"}', 'migration:0009')
ON CONFLICT (key) DO NOTHING;
--> statement-breakpoint

CREATE OR REPLACE VIEW mart.cssf_register AS
SELECT r.id AS source_record_id,
       r.external_id AS cssf_id,
       r.released->'facts'->>'cssfCode' AS cssf_code,
       coalesce(r.released->'facts'->>'name', c.canonical_name) AS name,
       r.scope AS entity_type,
       r.released->'facts'->>'cssfTypeLabel' AS entity_type_label,
       r.released->'facts'->>'cssfGroup' AS cssf_group,
       r.released->'facts'->>'cssfSubGroup' AS cssf_subgroup,
       (r.state = 'found') AS listed,
       coalesce((r.released->'facts'->>'cssfActive')::boolean, false) AND r.state = 'found' AS active,
       (r.released->'facts'->>'cssfValidFrom')::date AS valid_from,
       (r.released->'facts'->>'cssfValidTo')::date AS valid_to,
       (r.released->'facts'->>'cssfAuthorisationDate')::date AS authorised_on,
       r.released->'facts'->>'lei' AS lei,
       r.released->'facts'->'address'->>'raw' AS address,
       coalesce(r.released->'facts'->'address'->>'country', 'LU') AS country,
       coalesce((r.released->'facts'->>'cssfBranch')::boolean, false) AS branch,
       coalesce((r.released->'facts'->>'cssfAgent')::boolean, false) AS agent,
       r.company_id, c.canonical_name AS company, c.rcs_number, c.registry_status,
       (SELECT array_agg(coalesce(l.label, l.code) ORDER BY l.kind, l.code) FROM clean.licences l
         WHERE l.source_record_id = r.id AND l.end_date IS NULL AND l.kind NOT IN ('compartment', 'other_detail')) AS licences,
       (SELECT count(*) FROM clean.licences l WHERE l.source_record_id = r.id AND l.end_date IS NULL AND l.kind = 'compartment')::int AS compartments,
       r.first_seen_at, r.last_seen_at,
       CASE WHEN r.state = 'gone' THEN r.last_changed_at END AS left_at
FROM staging.source_records r
LEFT JOIN core.companies c ON c.id = r.company_id
WHERE r.source = 'cssf' AND r.state IN ('found', 'gone');
--> statement-breakpoint

CREATE OR REPLACE VIEW mart.cssf_licences AS
SELECT l.id, r.external_id AS cssf_id, r.released->'facts'->>'cssfCode' AS cssf_code, r.released->'facts'->>'name' AS name,
       r.scope AS entity_type, r.company_id, (r.state = 'found') AS entity_listed,
       l.kind, l.detail_type, l.code, coalesce(l.label, l.code) AS label, l.lei,
       l.start_date, l.end_date, (l.end_date IS NULL AND r.state = 'found') AS current,
       l.first_seen_at, l.last_seen_at
FROM clean.licences l
JOIN staging.source_records r ON r.id = l.source_record_id AND r.source = 'cssf';
--> statement-breakpoint

CREATE OR REPLACE VIEW mart.cssf_movements AS
WITH b AS (SELECT coalesce((SELECT (value->>'until')::timestamptz FROM ops.settings WHERE key = 'cssf_baseline'), '-infinity'::timestamptz) AS until)
SELECT ch.id, ch.detected_at, (ch.detected_at < b.until) AS baseline,
       CASE
         WHEN ch.kind = 'new_record' THEN 'entered'
         WHEN ch.kind = 'record_gone' THEN 'left'
         WHEN ch.kind = 'authorisation_added' THEN CASE WHEN coalesce(ch.new_value->>'kind', '') = 'compartment' THEN 'compartment_added' ELSE 'licence_gained' END
         WHEN ch.kind = 'authorisation_ended' THEN CASE WHEN coalesce(ch.old_value->>'kind', ch.new_value->>'kind', '') = 'compartment' THEN 'compartment_closed' ELSE 'licence_lost' END
         WHEN ch.kind = 'name_change' THEN 'renamed'
         WHEN ch.kind = 'address_change' THEN 'moved'
         WHEN ch.attribute = 'cssfActive' THEN CASE WHEN ch.new_value = 'true'::jsonb THEN 'reactivated' ELSE 'deactivated' END
         WHEN ch.attribute IN ('cssfType', 'cssfTypeLabel') THEN 'type_changed'
         WHEN ch.attribute = 'cssfValidTo' THEN 'end_date_set'
         ELSE 'other_change'
       END AS movement,
       r.external_id AS cssf_id, r.released->'facts'->>'cssfCode' AS cssf_code,
       coalesce(r.released->'facts'->>'name', c.canonical_name) AS name, r.scope AS entity_type,
       r.company_id, ch.kind AS change_kind, ch.attribute,
       coalesce(ch.new_value->>'label', ch.old_value->>'label', ch.new_value->>'code', ch.old_value->>'code') AS licence,
       ch.old_value, ch.new_value
FROM core.changes ch
JOIN staging.source_records r ON r.id = ch.source_record_id AND r.source = 'cssf'
LEFT JOIN core.companies c ON c.id = r.company_id
CROSS JOIN b
WHERE ch.source = 'cssf'
  AND ch.kind IN ('new_record', 'record_gone', 'authorisation_added', 'authorisation_ended', 'name_change', 'address_change', 'status_change', 'attribute_changed')
  AND coalesce(ch.attribute, '') NOT IN ('cssfTypeLabel');
