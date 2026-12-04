import { createClient } from '@supabase/supabase-js';
import type { Backend } from './backend';

export function createSupabaseBackend(url: string, anonKey: string): Backend {
  const client = createClient(url, anonKey, {
    auth: { persistSession: true, autoRefreshToken: true },
  });

  return {
    mode: 'supabase',
    async rpc(fn, args = {}) {
      const { data, error } = await client.rpc(fn, args);
      if (error) throw new Error(error.message);
      return data as any;
    },
    async currentUser() {
      const { data } = await client.auth.getSession();
      const u = data.session?.user;
      return u ? { id: u.id, email: u.email } : null;
    },
    async signIn(email, password) {
      const { error } = await client.auth.signInWithPassword({ email, password });
      if (error) throw new Error(error.message);
    },
    async signUp(email, password) {
      // Confirmation email links back to this app (add its URL under Supabase → Auth → URL Configuration).
      const { data, error } = await client.auth.signUp({
        email, password, options: { emailRedirectTo: window.location.href.split('#')[0] },
      });
      if (error) throw new Error(error.message);
      return data.session
        ? 'Login created. Ask the administrator to give you access.'
        : 'Check your email to confirm your login, then sign in.';
    },
    async signOut() {
      await client.auth.signOut();
    },
    async uploadFile(bucket, path, file) {
      const { error } = await client.storage.from(bucket).upload(path, file, { contentType: file.type, upsert: false, cacheControl: '3600' });
      if (error) throw new Error(error.message);
    },
    async moveFile(bucket, from, to) {
      const { error } = await client.storage.from(bucket).move(from, to);
      if (error) throw new Error(error.message);
    },
    async invoke(fn, body) {
      const { data, error } = await client.functions.invoke(fn, { body: body as Record<string, unknown> });
      if (error) {
        // the function's own message (e.g. "not allowed") is in the response body
        let msg = error.message;
        try { const j = await (error as any).context?.json?.(); if (j?.error) msg = j.error; } catch { /* keep the generic message */ }
        throw new Error(msg);
      }
      return data as any;
    },
    async removeFiles(bucket, paths) {
      const { error } = await client.storage.from(bucket).remove(paths);
      if (error) throw new Error(error.message);
    },
  };
}
