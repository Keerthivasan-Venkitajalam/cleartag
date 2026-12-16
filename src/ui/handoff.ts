// Passes a PDF from the toolbar popup to the studio tab without a server: the popup stores the
// bytes in IndexedDB (shared by the extension's own pages), the studio takes and deletes them.

const DB = 'cleartag';
const STORE = 'handoff';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export interface HandoffFile {
  name: string;
  url?: string;
  bytes: Uint8Array;
}

export async function putFile(file: HandoffFile): Promise<string> {
  const id = crypto.randomUUID();
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(file, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return id;
}

/** Returns the file once and removes it. */
export async function takeFile(id: string): Promise<HandoffFile | undefined> {
  const db = await open();
  const file = await new Promise<HandoffFile | undefined>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const req = store.get(id);
    req.onsuccess = () => {
      store.delete(id);
      resolve(req.result as HandoffFile | undefined);
    };
    req.onerror = () => reject(req.error);
  });
  db.close();
  return file;
}
