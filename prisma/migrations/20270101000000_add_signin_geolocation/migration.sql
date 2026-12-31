-- Where the player actually signed in from, recorded on every sign-in.
-- Separate from User.region, which the player declares and which geo only
-- ever pre-filled once at account creation. Both nullable with no default:
-- every existing row starts empty and fills in on that account's next
-- sign-in, so this adds two nullable columns and rewrites nothing.
ALTER TABLE "User" ADD COLUMN "lastGeoCountry" TEXT;
ALTER TABLE "User" ADD COLUMN "lastGeoRegion" TEXT;
