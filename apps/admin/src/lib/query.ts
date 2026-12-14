export type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** The filters actually filled in: a GET form also sends the empty ones, which the API refuses. */
export function pickQuery(params: Record<string, string | string[] | undefined>, names: readonly string[]): URLSearchParams {
  return new URLSearchParams(
    names.flatMap((name) => {
      const value = params[name];
      return typeof value === 'string' && value !== '' ? [[name, value]] : [];
    }),
  );
}
