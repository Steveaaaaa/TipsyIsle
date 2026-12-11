const format = 'tipsy-snapshot-v2';
const known = new Set<string>();
const hashes = new Map<string, Promise<string>>();
const packedRecords = new WeakMap<object, string>();
const storedRecords = new Map<string, string>();
const pooledRecords = new WeakMap<object, string>();
const storyIndexes = new Map<string, Set<string>>();
function createEncodingSlice() {
    let started = performance.now();
    let visited = 0;
    return () => {
        if (++visited < 128) return;
        visited = 0;
        if (performance.now() - started < 8) return;
        return new Promise<void>(resolve => setTimeout(resolve, 0)).then(() => { started = performance.now(); });
    };
}
async function hash(text: string): Promise<string> {
    const cacheable = text.length <= 4096;
    let result = cacheable ? hashes.get(text) : undefined;
    if (!result) {
        result = crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then(buffer =>
            [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join(''));
        if (cacheable) {
            if (hashes.size >= 64) hashes.delete(hashes.keys().next().value!);
            hashes.set(text, result);
        }
    }
    return result;
}
export function mapSnapshot(value: any, map: (value: any) => any): any {
    const mapped = map(value);
    if (mapped !== value) return mapped;
    if (Array.isArray(value)) return value.map(item => mapSnapshot(item, map));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapSnapshot(item, map)]));
    return value;
}
function createPackingCache(yieldIfNeeded = createEncodingSlice()) {
    return { pooled: new WeakMap<object, { $tipsyRecord: string }>(), pages: new WeakMap<object, { $tipsyRecord: string }>(), images: new Map<string, string>(),
        yieldIfNeeded };
}
async function pack(value: any, writes: Record<string, any>, wire = false, cache = createPackingCache()): Promise<any> {
    const seen = new WeakMap<object, any>();
    const { pooled, images, yieldIfNeeded } = cache;
    const needsPacking = (item: unknown) => item && typeof item === 'object' || typeof item === 'string' && item.startsWith('data:image/');
    const pool = async (item: any, project: (item: any) => Promise<any> = walk, references = pooled): Promise<any> => {
        if (item == null || typeof item !== 'object') return walk(item);
        const cached = !wire ? pooledRecords.get(item) : undefined;
        if (cached && known.has(cached)) return { $tipsyRecord: cached };
        const previous = references.get(item);
        if (previous) return previous;
        const packed = await project(item);
        const key = `snapshot-branch:${await hash(JSON.stringify(packed))}`;
        if (wire || !known.has(key)) writes[key] = packed;
        if (!wire) pooledRecords.set(item, key);
        const reference = { $tipsyRecord: key };
        references.set(item, reference);
        return reference;
    };
    const walk = async (item: any): Promise<any> => {
        if (typeof item === 'string' && item.startsWith('data:image/')) {
            let key = images.get(item);
            if (!key) { key = `snapshot-image:${await hash(item)}`; images.set(item, key); }
            if (wire || !known.has(key)) writes[key] = item;
            return { $tipsyImage: key };
        }
        if (!item || typeof item !== 'object') return item;
        if (seen.has(item)) return seen.get(item);
        const pause = yieldIfNeeded();
        if (pause) await pause;
        const result: any = Array.isArray(item) ? [] : {};
        seen.set(item, result);
        for (const [key, entry] of Object.entries(item)) {
            if ((key === 'branchBases' || key === 'branchStates') && entry && typeof entry === 'object') {
                result[key] = {};
                for (const [id, checkpoint] of Object.entries(entry)) result[key][id] = await pool(checkpoint);
            } else if (!wire && (key === 'swipeVariables' || key === 'swipeChatVariables') && entry && typeof entry === 'object' && !Array.isArray(entry)) {
                // The floor, its before-choice reply and its resumable reply often
                // carry separate copies of the same MVU bucket. Use the same
                // content-addressed records as the checkpoint's variable pages.
                const buckets = Object.create(null);
                for (const [id, bucket] of Object.entries(entry)) buckets[id] = await pool(bucket);
                result[key] = buckets;
            } else if (key === 'messageVariablePages' && Array.isArray(entry)) {
                result[key] = [];
                for (const page of entry) result[key].push(await pool(page, async values => {
                    const buckets: Record<string, unknown> = {};
                    for (const [id, bucket] of Object.entries(values)) buckets[id] = await pool(bucket);
                    return buckets;
                }, cache.pages));
            } else if (key === 'messages' && Array.isArray(entry) && typeof item.activeLeafId !== 'undefined' && typeof item.characterId === 'string') {
                result[key] = [];
                for (const message of entry) result[key].push(await pool(message));
            } else if (key === 'continuation' && entry && typeof entry === 'object') {
                const continuation: any = {};
                for (const [field, part] of Object.entries(entry)) {
                    if (field === 'variables' && part && typeof part === 'object') {
                        const variables: Record<string, any> = {};
                        for (const [scope, buckets] of Object.entries(part)) {
                            if (scope === 'global') variables[scope] = await pool(buckets);
                            else {
                                variables[scope] = {};
                                for (const [id, bucket] of Object.entries(buckets as object)) variables[scope][id] = await pool(bucket);
                            }
                        }
                        continuation[field] = variables;
                    } else if (!wire && field === 'worldbooks' && Array.isArray(part)) continuation[field] = await packWorldbooks(part);
                    else continuation[field] = await pool(part);
                }
                result[key] = continuation;
            } else if (!wire && key === 'storyWorldbooks' && Array.isArray(entry)) {
                result[key] = await packWorldbooks(entry);
            } else if ((key === 'embeddedLorebook' || key === 'characterBook' || key === 'storyCharacter' || key === 'storyWorldbooks' || key === 'inUsePreset') && entry && typeof entry === 'object') {
                result[key] = await pool(entry);
            } else result[key] = needsPacking(entry) ? await walk(entry) : entry;
        }
        return result;
    };
    const storyBooks = new WeakMap<object, { $tipsyRecord: string }>();
    const packWorldbooks = (books: any[]) => pool(books, async items => {
        const list: unknown[] = [];
        for (const book of items) {
            if (!Array.isArray(book?.entries)) { list.push(await walk(book)); continue; }
            const packedBook = await walk({ ...book, entries: [] });
            for (const row of book.entries) packedBook.entries.push(typeof row?.content === 'string' && row.content.length >= 2048 ? await pool(row) : await walk(row));
            list.push(packedBook);
        }
        return list;
    }, storyBooks);
    return walk(value);
}
/** A self-contained wire envelope deduplicates images without depending on receiver caches. */
export async function packSyncImages(value: any) {
    const images: Record<string, any> = {};
    const packed = await pack(value, images, true);
    return { $format: 'tipsy-sync-images-v2', value: packed, images };
}
export function unpackSyncImages(value: any) {
    if (!['tipsy-sync-images-v1', 'tipsy-sync-images-v2'].includes(value?.$format)) return value;
    const expanded = new Map<string, any>();
    const expand = (item: any): any => {
        const key = item && typeof item === 'object' && Object.keys(item).length === 1 ? item.$tipsyImage ?? item.$tipsyRecord : undefined;
        if (!key) return item;
        if (!Object.hasOwn(value.images, key)) throw new Error('同步剧情数据不完整');
        if (!expanded.has(key)) expanded.set(key, mapSnapshot(value.images[key], expand));
        return expanded.get(key);
    };
    return mapSnapshot(value.value, expand);
}
async function record(value: any, writes: Record<string, any>, digests: Map<string, string>, identity: string, reference = value, cache?: ReturnType<typeof createPackingCache>) {
    const cached = reference && typeof reference === 'object' ? packedRecords.get(reference) : undefined;
    const key = `snapshot-record:${identity}`;
    if (cached && storedRecords.get(key) === cached) return { $tipsyRecord: key };
    const packed = await pack(value, writes, false, cache);
    const digest = await hash(JSON.stringify(packed));
    if (storedRecords.get(key) !== digest) {
        writes[key] = packed;
        digests.set(key, digest);
    }
    if (reference && typeof reference === 'object') packedRecords.set(reference, digest);
    return { $tipsyRecord: key };
}

