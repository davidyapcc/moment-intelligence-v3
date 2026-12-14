import { CHANNELS } from '@/lib/types';

/** Channel and Malaysian-day filters; a plain GET form, so the page's URL holds them. */
export function Filters({ query }: { query: URLSearchParams }) {
  return (
    <form method="get" className="inline">
      <label>
        Channel
        <select name="channel" defaultValue={query.get('channel') ?? ''}>
          <option value="">All</option>
          {CHANNELS.map((channel) => (
            <option key={channel}>{channel}</option>
          ))}
        </select>
      </label>
      <label>
        From
        <input type="date" name="from" defaultValue={query.get('from') ?? ''} />
      </label>
      <label>
        To
        <input type="date" name="to" defaultValue={query.get('to') ?? ''} />
      </label>
      <button>Filter</button>
    </form>
  );
}
