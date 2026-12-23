-- Credential values were removed from this file. They live only in the server environment
-- or in integration_settings.
update integration_settings
set oauth_client_id = 'manage_tech_service',
    oauth_client_secret = '',
    oauth_scopes = 'read write',
    subdomain = 'mts-portal'
where id = 1;