function storyCollection(collection: string): boolean {
    return collection === 'workspace_snapshot' || collection.startsWith('chat_archive:');
}

export function usesImmutableStorySnapshot(collection: string): boolean {
    return storyCollection(collection) || collection === 'scoped_variables';
}

async function storySnapshot(value: any, writes: Record<string, any>, digests: Map<string, string>, collection: string, keys: Set<string>, cache: ReturnType<typeof createPackingCache>) {
    const { messages, ...metadata } = value;
    const packed = await pack(metadata, writes, false, cache);
    packed.messages = [];
    for (const message of messages) {
        const item = await record(message, writes, digests, `story:${JSON.stringify([collection, message.id])}`, message, cache);
        keys.add(item.$tipsyRecord);
        packed.messages.push(item);
    }
    return packed;
}

async function variableSnapshot(value: any, writes: Record<string, any>, digests: Map<string, string>, keys: Set<string>) {
    const { message, ...scopes } = value;
    const packed = await pack(scopes, writes);
    packed.message = {};
    for (const [id, bucket] of Object.entries(message ?? {})) {
        const item = await record(bucket, writes, digests, `message-variables:${id}`);
        keys.add(item.$tipsyRecord);
        packed.message[id] = item;
    }
    return packed;
}
/** All references and their new payloads are committed in the same database transaction. */
export async function encodeSnapshots(snapshots: Record<string, any>, references: Record<string, any> = {}) {
    const yieldIfNeeded = createEncodingSlice();
    const writes: Record<string, any> = {};
    const indexes = new Map<string, Set<string>>();
    const digests = new Map<string, string>();
    // Archive and active workspace can share branch checkpoints. Reuse new
    // packed records inside this write even before storage confirms them.
    const storyCache = createPackingCache(yieldIfNeeded);
    for (const [collection, value] of Object.entries(snapshots)) {
        const keys = usesImmutableStorySnapshot(collection) ? new Set<string>() : undefined;
        if (keys) indexes.set(collection, keys);
        if (value == null) { writes[collection] = value; continue; }
        let packed: any;
        if (storyCollection(collection) && Array.isArray(value.messages)) {
            packed = await storySnapshot(value, writes, digests, collection, keys!, storyCache);
        } else if (collection === 'scoped_variables') {
            packed = await variableSnapshot(value, writes, digests, keys!);
        } else if (collection === 'workspace_assets') {
            packed = {};
            for (const [kind, items] of Object.entries(value)) {
                packed[kind] = [];
                const originals = new Map((references.workspace_assets?.[kind] ?? []).map(item => [item.id, item]));
                for (const item of items as any[]) packed[kind].push(await record(item, writes, digests, `assets:${kind}:${item.id}`, originals.get(item.id) ?? item));
            }
        } else if (collection === 'lan_sync_state') {
            packed = await pack({ ...value, records: undefined, inbox: undefined }, writes);
            packed.inbox = [];
            for (const packet of value.inbox ?? []) {
                const pause = yieldIfNeeded();
                if (pause) await pause;
                packed.inbox.push(await pack(packet, writes));
            }
            packed.records = {};
            for (const [id, revision] of Object.entries<any>(value.records)) packed.records[id] = await record(revision, writes, digests, `sync:${id}`, references.lan_sync_state?.records[id] ?? revision);
        } else packed = await pack(value, writes);
        writes[collection] = { $format: format, value: packed };
    }
    for (const [collection, keys] of indexes) for (const key of storyIndexes.get(collection) ?? []) if (!keys.has(key)) {
        writes[key] = null;
        digests.delete(key);
    }
    return { writes, committed() {
        for (const key of Object.keys(writes)) {
            if (key.startsWith('snapshot-image:') || key.startsWith('snapshot-branch:')) known.add(key);
            if (writes[key] === null && key.startsWith('snapshot-record:')) storedRecords.delete(key);
        }
        // A fingerprint becomes reusable only after its payload was durably written.
        for (const [key, digest] of digests) storedRecords.set(key, digest);
        for (const [collection, keys] of indexes) {
            if (keys.size) storyIndexes.set(collection, keys); else storyIndexes.delete(collection);
        }
    } };
}
type SnapshotLink = { parent: Record<string, any>; field: string; key: string };
type DecodingRecord = { value: any; links: SnapshotLink[]; resolving?: boolean };

