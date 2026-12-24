// A successful request is not a commit: quota failures can still abort the transaction.
export async function transact(cache, mode, start, name = cache.IDB_PLAYER_STORE) {
    const db = await cache.openIdb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(name, mode);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || new Error('存储操作被中止'));
        try { start(tx.objectStore(name)); }
        catch (error) {
            tx.abort();
            reject(error);
        }
    });
}

export function scanStore(store, visit) {
    const request = store.openCursor();
    request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        visit(cursor);
        cursor.continue();
    };
}
