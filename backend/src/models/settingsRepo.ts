import { db, now } from '../database/client';

export const SETTING_DEFAULTS: Record<string, string> = {
  platform_name: 'Private Live',
  default_currency: 'INR',
  heartbeat_seconds: '5',
  presence_window_seconds: '20',
  allow_new_checkouts: 'true',
  emergency_shutdown: 'false',
  emergency_message: 'Broadcast temporarily unavailable.',
  max_events_per_page: '50',
};

export async function getSetting(key: string): Promise<string> {
  const result = await db.query<{ value: string }>('SELECT value FROM system_settings WHERE key = ? LIMIT 1', [key]);
  if (result.rows[0]) return String(result.rows[0].value);
  return SETTING_DEFAULTS[key] ?? '';
}

export async function getAllSettings(): Promise<Record<string, string>> {
  const result = await db.query<{ key: string; value: string }>('SELECT key, value FROM system_settings');
  const merged: Record<string, string> = { ...SETTING_DEFAULTS };
  for (const row of result.rows) merged[String(row.key)] = String(row.value);
  return merged;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await db.query('DELETE FROM system_settings WHERE key = ?', [key]);
  await db.query('INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)', [key, value, now()]);
}

export async function getBooleanSetting(key: string): Promise<boolean> {
  const value = (await getSetting(key)).toLowerCase();
  return value === 'true' || value === '1' || value === 'yes';
}

export async function getNumberSetting(key: string, fallback: number): Promise<number> {
  const parsed = Number.parseInt(await getSetting(key), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}
