"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "./api";

/** Loads a GET endpoint; `reload()` re-fetches without clearing what's shown. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const seq = useRef(0);

  const reload = useCallback(async () => {
    if (!path) return;
    const mine = ++seq.current;
    try {
      const d = await api<T>(path);
      if (mine === seq.current) {
        setData(d);
        setError(null);
      }
    } catch (err) {
      if (mine === seq.current) setError(errorMessage(err));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    setLoading(Boolean(path));
    void reload();
  }, [reload, path]);

  return { data, error, loading, reload, setData };
}

export interface ChangeEvent {
  conversationId: string;
  kinds: string[];
}

/**
 * Live inbox updates over Server-Sent Events (GET /v1/events). The browser reconnects on its own;
 * `connected` drives the "Live" indicator. Each event names a conversation to re-fetch.
 * Events sent while disconnected are lost (proxies such as Vercel's may cut long streams), so
 * `onReconnect` runs after every reconnect for the caller to re-fetch what it shows.
 */
export function useInboxEvents(onChange: (e: ChangeEvent) => void, onReconnect?: () => void) {
  const [connected, setConnected] = useState(false);
  const handler = useRef(onChange);
  handler.current = onChange;
  const resync = useRef(onReconnect);
  resync.current = onReconnect;

  useEffect(() => {
    let es: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let opened = false;
    let failures = 0;
    let stopped = false;

    const connect = () => {
      es = new EventSource("/v1/events");
      es.onopen = () => {
        setConnected(true);
        failures = 0;
        if (opened) resync.current?.();
        opened = true;
      };
      es.onerror = () => {
        setConnected(false);
        // On a network drop the browser retries by itself. After an error status (a proxy's 502,
        // the API restarting) it gives up for good, so reconnect by hand with backoff.
        if (es?.readyState === EventSource.CLOSED && !stopped) {
          es.close();
          const delay = Math.min(30_000, 1000 * 2 ** failures++);
          timer = setTimeout(connect, delay);
        }
      };
      es.addEventListener("change", (ev) => {
        try {
          handler.current(JSON.parse((ev as MessageEvent<string>).data) as ChangeEvent);
        } catch {
          /* ignore malformed events */
        }
      });
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      es?.close();
    };
  }, []);

  return connected;
}
