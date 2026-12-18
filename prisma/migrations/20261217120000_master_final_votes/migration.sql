-- Votación de favorito para las finales del Master (un voto por socio y final).
-- Idempotente, como las demás migraciones del repo.

CREATE TABLE IF NOT EXISTS "master_final_votes" (
    "id" TEXT NOT NULL,
    "match_id" TEXT NOT NULL,
    "voter_id" TEXT NOT NULL,
    "voted_for_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "master_final_votes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "master_final_votes_match_id_voter_id_key" ON "master_final_votes"("match_id", "voter_id");
CREATE INDEX IF NOT EXISTS "master_final_votes_match_id_idx" ON "master_final_votes"("match_id");

DO $$ BEGIN
  ALTER TABLE "master_final_votes" ADD CONSTRAINT "master_final_votes_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "master_matches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "master_final_votes" ADD CONSTRAINT "master_final_votes_voter_id_fkey" FOREIGN KEY ("voter_id") REFERENCES "players"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
