import { createContext, useContext } from 'react';
import { MESSAGES, type Messages } from './i18n';

export const LocaleContext = createContext<Messages>(MESSAGES.en);
export const useT = () => useContext(LocaleContext);
