-- Which services once had a key, for 问整本书 (router.rs, `first_profile_for_search`).
--
-- Search uses the reader's first service. One that never had a key is passed
-- over; one whose key was removed keeps its place, so that the books it
-- prepared do not go on to the next service unasked. A row in
-- `ai_embedding_capabilities` (device-local, no credential, never synced) is
-- what tells the two apart. An empty endpoint matches no lookup of a
-- service's last answer, and the next answer overwrites it.

-- Keys removed before this version. Only a service that had a key has a
-- measured answer or a model list (read only with a key; editing the service
-- clears the first, not the second), or could have made vectors with the
-- automatic model (OpenAI and compatible ones only). Where that is not certain the service keeps its place, and
-- the settings page says that its key is missing. Later on another service
-- may have made the vectors, so this never runs a second time.
INSERT OR IGNORE INTO ai_embedding_capabilities (profile_id, endpoint, model, available, reason, checked_at)
SELECT p.id, '', '', 0, 'key_removed', 0
FROM ai_profiles p
WHERE p.auth_mode = 'api_key' AND p.provider NOT IN ('ollama', 'lmstudio')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'ai_credentials_leave_a_mark')
  AND NOT EXISTS (SELECT 1 FROM ai_credentials c WHERE c.profile_id = p.id)
  AND (p.last_latency_ms IS NOT NULL
       OR EXISTS (SELECT 1 FROM ai_model_checks m
                  WHERE m.profile_id = p.id AND m.endpoint LIKE p.provider || ' %'
                    -- OpenAI itself always lists its models to a key: no list
                    -- there comes from signing in, which needs none.
                    AND NOT (m.outcome = 'unlisted' AND m.endpoint IN
                             ('openai https://api.openai.com', 'openai https://api.openai.com/v1')))
       OR (p.provider IN ('openai', 'custom')
           AND EXISTS (SELECT 1 FROM book_chunk_embeddings
                       WHERE model = 'text-embedding-3-small' AND dimensions = 1536)));

-- From now on: every removal, by the reader or arriving from another device.
CREATE TRIGGER IF NOT EXISTS ai_credentials_leave_a_mark AFTER DELETE ON ai_credentials BEGIN
    INSERT OR IGNORE INTO ai_embedding_capabilities (profile_id, endpoint, model, available, reason, checked_at)
    VALUES (OLD.profile_id, '', '', 0, 'key_removed', 0);
END;
