import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { getSupabaseClient } from '../lib/supabase';
import type { AuthUser, FarmerProfile } from '../types';

export interface RegisterResult {
  message?: string;
}

interface AuthContextValue {
  user: AuthUser | null;
  profile: FarmerProfile | null;
  token: string | null;
  loading: boolean;
  loginWithGoogle: (redirectTo?: string) => Promise<void>;
  loginWithEmail: (email: string, password: string) => Promise<void>;
  registerWithEmail: (payload: {
    fullName: string;
    email: string;
    mobileNumber: string;
    password: string;
    confirmPassword: string;
  }) => Promise<RegisterResult>;
  requestPasswordReset: (email: string) => Promise<string>;
  updatePassword: (newPassword: string) => Promise<void>;
  syncSupabaseSession: (accessToken: string, refreshToken?: string | null) => Promise<AuthUser | null>;
  logout: () => Promise<void>;
  refreshProfile: () => Promise<void>;
  setProfileState: (profile: FarmerProfile | null) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function getSafeRedirect(raw?: string | null): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//')) {
    return '/dashboard';
  }
  return raw;
}

function sanitizeApiErrorText(rawText: string, status: number, fallback: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return fallback;
  if (/^<!doctype\s+html|^<html[\s>]|<\/html>/i.test(trimmed) || /<[a-z][\s\S]*>/i.test(trimmed)) {
    if (status === 403) {
      return 'Authentication request could not be processed (HTTP 403). Please try again.';
    }
    if (status === 429) {
      return 'Too many requests. Please wait a moment and try again.';
    }
    return fallback;
  }
  return trimmed;
}

