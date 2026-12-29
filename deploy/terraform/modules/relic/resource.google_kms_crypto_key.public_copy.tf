# The service holds the key of every public copy, wrapped under this one. The
# original relik's key never reaches the server.
resource "google_kms_key_ring" "relic" {
  project  = var.project_id
  name     = "relic"
  location = var.region
}

resource "google_kms_crypto_key" "public_copy" {
  name            = "public-copy"
  key_ring        = google_kms_key_ring.relic.id
  purpose         = "ENCRYPT_DECRYPT"
  rotation_period = "7776000s" # 90 days

  # Destroying this key makes every public copy unreadable for good.
  lifecycle {
    prevent_destroy = true
  }
}

# On this key only, never the project. The usercontent service runs as the same
# account and so inherits it; it is given no key name.
resource "google_kms_crypto_key_iam_member" "app_public_copy" {
  crypto_key_id = google_kms_crypto_key.public_copy.id
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = "serviceAccount:${google_service_account.app.email}"
}
