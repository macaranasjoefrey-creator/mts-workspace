-- Credential values were removed from this file. They live only in the server environment
-- or in integration_settings.
update integration_settings
set conversations_app_id = '6af379dcb61f6ac20d1e3df8',
    conversations_key_id = 'app_6af39b614c735f82a19f2d89',
    conversations_secret = '',
    last_error = case when last_error ilike '%invalid_auth%' or last_error ilike '%kid%' then '' else last_error end,
    last_status = case when last_error ilike '%invalid_auth%' or last_error ilike '%kid%' then 'connected' else last_status end
where id = 1;
