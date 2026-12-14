'use client';

// `retry` fetches the page again; `reset` would only redraw the failed one.
export default function ErrorPage({ retry }: { error: Error; retry: () => void }) {
  return (
    <>
      <h1>Could not load this page</h1>
      <p role="alert">Check that the API is running, that API_URL and ADMIN_API_KEY match it, and that the filters are valid.</p>
      <button onClick={retry}>Try again</button>
    </>
  );
}
