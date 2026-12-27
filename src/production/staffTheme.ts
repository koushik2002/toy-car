import { createContext, useContext } from 'react';

/** Light or dark staff screens, chosen by each person and remembered on their laptop. */
export type StaffTheme = 'light' | 'dark';
export const staffThemeKey = 'tinykars-staff-theme';
export const StaffThemeContext = createContext<StaffTheme>('light');
export const useStaffTheme = () => useContext(StaffThemeContext);
