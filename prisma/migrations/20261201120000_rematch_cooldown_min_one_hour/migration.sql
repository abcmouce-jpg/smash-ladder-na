-- Rematch cooldowns no longer offer "anytime": the shortest window is now 1
-- hour. Rewrite existing NULL ("anytime") rows to the new minimum so the
-- stored value matches what every reader now enforces. There is deliberately
-- no column default: a row created without this set keeps storing NULL, which
-- rematchCooldownAllows treats as the same 1-hour floor (the rematch setting
-- form also renders it as "Wait 1 hour"). The rematch button is unaffected —
-- it is the deliberate continuous-rematch path, where points compound down
-- instead (see src/lib/rematch-chain.ts).
UPDATE "User" SET "rematchCooldownHours" = 1 WHERE "rematchCooldownHours" IS NULL;
