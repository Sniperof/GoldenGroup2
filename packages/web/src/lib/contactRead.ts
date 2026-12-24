import { createContext, useContext } from 'react';

export type ContactRead = { contactList: string; contactItem: string };
export const ContactReadContext = createContext<ContactRead | undefined>(undefined);
export const useContactRead = () => useContext(ContactReadContext);
export function contactPath(base: string, context?: ContactRead) {
  if (!context) return base;
  return base + (base.includes('?') ? '&' : '?') + new URLSearchParams(context).toString();
}
