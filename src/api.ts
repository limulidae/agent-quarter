import type { OfficeState, Task } from '../shared/types';

const token = new URLSearchParams(location.search).get('token') ?? '';
const headers = (): Record<string, string> => ({
  'content-type': 'application/json',
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

export async function fetchState(): Promise<OfficeState> {
  const res = await fetch('/api/state', { headers: headers() });
  if (!res.ok) throw new Error(`state ${res.status}`);
  return (await res.json()) as OfficeState;
}

export async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${path} ${res.status}`);
  return data;
}

export async function patchJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, { method: 'PATCH', headers: headers(), body: JSON.stringify(body) });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${path} ${res.status}`);
  return data;
}

export type { Task };
