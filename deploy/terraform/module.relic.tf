module "relic" {
  source = "./modules/relic"

  project_id  = var.project_id
  region      = var.region
  image       = var.image
  bucket_name = local.bucket_name

  service_name                   = local.service_name
  usercontent_name               = local.usercontent_name
  service_url                    = local.service_url
  usercontent_url                = local.usercontent_url
  usercontent_trusted_proxy_hops = 1

  soft_delete_retention_days = var.soft_delete_retention_days
  kill_switch_engaged        = var.kill_switch_engaged
  operator_tokens            = var.operator_tokens
  mail_from                  = var.mail_from
  mint_limit_exempt_emails   = var.mint_limit_exempt_emails
  public_copies              = var.public_copies
  sharing_links              = var.sharing_links
  link_publish               = var.link_publish
  authorized_browsers        = var.authorized_browsers

  depends_on = [google_project_service.relic]
}
