import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { config } from "./config";
import { ApiError } from "./contracts";

const STORAGE_KEY = "govhris.auth.session";
let client: SupabaseClient | undefined;
let blocked = false;

function publicKey(key: string) {
  if (key.startsWith("sb_publishable_")) return true;
  try {
    const payload = JSON.parse(atob(key.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return payload.role === "anon";
  } catch { return false; }
}

function authClient() {
  if (config.isPreview) throw new ApiError("PREVIEW_ONLY", "Preview accounts do not use hosted authentication.");
  if (!config.supabaseUrl || !config.supabaseAnonKey || !publicKey(config.supabaseAnonKey))
    throw new ApiError("MISCONFIGURED", "Production sign-in requires the Supabase URL and a publishable or legacy anon key.");
  if (!client) {
    const url = new URL(config.supabaseUrl);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))
      throw new ApiError("MISCONFIGURED", "Authentication requires HTTPS outside a loopback test.");
    // Per-tab storage; no second, manually persisted bearer-token copy.
    localStorage.removeItem("govhris.token");
    client = createClient(url.href, config.supabaseAnonKey, {
      auth: { storage: sessionStorage, storageKey: STORAGE_KEY, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
    });
  }
  return client;
}

export async function accessToken(): Promise<string | null> {
  if (blocked) return null;
  const { data, error } = await authClient().auth.getSession();
  if (error) throw new ApiError("SESSION_UNAVAILABLE", "Unable to restore the authentication session. Sign in again.");
  return data.session?.access_token ?? null;
}

export async function signIn(email: string, password: string) {
  blocked = false;
  const { data, error } = await authClient().auth.signInWithPassword({ email: email.trim(), password });
  if (error || !data.session) {
    blocked = true;
    throw new ApiError("SIGN_IN_FAILED", "Sign-in failed. Check your credentials or contact your administrator.");
  }
}

export async function clearSession() {
  blocked = true;
  try {
    if (client) await client.auth.signOut({ scope: "local" });
  } finally {
    sessionStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem("govhris.token");
  }
}
