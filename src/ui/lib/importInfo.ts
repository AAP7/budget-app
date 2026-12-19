// Remembers the last import's summary for the Review header. Numbers and a date only:
// never a file name, description or anything else from the file.
import { kvGet, kvSet } from './kv';

export interface ImportInfo { date: string; added: number; duplicates: number; matched: number }
export const getImportInfo = () => kvGet<ImportInfo>('lastImport');
export const setImportInfo = (i: ImportInfo) =>
  kvSet('lastImport', { date: String(i.date).slice(0, 10), added: +i.added || 0, duplicates: +i.duplicates || 0, matched: +i.matched || 0 });
