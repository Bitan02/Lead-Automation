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
 */
export function useInboxEvents(onChange: (e: ChangeEvent) => void) {
  const [connected, setConnected] = useState(false);
  const handler = useRef(onChange);
  handler.current = onChange;

  useEffect(() => {
    const es = new EventSource("/v1/events");
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.addEventListener("change", (ev) => {
      try {
        handler.current(JSON.parse((ev as MessageEvent<string>).data) as ChangeEvent);
      } catch {
        /* ignore malformed events */
      }
    });
    return () => es.close();
  }, []);

  return connected;
}
