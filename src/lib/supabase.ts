import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface PublicSupabaseConfig {
  supabaseUrl: string | null;
  supabaseAnonKey: string | null;
  configuredForBrowser: boolean;
}

let cachedConfig: PublicSupabaseConfig | null = null;
let cachedClient: SupabaseClient | null = null;
let pendingInit: Promise<SupabaseClient | null> | null = null;

function isTransientFetchError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err || '').toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed')
  );
}

const resilientSupabaseFetch: typeof fetch = async (input, init) => {
  try {
    return await fetch(input, init);
  } catch (err) {
    if (!isTransientFetchError(err)) {
      throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    return await fetch(input, init);
  }
};

export async function getPublicSupabaseConfig(): Promise<PublicSupabaseConfig> {
  const buildUrl = (import.meta.env.VITE_SUPABASE_URL || '').trim();
  const buildAnon = (import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();

  if (buildUrl && buildAnon) {
    cachedConfig = {
      supabaseUrl: buildUrl,
      supabaseAnonKey: buildAnon,
      configuredForBrowser: true,
    };
    return cachedConfig;
  }

  if (cachedConfig) return cachedConfig;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch('/api/auth/config', { credentials: 'same-origin' });
      if (res.ok) {
        const data = (await res.json()) as Partial<PublicSupabaseConfig>;
        cachedConfig = {
          supabaseUrl: data.supabaseUrl || buildUrl || null,
          supabaseAnonKey: data.supabaseAnonKey || buildAnon || null,
          configuredForBrowser: Boolean(
            (data.supabaseUrl || buildUrl) && (data.supabaseAnonKey || buildAnon)
          ),
        };
        return cachedConfig;
      }
      if (res.status < 500) {
        break;
      }
    } catch (err) {
      if (!isTransientFetchError(err)) {
        break;
      }
    }
    if (attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
    }
  }

  return {
    supabaseUrl: buildUrl || null,
    supabaseAnonKey: buildAnon || null,
    configuredForBrowser: false,
  };
}

export async function getSupabaseClient(): Promise<SupabaseClient | null> {
  if (cachedClient) return cachedClient;
  if (pendingInit) return pendingInit;

  pendingInit = (async () => {
    const cfg = await getPublicSupabaseConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
      return null;
    }
    cachedClient = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
      auth: {
        flowType: 'pkce',
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: true,
      },
      global: {
        fetch: resilientSupabaseFetch,
      },
    });
    return cachedClient;
  })().finally(() => {
    pendingInit = null;
  });

  return pendingInit;
}
