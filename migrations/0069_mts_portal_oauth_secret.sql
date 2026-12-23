-- Credential values were removed from this file. They live only in the server environment
-- or in integration_settings.
update integration_settings
set oauth_client_id = 'mts-portal',
    oauth_client_secret = '',
    oauth_scopes = 'read write',
    subdomain = 'mts-portal'
where id = 1
  and (
    oauth_client_id = 'mts-portal'
    or oauth_client_secret = ''
    or coalesce(oauth_client_secret, '') = ''
  );
