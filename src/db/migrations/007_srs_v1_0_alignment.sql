-- 007_srs_v1_0_alignment.sql — SRS v1.0 alignment (A.2.5.6, A.2.5.9, AC-005, AC-016)
--
-- 001–006 stay untouched. This migration only tightens three constraints
-- that the SRS already requires; it never rewrites academic rows.
--
-- Preflight: stop with explicit counts when legacy rows would violate either
-- new rule. The operator can then decide whether to correct data before
-- rerunning the migration. No automatic data correction is performed here.

DO $$
DECLARE
    blank_submissions bigint;
    link_with_mime bigint;
BEGIN
    SELECT count(*) INTO blank_submissions
    FROM submissions
    WHERE char_length(btrim(answer_text)) NOT BETWEEN 1 AND 10000;

    SELECT count(*) INTO link_with_mime
    FROM materials
    WHERE kind = 'LINK' AND mime IS NOT NULL;

    IF blank_submissions > 0 OR link_with_mime > 0 THEN
        RAISE EXCEPTION
            'SRS_ALIGNMENT_DATA_VIOLATION: submissions_blank=%, link_with_mime=%',
            blank_submissions, link_with_mime;
    END IF;
END;
$$;

-- A.2.5.9 / AC-016: answer_text must contain 1–10.000 characters after btrim.
ALTER TABLE submissions DROP CONSTRAINT ck_submission_length;
ALTER TABLE submissions ADD CONSTRAINT ck_submission_length CHECK (
    char_length(btrim(answer_text)) BETWEEN 1 AND 10000
);

-- A.2.5.9 / AC-016: submitted_at is immutable after insert.
CREATE OR REPLACE FUNCTION enforce_submission_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'SUBMISSION_IMMUTABLE';
    END IF;
    IF NEW.answer_text IS DISTINCT FROM OLD.answer_text
       OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
       OR NEW.case_study_id IS DISTINCT FROM OLD.case_study_id
       OR NEW.student_id IS DISTINCT FROM OLD.student_id THEN
        RAISE EXCEPTION 'SUBMISSION_IMMUTABLE';
    END IF;
    RETURN NEW;
END;
$$;

-- A.2.5.6 / AC-005: LINK materials must not carry a MIME.
ALTER TABLE materials DROP CONSTRAINT ck_material_shape;
ALTER TABLE materials ADD CONSTRAINT ck_material_shape CHECK (
    (kind = 'FILE'
        AND object_key IS NOT NULL
        AND mime IS NOT NULL
        AND url IS NULL
        AND size_bytes BETWEEN 1 AND 104857600)
    OR
    (kind = 'LINK'
        AND url IS NOT NULL
        AND url ~ '^https://'
        AND object_key IS NULL
        AND mime IS NULL
        AND size_bytes IS NULL)
);