export async function decodeSnapshot(value: any, read: (key: string) => Promise<any>, readMany?: (keys: string[]) => Promise<Record<string, any>>, collection?: string, parallelReads = 1, ownsJson = false, batchSize = 16): Promise<any> {
    if (value?.$format !== format) return value;
    const records = new Map<string, DecodingRecord>();
    const missing = new Set<string>();
    const reference = (item: any): string | undefined => {
        const key = item?.$tipsyImage ?? item?.$tipsyRecord;
        return key && Object.keys(item).length === 1 ? key : undefined;
    };
    // Only native/gateway reads hand us freshly parsed, exclusive JSON objects.
    // Other readers may retain their input, including an offline multi-root envelope.
    const prepare = (raw: any): DecodingRecord => {
        const links: SnapshotLink[] = [];
        const walk = (parent: Record<string, any>, field: string) => {
            const item = parent[field];
            if (!item || typeof item !== 'object') return;
            const key = reference(item);
            if (key) {
                links.push({ parent, field, key });
                if (!records.has(key)) missing.add(key);
                return;
            }
            const target = ownsJson ? item : Array.isArray(item) ? item.slice() : { ...item };
            if (!ownsJson) parent[field] = target;
            for (const name of Object.keys(target)) {
                if (target[name] && typeof target[name] === 'object') walk(target, name);
            }
        };
        const root = { value: raw, links };
        walk(root, 'value');
        return root;
    };
    const root = prepare(value.value);
    // Collect the durable record index before resolving references in owned JSON.
    const index = new Set<string>();
    if (collection && usesImmutableStorySnapshot(collection)) {
        const items = storyCollection(collection) ? value.value.messages ?? [] : Object.values(value.value.message ?? {});
        for (const item of items) {
            const key = reference(item);
            if (key?.startsWith('snapshot-record:')) index.add(key);
        }
    }
    const loadBatch = async (group: string[]) => {
        const values = readMany ? await readMany(group) : Object.fromEntries(await Promise.all(group.map(async key => [key, await read(key)])));
        for (const key of group) {
            const raw = values[key];
            if (raw == null) throw new Error('保存的资源不完整，请重试读取');
            records.set(key, prepare(raw));
        }
    };
    while (missing.size) {
        const keys = [...missing].filter(key => !records.has(key));
        missing.clear();
        const small = keys.filter(key => !key.startsWith('snapshot-record:assets:'));
        for (const key of keys) if (key.startsWith('snapshot-record:assets:')) await loadBatch([key]);
        let offset = 0;
        const drain = async () => {
            try {
                while (offset < small.length) {
                    const start = offset;
                    offset += batchSize;
                    await loadBatch(small.slice(start, offset));
                }
            } catch (error) {
                offset = small.length;
                throw error;
            }
        };
        // Let a free reader start the next batch, but drain pending reads on failure.
        const readers = Math.min(parallelReads, Math.ceil(small.length / batchSize));
        for (const result of await Promise.allSettled(Array.from({ length: readers }, drain))) {
            if (result.status === 'rejected') throw result.reason;
        }
    }
    const resolve = (record: DecodingRecord): any => {
        if (record.resolving) throw new Error('保存的资源存在循环引用');
        if (record.links.length) {
            record.resolving = true;
            for (const { parent, field, key } of record.links) parent[field] = resolve(records.get(key)!);
            record.links.length = 0;
            record.resolving = false;
        }
        return record.value;
    };
    const decoded = resolve(root);
    for (const [key, { value: item }] of records) {
        if (key.startsWith('snapshot-image:') || key.startsWith('snapshot-branch:')) known.add(key);
        if (!item || typeof item !== 'object') continue;
        if (key.startsWith('snapshot-branch:')) pooledRecords.set(item, key);
        if (key.startsWith('snapshot-record:')) {
            const marker = storedRecords.get(key) ?? key;
            storedRecords.set(key, marker);
            packedRecords.set(item, marker);
        }
    }
    if (collection && index.size) storyIndexes.set(collection, index);
    return decoded;
}
