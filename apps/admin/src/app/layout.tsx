import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import './globals.css';
import { Notices } from './notices';

export const metadata: Metadata = { title: 'eSIM admin' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <nav aria-label="Main">
          <strong>eSIM admin</strong>
          <Link href="/listings">Listings</Link>
          <Link href="/refunds">Refunds</Link>
          <Link href="/orders">Orders</Link>
          <Link href="/report">Report</Link>
        </nav>
        <Notices>
          <main>{children}</main>
        </Notices>
      </body>
    </html>
  );
}
