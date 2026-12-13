CREATE TABLE memory_entry_versions (
  owner_id text NOT NULL REFERENCES identity_accounts(id) ON DELETE CASCADE,
  id text NOT NULL,
  revision integer NOT NULL CHECK(revision > 0),
  kind text NOT NULL CHECK(kind IN ('fact','preference','decision','workflow','summary','experience','skill')),
  content text CHECK(content IS NULL OR char_length(content) BETWEEN 1 AND 8000),
  source_session_id text,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  command_id text NOT NULL,
  command_digest text NOT NULL,
  PRIMARY KEY(owner_id,id,revision),
  UNIQUE(owner_id,command_id)
);
