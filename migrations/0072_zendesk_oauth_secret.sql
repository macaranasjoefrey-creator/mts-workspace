-- Credential values were removed from this file. They live only in the server environment
-- or in integration_settings.
update integration_settings
set oauth_client_id = 'mts-portal',
    oauth_client_secret = '',
    oauth_scopes = 'read write',
    subdomain = 'mts-portal',
    last_status = 'saved',
    last_error = ''
where id = 1;
