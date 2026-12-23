// The one line that sends a webhook. A local stack replaces this module, so
// that a test can receive webhooks. See vite.config.ts. A build never does.
export const send = (url: string, init: RequestInit) => fetch(url, init);
