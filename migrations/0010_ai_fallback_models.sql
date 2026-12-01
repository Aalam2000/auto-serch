-- Several models, tried in order when one is busy.
UPDATE settings
   SET value = json_set(json_remove(value, '$.model'), '$.models',
                        json('["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]'))
 WHERE key = 'ai';
