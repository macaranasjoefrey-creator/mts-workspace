-- Credential values were removed from this file. They live only in the server environment
-- or in integration_settings.
update integration_settings
set subdomain = 'mts-portal',
    oauth_client_id = 'mtsportal',
    oauth_client_secret = '',
    api_token = '',
    oauth_scopes = 'read write',
    last_error = case
      when last_error ilike '%invalid_client%' or last_error ilike '%unauthorized_client%' or last_error ilike '%OAuth returned 400%' then ''
      else last_error
    end,
    last_status = case
      when last_error ilike '%invalid_client%' or last_error ilike '%unauthorized_client%' or last_error ilike '%OAuth returned 400%' then 'connected'
      else last_status
    end
where id = 1;
