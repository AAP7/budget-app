// Remembers the last import's summary (date and duplicates skipped) for the Review header.
import { kvGet, kvSet } from './kv';

export interface ImportInfo { date: string; added: number; duplicates: number; matched: number }
export const getImportInfo = () => kvGet<ImportInfo>('lastImport');
export const setImportInfo = (i: ImportInfo) => kvSet('lastImport', i);
