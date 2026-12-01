-- A Mii moveset is 4 digits in slot order (neutral, side, up, down) and every
-- digit must be 1-3: Ultimate gives each Mii special slot three choices. An
-- earlier version of the picker accepted 4 as a fourth option, so any stored
-- code containing one is invalid and can never be reproduced in-game.
--
-- Null the code out rather than touching the games themselves — the character
-- pick is still correct, and the player is asked for a fresh code the next time
-- they pick that Mii.
UPDATE "MatchGame"
SET "actorAMoveset" = NULL
WHERE "actorAMoveset" LIKE '%4%';

UPDATE "MatchGame"
SET "actorBMoveset" = NULL
WHERE "actorBMoveset" LIKE '%4%';