function formatSupabaseAuthError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err || '');
  const lower = msg.toLowerCase();
  if (lower.includes('provider is not enabled')) {
    return 'Google OAuth provider is not enabled yet in Supabase Authentication settings.';
  }
  if (lower.includes('redirect') && lower.includes('not allowed')) {
    return 'This app callback URL (/auth/callback) must be added to Supabase Auth Redirect URLs.';
  }
  if (lower.includes('network') || lower.includes('fetch')) {
    return 'Network error while connecting to Supabase Authentication. Please check your connection.';
  }
  return msg || 'Google Sign-In failed.';
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [profile, setProfile] = useState<FarmerProfile | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const userRef = useRef<AuthUser | null>(null);
  userRef.current = user;
  const lastSyncedTokenRef = useRef<string | null>(null);
  const inFlightSyncRef = useRef<{ token: string; promise: Promise<AuthUser | null> } | null>(null);

  const isTransientNetworkError = useCallback((err: unknown): boolean => {
    if (err instanceof TypeError) return true;
    const msg = err instanceof Error ? err.message.toLowerCase() : String(err || '').toLowerCase();
    return (
      msg.includes('failed to fetch') ||
      msg.includes('networkerror') ||
      msg.includes('network request failed') ||
      msg.includes('load failed') ||
      msg.includes('aborted')
    );
  }, []);

  const fetchAuthWithRetry = useCallback(
    async (
      input: RequestInfo | URL,
      init?: RequestInit,
      maxRetries = 2
    ): Promise<Response> => {
      const method = (init?.method || 'GET').toUpperCase();
      const isSafeRead = method === 'GET' || method === 'HEAD';
      let lastErr: unknown;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const res = await fetch(input, init);
          if (isSafeRead && res.status >= 502 && res.status <= 504 && attempt < maxRetries) {
            await new Promise((r) => window.setTimeout(r, 400 * (attempt + 1)));
            continue;
          }
          return res;
        } catch (err) {
          lastErr = err;
          if (isTransientNetworkError(err) && attempt < maxRetries) {
            await new Promise((r) => window.setTimeout(r, 400 * (attempt + 1)));
            continue;
          }
          break;
        }
      }

      if (isTransientNetworkError(lastErr)) {
        throw new Error(
          'Unable to reach authentication server. Please check your connection and try again.'
        );
      }
      throw lastErr instanceof Error
        ? lastErr
        : new Error('Authentication request failed. Please try again.');
    },
    [isTransientNetworkError]
  );

  const syncWithBackend = useCallback(
    async (authToken: string) => {
      const res = await fetchAuthWithRetry(
        '/api/profile',
        {
          headers: { Authorization: `Bearer ${authToken}` },
          credentials: 'same-origin',
        },
        2
      );
      if (!res.ok) {
        throw new Error('Session invalid');
      }
      const data = await res.json();
      lastSyncedTokenRef.current = authToken;
      setUser(data.user);
      setProfile(data.profile ?? null);
    },
    [fetchAuthWithRetry]
  );

  const syncSupabaseSession = useCallback(
    async (accessToken: string, refreshToken?: string | null): Promise<AuthUser | null> => {
      if (inFlightSyncRef.current && inFlightSyncRef.current.token === accessToken) {
        return inFlightSyncRef.current.promise;
      }

      const task = (async (): Promise<AuthUser | null> => {
        const retryDelaysMs = [350, 1000];
        let lastErr: unknown = null;

        for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
          try {
            const res = await fetch('/api/auth/sync', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Requested-With': 'XMLHttpRequest',
                Authorization: `Bearer ${accessToken}`,
              },
              credentials: 'same-origin',
              body: JSON.stringify(refreshToken ? { refreshToken } : {}),
            });
            if (!res.ok) {
              const err = await res.json().catch(() => ({}));
              throw new Error(err.error || 'Failed to synchronize authenticated session.');
            }
            const data = await res.json();
            lastSyncedTokenRef.current = accessToken;
            setToken(accessToken);
            setUser(data.user ?? null);
            setProfile(data.profile ?? null);
            return data.user ?? null;
          } catch (err) {
            lastErr = err;
            if (!isTransientNetworkError(err) || attempt === retryDelaysMs.length) {
              throw err;
            }
            await new Promise((resolve) => window.setTimeout(resolve, retryDelaysMs[attempt]));
          }
        }

        throw lastErr instanceof Error
          ? lastErr
          : new Error('Failed to synchronize authenticated session.');
      })();

      inFlightSyncRef.current = { token: accessToken, promise: task };
      try {
        return await task;
      } finally {
        if (inFlightSyncRef.current?.promise === task) {
          inFlightSyncRef.current = null;
        }
      }
    },
    []
  );

  const restoreCookieSession = useCallback(async (): Promise<boolean> => {
    try {
      const res = await fetchAuthWithRetry(
        '/api/auth/session',
        {
          headers: { 'X-Requested-With': 'XMLHttpRequest' },
          credentials: 'same-origin',
        },
        1
      );
      if (!res.ok) {
        return false;
      }
      const data = await res.json();
      if (data.token) {
        lastSyncedTokenRef.current = data.token;
      }
      setToken(data.token ?? null);
      setUser(data.user ?? null);
      setProfile(data.profile ?? null);

      if (data.token && data.refreshToken) {
        const sb = await getSupabaseClient();
        if (sb) {
          await sb.auth
            .setSession({
              access_token: data.token,
              refresh_token: data.refreshToken,
            })
            .catch(() => {});
        }
      }
      return Boolean(data.user);
    } catch {
      return false;
    }
  }, [fetchAuthWithRetry]);

  useEffect(() => {
    let active = true;
    let subscription: { unsubscribe: () => void } | null = null;

    (async () => {
      try {
        const sb = await getSupabaseClient();
        if (sb && active) {
          let sessionAccessToken: string | undefined;
          let sessionRefreshToken: string | undefined;
          try {
            const { data: sessionData } = await sb.auth.getSession();
            sessionAccessToken = sessionData.session?.access_token;
            sessionRefreshToken = sessionData.session?.refresh_token;
          } catch (sessionErr) {
            console.warn('Supabase getSession transient error:', sessionErr);
          }

          if (sessionAccessToken && active) {
            await syncSupabaseSession(sessionAccessToken, sessionRefreshToken).catch(async () => {
              const restored = await restoreCookieSession();
              if (!restored && active) {
                lastSyncedTokenRef.current = null;
                setToken(null);
                setUser(null);
                setProfile(null);
              }
            });
          } else if (active) {
            const restored = await restoreCookieSession();
            if (!restored && active) {
              lastSyncedTokenRef.current = null;
              setToken(null);
              setUser(null);
              setProfile(null);
            }
          }

          const { data: listener } = sb.auth.onAuthStateChange(async (event, session) => {
            if (!active) return;
            if (event === 'SIGNED_OUT') {
              lastSyncedTokenRef.current = null;
              setToken(null);
              setUser(null);
              setProfile(null);
              return;
            }
            if (
              (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') &&
              session?.access_token
            ) {
              if (lastSyncedTokenRef.current === session.access_token && userRef.current) {
                return;
              }
              await syncSupabaseSession(session.access_token, session.refresh_token).catch(
                (err) => {
                  if (isTransientNetworkError(err)) {
                    // Keep the refreshed token locally so subsequent API calls continue seamlessly
                    // once the browser tab/network resumes without throwing a false runtime error.
                    setToken(session.access_token);
                    console.warn('Supabase auth state sync deferred due to transient network error.');
                    return;
                  }
                  console.error('Supabase auth state sync error:', err);
                }
              );
            }
          });
          subscription = listener.subscription;
        } else if (active) {
          const restored = await restoreCookieSession();
          if (!restored && active) {
            setToken(null);
            setUser(null);
            setProfile(null);
          }
        }
      } catch (err) {
        if (isTransientNetworkError(err)) {
          console.warn('Auth initialization paused due to transient network error.');
        } else {
          console.error('Auth initialization error:', err);
        }
        if (active) {
          setToken(null);
          setUser(null);
          setProfile(null);
        }
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
      subscription?.unsubscribe();
    };
  }, [isTransientNetworkError, restoreCookieSession, syncSupabaseSession]);

  const loginWithGoogle = async (redirectTo?: string) => {
    const safeNext = getSafeRedirect(redirectTo);
    try {
      sessionStorage.setItem('km_oauth_next', safeNext);
    } catch {
      // Ignore storage restriction
    }

    const inIframe = (() => {
      try {
        return window.self !== window.top;
      } catch {
        return true;
      }
    })();

    // Inside embedded iframes (like AI Studio Preview), Google OAuth blocks iframe navigation with 403.
    // Open the OAuth flow in a top-level popup synchronously on click and exchange the PKCE code here.
    let popup: Window | null = null;
    if (inIframe) {
      popup = window.open(
        'about:blank',
        'supabase_google_oauth',
        'width=520,height=680,menubar=no,toolbar=no,status=no'
      );
      if (!popup) {
        throw new Error(
          'Sign-in popup was blocked by your browser. Please allow popups for this site or open this app in a new browser tab to use Google Sign-In.'
        );
      }
    }

    try {
      const sb = await getSupabaseClient();
      if (!sb) {
        popup?.close();
        throw new Error(
          'Google Sign-In requires VITE_SUPABASE_ANON_KEY (or SUPABASE_ANON_KEY) and Google OAuth configured in Supabase Authentication settings.'
        );
      }

      const callbackUrl = `${window.location.origin}/auth/callback`;

      if (!inIframe) {
        const { error } = await sb.auth.signInWithOAuth({
          provider: 'google',
          options: {
            redirectTo: callbackUrl,
            queryParams: {
              prompt: 'select_account',
            },
          },
        });
        if (error) {
          throw error;
        }
        return;
      }

      const { data, error } = await sb.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: callbackUrl,
          skipBrowserRedirect: true,
          queryParams: {
            prompt: 'select_account',
          },
        },
      });

      if (error || !data?.url || !/^https?:\/\//i.test(data.url)) {
        popup?.close();
        throw error || new Error('Failed to start Google Sign-In.');
      }

      popup!.location.href = data.url;

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let closedTimer: number | null = null;

        const cleanup = () => {
          window.removeEventListener('message', onMessage);
          window.clearInterval(pollInterval);
          if (closedTimer !== null) {
            window.clearTimeout(closedTimer);
          }
        };

        const onMessage = async (event: MessageEvent) => {
          if (event.origin !== window.location.origin) return;
          const payload = event.data as {
            type?: string;
            code?: string | null;
            accessToken?: string | null;
            refreshToken?: string | null;
            error?: string | null;
          } | null;
          if (!payload || payload.type !== 'SUPABASE_OAUTH_CALLBACK') return;

          if (settled) return;
          settled = true;
          cleanup();
          try {
            popup?.close();
          } catch {
            // Ignore close errors
          }

          try {
            if (payload.error) {
              throw new Error(payload.error);
            }
            if (payload.code) {
              const { data: exchangeData, error: exchangeErr } =
                await sb.auth.exchangeCodeForSession(payload.code);
              if (exchangeErr || !exchangeData.session?.access_token) {
                throw exchangeErr || new Error('Unable to complete Google Sign-In session.');
              }
              await syncSupabaseSession(
                exchangeData.session.access_token,
                exchangeData.session.refresh_token
              );
            } else if (payload.accessToken) {
              const { data: setData, error: setErr } = await sb.auth.setSession({
                access_token: payload.accessToken,
                refresh_token: payload.refreshToken || '',
              });
              if (setErr || !setData.session?.access_token) {
                throw setErr || new Error('Unable to restore Google Sign-In session.');
              }
              await syncSupabaseSession(
                setData.session.access_token,
                setData.session.refresh_token
              );
            } else {
              throw new Error('No authentication code returned from Google.');
            }
            resolve();
          } catch (cbErr) {
            reject(cbErr);
          }
        };

        const pollInterval = window.setInterval(() => {
          if (!settled && popup && popup.closed) {
            if (closedTimer === null) {
              closedTimer = window.setTimeout(() => {
                if (!settled) {
                  settled = true;
                  cleanup();
                  reject(new Error('Google Sign-In window was closed before completing sign-in.'));
                }
              }, 500);
            }
          }
        }, 300);

        window.addEventListener('message', onMessage);
      });
    } catch (err) {
      try {
        popup?.close();
      } catch {
        // Ignore close errors
      }
      throw new Error(formatSupabaseAuthError(err));
    }
  };

  const loginWithEmail = async (email: string, password: string) => {
    const trimmedEmail = email.trim();
    const res = await fetchAuthWithRetry(
      '/api/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        credentials: 'same-origin',
        body: JSON.stringify({ email: trimmedEmail, password }),
      },
      1
    );
    const rawText = await res.text().catch(() => '');
    let data: Record<string, any> = {};
    let parsedJson = false;
    try {
      if (rawText) {
        data = JSON.parse(rawText);
        parsedJson = true;
      }
    } catch {
      data = {};
    }

    if (!res.ok) {
      // If an upstream gateway/WAF intercepted POST /api/login with a non-JSON 403 HTML page,
      // authenticate directly against Supabase Auth and sync the verified session with the backend.
      if (!parsedJson && res.status === 403) {
        const sb = await getSupabaseClient();
        if (sb) {
          const { data: sbData, error: sbErr } = await sb.auth.signInWithPassword({
            email: trimmedEmail.toLowerCase(),
            password,
          });
          if (sbErr) {
            throw new Error(sbErr.message || 'Invalid email or password.');
          }
          if (sbData.session?.access_token) {
            await syncSupabaseSession(
              sbData.session.access_token,
              sbData.session.refresh_token
            );
            return;
          }
        }
      }

      const fallbackMsg = sanitizeApiErrorText(
        rawText,
        res.status,
        `Login failed (HTTP ${res.status}).`
      );
      throw new Error(data.error || fallbackMsg);
    }

    if (data.token) {
      lastSyncedTokenRef.current = data.token;
    }
    setToken(data.token);
    setUser(data.user);
    setProfile(data.profile ?? null);

    if (data.token && data.refreshToken) {
      const sb = await getSupabaseClient();
      if (sb) {
        await sb.auth
          .setSession({
            access_token: data.token,
            refresh_token: data.refreshToken,
          })
          .catch(() => {});
      }
    }
  };

  const registerWithEmail = async (payload: {
    fullName: string;
    email: string;
    mobileNumber: string;
    password: string;
    confirmPassword: string;
  }): Promise<RegisterResult> => {
    const res = await fetchAuthWithRetry(
      '/api/register',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        credentials: 'same-origin',
        body: JSON.stringify({
          ...payload,
          fullName: payload.fullName.trim(),
          email: payload.email.trim(),
          mobileNumber: payload.mobileNumber.trim(),
        }),
      },
      1
    );
    const rawText = await res.text().catch(() => '');
    let data: Record<string, any> = {};
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      data = {};
    }
    if (!res.ok) {
      const fallbackMsg = sanitizeApiErrorText(
        rawText,
        res.status,
        `Registration failed (HTTP ${res.status}).`
      );
      throw new Error(data.error || fallbackMsg);
    }

    if (data.token) {
      lastSyncedTokenRef.current = data.token;
      setToken(data.token);
      setUser(data.user);
      setProfile(data.profile ?? null);

      if (data.refreshToken) {
        const sb = await getSupabaseClient();
        if (sb) {
          await sb.auth
            .setSession({
              access_token: data.token,
              refresh_token: data.refreshToken,
            })
            .catch(() => {});
        }
      }
    } else {
      await loginWithEmail(payload.email.trim(), payload.password);
    }

    return {
      message: data.message || 'Registration Successful! Your farmer account has been created.',
    };
  };

  const requestPasswordReset = async (email: string): Promise<string> => {
    const res = await fetchAuthWithRetry(
      '/api/forgot-password',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        credentials: 'same-origin',
        body: JSON.stringify({ email: email.trim() }),
      },
      1
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Unable to send password reset email.');
    }
    return (
      data.message ||
      'If an account matches that email address, a password reset link has been sent to your inbox.'
    );
  };

  const updatePassword = async (newPassword: string) => {
    const sb = await getSupabaseClient();
    if (!sb) {
      throw new Error(
        'Password update via recovery link requires VITE_SUPABASE_ANON_KEY (or SUPABASE_ANON_KEY).'
      );
    }
    const { error } = await sb.auth.updateUser({ password: newPassword });
    if (error) {
      throw new Error(error.message || 'Unable to update password.');
    }
  };

  const logout = async () => {
    await fetch('/api/logout', {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      credentials: 'same-origin',
    }).catch(() => {});
    const sb = await getSupabaseClient();
    if (sb) {
      await sb.auth.signOut().catch(() => {});
    }
    lastSyncedTokenRef.current = null;
    setToken(null);
    setUser(null);
    setProfile(null);
  };

  const refreshProfile = async () => {
    let activeToken = token;
    try {
      const sb = await getSupabaseClient();
      if (sb) {
        const { data } = await sb.auth.getSession();
        if (data.session?.access_token) {
          activeToken = data.session.access_token;
          setToken(activeToken);
        }
      }
      if (!activeToken) return;
      await syncWithBackend(activeToken);
    } catch (err) {
      if (isTransientNetworkError(err)) {
        console.warn('Profile refresh skipped due to transient network error.');
        return;
      }
      throw err;
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        token,
        loading,
        loginWithGoogle,
        loginWithEmail,
        registerWithEmail,
        requestPasswordReset,
        updatePassword,
        syncSupabaseSession,
        logout,
        refreshProfile,
        setProfileState: setProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
