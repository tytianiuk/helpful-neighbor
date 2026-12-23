-- ADR_009: унікальність підтвердженого номера телефону
ALTER TABLE pii_profiles ADD COLUMN phone_hash VARCHAR(64);

CREATE UNIQUE INDEX uq_pii_profiles_verified_phone_hash
    ON pii_profiles(phone_hash)
    WHERE phone_verified = TRUE AND phone_hash IS NOT NULL;
