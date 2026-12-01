/**
 * Google Drive backups: a company connects its Google account once, and every night Nexus saves a full copy of the
 * company's data (the same JSON as Settings › Download data) into a "Nexus Ledger backups" folder in their Drive.
 *
 * It asks only for the drive.file permission, which lets Nexus see the files Nexus itself created, nothing else in
 * the Drive. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (a Google Cloud OAuth client of type "Web application" with
 * the redirect URI <APP_URL>/api/apps/google/callback). See KEYS.md.
 */
import crypto from 'crypto';
import { servicePool } from '../db';
import { seal, unseal, jwtSecret } from '../utils/auth';
import { buildCompanyData } from '../controllers/exportController';

const AUTH = () => process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = () => process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const API = () => (process.env.GOOGLE_API_BASE || 'https://www.googleapis.com').replace(/\/$/, '');
export const googleConfigured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const redirectUri = () => `${(process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '')}/api/apps/google/callback`;
const SCOPE = 'openid email https://www.googleapis.com/auth/drive.file';

/** The state parameter carries who started the connection, signed so it cannot be forged, and expires in 15 minutes. */
function signState(orgId: string, userId: string) { const body = Buffer.from(JSON.stringify({ o: orgId, u: userId, e: Date.now() + 15 * 60_000 })).toString('base64url'); return `${body}.${crypto.createHmac('sha256', jwtSecret()).update(body).digest('base64url')}`; }
export function readState(state: string) {
  const [body, sig] = String(state || '').split('.'); if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', jwtSecret()).update(body).digest('base64url'); if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  const s = JSON.parse(Buffer.from(body, 'base64url').toString()); return s.e > Date.now() ? { orgId: s.o as string, userId: s.u as string } : null;
}
export function authUrl(orgId: string, userId: string) {
  const q = new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID!, redirect_uri: redirectUri(), response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state: signState(orgId, userId) });
  return `${AUTH()}?${q}`;
}
async function token(params: Record<string, string>) {
  const r = await fetch(TOKEN(), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID!, client_secret: process.env.GOOGLE_CLIENT_SECRET!, ...params }), signal: AbortSignal.timeout(10000) });
  const j: any = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error_description || j.error || `Google answered ${r.status}`); return j;
}
/** Finishes the connection after Google sends the person back with a code. */
export async function finishConnect(code: string, orgId: string, userId: string) {
  const t = await token({ code, grant_type: 'authorization_code', redirect_uri: redirectUri() });
  if (!t.refresh_token) throw new Error('Google did not return a long-lived permission. Remove Nexus under your Google account’s third-party access and connect again.');
  let email: string | null = null; try { email = JSON.parse(Buffer.from(String(t.id_token).split('.')[1], 'base64url').toString()).email || null; } catch {}
  await servicePool.query(`INSERT INTO google_connections (organization_id, email, refresh_token_sealed, connected_by) VALUES ($1,$2,$3,$4)
      ON CONFLICT (organization_id) DO UPDATE SET email=EXCLUDED.email, refresh_token_sealed=EXCLUDED.refresh_token_sealed, connected_by=EXCLUDED.connected_by, connected_at=now(), last_error=NULL`, [orgId, email, seal(t.refresh_token), userId]);
  return email;
}
async function api(path: string, accessToken: string, init: RequestInit = {}) {
  const r = await fetch(`${API()}${path}`, { ...init, headers: { Authorization: `Bearer ${accessToken}`, ...(init.headers || {}) }, signal: AbortSignal.timeout(30000) });
  const j: any = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error?.message || `Google Drive answered ${r.status}`); return j;
}
/** Saves today's backup to the company's Drive. */
export async function backupNow(orgId: string) {
  const g = (await servicePool.query('SELECT * FROM google_connections WHERE organization_id=$1', [orgId])).rows[0]; if (!g) throw new Error('Google Drive is not connected');
  try {
    const { access_token } = await token({ refresh_token: unseal(g.refresh_token_sealed), grant_type: 'refresh_token' });
    const org = (await servicePool.query('SELECT name FROM organizations WHERE id=$1', [orgId])).rows[0];
    let folder = g.folder_id;
    if (folder) { try { const f = await api(`/drive/v3/files/${folder}?fields=id,trashed`, access_token); if (f.trashed) folder = null; } catch { folder = null; } }
    if (!folder) folder = (await api('/drive/v3/files?fields=id', access_token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: `Nexus Ledger backups – ${org.name}`, mimeType: 'application/vnd.google-apps.folder' }) })).id;
    const data = await servicePool.tx((c) => buildCompanyData(c, orgId), orgId);
    const name = `${org.name} ${new Date().toISOString().slice(0, 10)}.json`.replace(/[\\/:*?"<>|]/g, '-'), boundary = `nexus${crypto.randomBytes(8).toString('hex')}`;
    const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [folder], mimeType: 'application/json' })}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(data)}\r\n--${boundary}--`;
    const file = await api('/upload/drive/v3/files?uploadType=multipart&fields=id,name', access_token, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
    await servicePool.query('UPDATE google_connections SET folder_id=$2, last_backup_at=now(), last_backup_file=$3, last_error=NULL WHERE organization_id=$1', [orgId, folder, file.name]);
    return { file: file.name as string };
  } catch (e: any) { await servicePool.query('UPDATE google_connections SET last_error=$2 WHERE organization_id=$1', [orgId, String(e.message).slice(0, 300)]); throw e; }
}
