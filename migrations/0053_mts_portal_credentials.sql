-- Credential values were removed from this file. They live only in the server environment
-- or in integration_settings.
update integration_settings
set subdomain = 'mts-portal',
    email = '',
    api_token = '',
    oauth_client_id = 'mtsportal',
    oauth_client_secret = '',
    oauth_scopes = 'read write',
    conversations_app_id = '6af379dcb61f6ac20d1e3df8',
    conversations_key_id = 'app_6af39b614c735f82a19f2d89',
    conversations_secret = '',
    last_status = 'connected',
    last_error = ''
where id = 1;
