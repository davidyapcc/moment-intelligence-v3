'use client';

import { usePathname } from 'next/navigation';
import { createContext, useContext, useState, type ReactNode } from 'react';

const Announce = createContext<(message: string) => void>(() => {});

export const useAnnounce = () => useContext(Announce);

/** Holds the last success message outside the forms: the reload that follows may remove the form or its row. */
export function Notices({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [notice, setNotice] = useState({ message: '', path: '' });
  return (
    <Announce value={(message) => setNotice({ message, path: window.location.pathname })}>
      {children}
      <p role="status" className="notice">
        {notice.path === pathname ? notice.message : ''}
      </p>
    </Announce>
  );
}
