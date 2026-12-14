import { useEffect, useRef, useState } from 'react';
import { getAdminAuthHeaders } from './supabaseClient';

const empty = { data: null, error: '', busy: true };
export function useStripeSessions(days, refreshVersion) {
  const range = days || 'all';
  const previousRefresh = useRef(refreshVersion);
  const [state, setState] = useState(empty);
  useEffect(() => {
    const controller = new AbortController();
    const manual = previousRefresh.current !== refreshVersion;
    previousRefresh.current = refreshVersion;
    const timeout = setTimeout(() => controller.abort('timeout'), 35000);
    let cancelled = false;
    async function load() {
      const headers = await getAdminAuthHeaders();
      const read = async mode => {
        const url = new URL('/functions/v1/dashboard-stripe-sessions', import.meta.env.VITE_SUPABASE_URL);
        url.searchParams.set('days', range);
        url.searchParams.set(mode, '1');
        const response = await fetch(url, { headers, cache: 'no-store', signal: controller.signal });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result?.summary || !Array.isArray(result?.daily)
            || !Array.isArray(result?.print_packages?.purchases) || !Number.isFinite(Date.parse(result.checked_at))) {
          throw Object.assign(new Error(result?.error || 'Could not load Stripe data.'), { status: response.status });
        }
        return result;
      };
      let data = await read(manual ? 'refresh' : 'cached');
      if (cancelled) return;
      if (data.refresh_needed) {
        setState({ range, refreshVersion, data, busy: true, error: '' });
        data = await read('refresh');
      }
      if (!cancelled) setState({ range, refreshVersion, data, busy: false, error: '' });
    }
    load().catch(error => {
      if (cancelled) return;
      setState(old => ({ range, refreshVersion, busy: false,
        data: [401,403].includes(error.status) ? null : old.range === range ? old.data : null,
        error: controller.signal.aborted ? 'Stripe took too long to respond. Please refresh.' : error.message || 'Stripe data unavailable.' }));
    }).finally(() => clearTimeout(timeout));
    return () => { cancelled = true; clearTimeout(timeout); controller.abort(); };
  }, [range, refreshVersion]);
  const current = state.range !== range ? empty :
    state.refreshVersion === refreshVersion ? state : { ...empty, data: state.data };
  return { ...current, loading: current.busy && !current.data };
}
