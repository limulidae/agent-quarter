import { createContext, useContext } from 'react';
import { enMessages, type Locale, type Messages } from './i18n';

export const LocaleContext = createContext<Messages>(enMessages);
export const useT = () => useContext(LocaleContext);

/** Which language is showing, for code that needs the name, not text. */
export const LocaleNameContext = createContext<Locale>('en');
export const useLocaleName = () => useContext(LocaleNameContext);
