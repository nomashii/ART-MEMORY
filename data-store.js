// ===== データアクセス層（Supabase移行・第4段階） =====
// データファイルの場所と読み書き（バックアップ・復旧・安全な保存）を
// このファイルに集約している。呼び出し側（index.js）の挙動は従来と同一。
//
// 切り替えは環境変数 DATA_BACKEND で行う:
//   DATA_BACKEND=json     … JSON方式（既定。読み書きともJSON）
//   DATA_BACKEND=supabase … 読み書きともSupabaseで行う（第4段階）。
//                           画像はStorageバケット artwork-images へ。
//                           あわせてJSONへも影写し（シャドー書き込み）し、
//                           DATA_BACKEND=json に戻すだけで
//                           ロールバックできる状態を保つ。
//                           接続失敗・設定不足のときは警告を出して
//                           JSON方式にフォールバックする
//                           （設定ミスでデータが読めなくなる事故を防ぐため）
//
// 第4段階の注意:
//   書き込みは「JSON影写し → Supabase同期」の順に行う。
//   Supabase同期に失敗してもJSON側には保存済みなのでデータは消えない。
//   その場合はこのセッションの読み書きをJSON方式に切り替え、
//   ターミナルに案内を出す。復旧後に
//   scripts/migrate-to-supabase.js --apply を再実行すれば、
//   JSONの最新内容をSupabaseへ反映できる（削除分は反映されない点に注意）。
//   「しの、バックアップして」はSupabaseから全件読み出して
//   data/backups/ へJSON形式で書き出す（無料プランに自動
//   バックアップがないため、これが保険兼ロールバック用データ）。

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const createJsonDataStore = (baseDir) => {
    // 保存先
    const DATA_FILE = path.join(baseDir, 'data', 'artworks.json');
    const RELATED_WORKS_FILE = path.join(baseDir, 'data', 'relatedWorks.json');
    const CHARACTERS_FILE = path.join(baseDir, 'data', 'characters.json');
    const UPLOAD_DIR = path.join(baseDir, 'uploads');
    const FAVORITES_FILE = path.join(baseDir, 'data', 'favorites.json');
    const COMMENTS_FILE = path.join(baseDir, 'data', 'comments.json');
    const TAGS_FILE = path.join(baseDir, 'data', 'tags.json');

    // ===== データ保護（優先4） =====
    // バックアップは data/backups/ に作る。.gitignore で data/ ごと
    // 除外されているため、公開リポジトリに実データは入らない。
    const BACKUP_DIR = path.join(baseDir, 'data', 'backups');
    const BACKUP_GENERATIONS = 10;
    const ALL_DATA_FILES = [
        DATA_FILE, RELATED_WORKS_FILE, CHARACTERS_FILE,
        TAGS_FILE, FAVORITES_FILE, COMMENTS_FILE
    ];

    const backupTimestamp = () =>
        new Date().toISOString().replace(/[:.]/g, '-');

    // 対象ファイルのバックアップ一覧（新しい順）
    const listBackups = async (file) => {
        const base = path.basename(file, '.json');
        try {
            const names = await fs.readdir(BACKUP_DIR);
            return names
                .filter(name => name.startsWith(`${base}.`) &&
                    name.endsWith('.json') &&
                    !name.includes('.broken-'))
                .sort()
                .reverse()
                .map(name => path.join(BACKUP_DIR, name));
        } catch (error) {
            if (error.code === 'ENOENT') return [];
            throw error;
        }
    };

    // 現在のファイルをバックアップし、古い世代を整理する
    const backupJsonFile = async (file) => {
        let content;
        try {
            content = await fs.readFile(file, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
        // 壊れた内容は通常バックアップに混ぜない
        try {
            if (!Array.isArray(JSON.parse(content))) return null;
        } catch {
            return null;
        }
        await fs.mkdir(BACKUP_DIR, { recursive: true });
        const base = path.basename(file, '.json');
        const dest = path.join(
            BACKUP_DIR, `${base}.${backupTimestamp()}.json`);
        await fs.writeFile(dest, content, 'utf8');
        const backups = await listBackups(file);
        for (const old of backups.slice(BACKUP_GENERATIONS)) {
            await fs.unlink(old).catch(() => {});
        }
        return dest;
    };

    // 全データファイルのバックアップを作る
    const backupAllDataFiles = async () => {
        const made = [];
        for (const file of ALL_DATA_FILES) {
            const dest = await backupJsonFile(file).catch(error => {
                console.error('バックアップに失敗しました:', file, error);
                return null;
            });
            if (dest) made.push(dest);
        }
        return made;
    };

    // 壊れたJSONを退避し、最新バックアップから復旧した内容を返す。
    // バックアップが無ければ空一覧として扱う（壊れた原本は退避済み）。
    const recoverBrokenJson = async (file, brokenContent) => {
        console.error(
            `データファイルが壊れています: ${file} バックアップから復旧を試みます。`);
        await fs.mkdir(BACKUP_DIR, { recursive: true });
        const base = path.basename(file, '.json');
        const brokenPath = path.join(
            BACKUP_DIR, `${base}.broken-${backupTimestamp()}.json`);
        await fs.writeFile(brokenPath, brokenContent, 'utf8')
            .catch(() => {});
        for (const backup of await listBackups(file)) {
            try {
                const content = await fs.readFile(backup, 'utf8');
                if (Array.isArray(JSON.parse(content))) {
                    await writeFileAtomic(file, content);
                    console.error(
                        `バックアップから復旧しました: ${backup}`);
                    return content;
                }
            } catch {
                // 次の世代を試す
            }
        }
        console.error(
            '使えるバックアップが無いため、空の一覧として扱います。' +
            `壊れたファイルは ${brokenPath} に退避しました。`);
        return '[]';
    };

    // JSONファイルの内容を文字列で読む。
    // ファイルが無ければ ENOENT を投げる（従来の呼び出し側の判定を維持）。
    // 壊れていたらバックアップから復旧した内容を返す。
    const readJsonText = async (file) => {
        const content = await fs.readFile(file, 'utf8');
        try {
            if (!Array.isArray(JSON.parse(content))) {
                throw new Error('JSONの形式が一覧ではありません');
            }
            return content;
        } catch {
            return recoverBrokenJson(file, content);
        }
    };

    // 一時ファイルに書いてから置き換える（書き込み途中で落ちても
    // 元のファイルが壊れない）
    const writeFileAtomic = async (file, content) => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        const temp = path.join(
            path.dirname(file),
            `.${path.basename(file)}.tmp-${process.pid}-` +
            randomUUID().replace(/-/g, ''));
        try {
            await fs.writeFile(temp, content, 'utf8');
            await fs.rename(temp, file);
        } catch (error) {
            await fs.unlink(temp).catch(() => {});
            throw error;
        }
    };

    // ファイルごとの保存を順番に実行し、同時保存で壊れないようにする
    const saveQueues = new Map();
    const saveJsonFile = (file, value) => {
        const previous = saveQueues.get(file) || Promise.resolve();
        const task = previous.catch(() => {}).then(async () => {
            // 上書き前に現在の中身をバックアップする
            await backupJsonFile(file).catch(error => {
                console.error('バックアップに失敗しました:', file, error);
            });
            await writeFileAtomic(
                file, JSON.stringify(value, null, 2));
        });
        saveQueues.set(file, task);
        return task;
    };

    return {
        DATA_FILE,
        RELATED_WORKS_FILE,
        CHARACTERS_FILE,
        UPLOAD_DIR,
        FAVORITES_FILE,
        COMMENTS_FILE,
        TAGS_FILE,
        readJsonText,
        saveJsonFile,
        backupAllDataFiles,
        // 第4段階のバックアップ書き出し用
        BACKUP_DIR,
        BACKUP_GENERATIONS,
        writeFileAtomic
    };
};

// ===== Supabase読み書き（第4段階） =====

// SUPABASE_URL は https://〇〇.supabase.co の形が正しい。
// ダッシュボードの Data API のURL（末尾に /rest/v1 が付いた形）を
// そのまま貼ってしまうとリクエスト先が二重になって HTTP 404 になるため、
// 末尾の /rest/v1 や / を取り除いてから使う（移行スクリプトと同じ処理）。
const normalizeSupabaseUrl = (rawUrl) => {
    let url = (rawUrl || '').trim().replace(/\/+$/, '');
    url = url.replace(/\/(rest|auth|storage)\/v1(\/.*)?$/, '');
    return url.replace(/\/+$/, '');
};

// テーブル名と並び順。作品は seq（作品番号）順に読む。
const SUPABASE_TABLES = [
    ['artworks', 'seq.asc'],
    ['related_works', 'created_at.asc'],
    ['characters', 'created_at.asc'],
    ['tags', 'created_at.asc'],
    ['artwork_related_works', 'artwork_id.asc'],
    ['artwork_characters', 'artwork_id.asc'],
    ['artwork_tags', 'artwork_id.asc'],
    ['character_related_works', 'character_id.asc'],
    ['favorites', 'created_at.asc'],
    ['comments', 'created_at.asc']
];

// Supabaseの全テーブルを読み、従来のJSONと同じ形の配列に組み立てる。
// 画像表示は従来通りローカル添付のため、imageFile は手元の
// artworks.json から作品IDで補う（Supabase側には image_path しか無い）。
const buildSnapshot = (tables, localArtworks) => {
    const localImageFileById = new Map(
        (Array.isArray(localArtworks) ? localArtworks : [])
            .filter(item => item && item.id && item.imageFile)
            .map(item => [item.id, item.imageFile]));

    const groupIds = (rows, keyField, valueField) => {
        const map = new Map();
        for (const row of rows || []) {
            const list = map.get(row[keyField]) || [];
            list.push(row[valueField]);
            map.set(row[keyField], list);
        }
        return map;
    };
    const relatedByArtwork = groupIds(
        tables.artwork_related_works, 'artwork_id', 'related_work_id');
    const charactersByArtwork = groupIds(
        tables.artwork_characters, 'artwork_id', 'character_id');
    const tagsByArtwork = groupIds(
        tables.artwork_tags, 'artwork_id', 'tag_id');
    const relatedByCharacter = groupIds(
        tables.character_related_works, 'character_id', 'related_work_id');

    const artworks = (tables.artworks || []).map(row => {
        const artwork = {
            id: row.id,
            title: row.title,
            author: row.author,
            createdAt: row.created_at,
            // 手元に画像が無ければStorageのパス末尾をファイル名とし、
            // 読み取り時にStorageから取得して uploads/ へ控える
            imageFile: localImageFileById.get(row.id) ||
                (row.image_path
                    ? row.image_path.split('/').pop()
                    : null),
            relatedWorkIds: relatedByArtwork.get(row.id) || [],
            characterIds: charactersByArtwork.get(row.id) || [],
            tagIds: tagsByArtwork.get(row.id) || []
        };
        if (row.registered_by) artwork.registeredBy = row.registered_by;
        if (row.registered_by_id) {
            artwork.registeredById = row.registered_by_id;
        }
        if (row.description) artwork.description = row.description;
        return artwork;
    });

    const relatedWorks = (tables.related_works || []).map(row => ({
        id: row.id,
        name: row.name,
        aliases: row.aliases || [],
        createdAt: row.created_at
    }));

    const characters = (tables.characters || []).map(row => ({
        id: row.id,
        name: row.name,
        aliases: row.aliases || [],
        relatedWorkIds: relatedByCharacter.get(row.id) || [],
        createdAt: row.created_at
    }));

    const tags = (tables.tags || []).map(row => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at
    }));

    const favorites = (tables.favorites || []).map(row => ({
        userId: row.user_id,
        artworkId: row.artwork_id
    }));

    const comments = (tables.comments || []).map(row => {
        const comment = {
            id: row.id,
            artworkId: row.artwork_id,
            userId: row.user_id,
            comment: row.body,
            createdAt: row.created_at
        };
        if (row.user_name) comment.userName = row.user_name;
        return comment;
    });

    return { artworks, relatedWorks, characters, tags, favorites, comments };
};

const createDataStore = (baseDir, options = {}) => {
    const env = options.env || process.env;
    const fetchImpl = options.fetchImpl || fetch;
    const jsonStore = createJsonDataStore(baseDir);
    const backend = (env.DATA_BACKEND || 'json').toLowerCase();

    if (backend !== 'supabase') {
        if (backend !== 'json') {
            console.warn(
                `DATA_BACKEND=${backend} は未対応のため、` +
                'JSON方式で起動します。');
        }
        return jsonStore;
    }

    const url = normalizeSupabaseUrl(env.SUPABASE_URL || '');
    const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY || '';
    if (!/^https:\/\//.test(url) || !serviceRoleKey) {
        console.warn(
            'DATA_BACKEND=supabase ですが、.env の SUPABASE_URL / ' +
            'SUPABASE_SERVICE_ROLE_KEY が不足しているため、' +
            'JSON方式で起動します。' +
            'SUPABASE_URL は https://〇〇.supabase.co の形にしてください。');
        return jsonStore;
    }

    console.log(
        'データ読み書き: Supabase（第4段階。JSONへも影写しします）');

    // ファイルパス → スナップショットのキー
    const fileToKey = new Map([
        [jsonStore.DATA_FILE, 'artworks'],
        [jsonStore.RELATED_WORKS_FILE, 'relatedWorks'],
        [jsonStore.CHARACTERS_FILE, 'characters'],
        [jsonStore.TAGS_FILE, 'tags'],
        [jsonStore.FAVORITES_FILE, 'favorites'],
        [jsonStore.COMMENTS_FILE, 'comments']
    ]);

    // 接続失敗時はこのセッション中ずっとJSON方式に戻す
    // （読み書き先が途中で切り替わって内容が食い違うのを防ぐ）
    let fallbackToJson = false;
    // 短時間の連続読み込みで何度も全テーブルを引かないための控え
    let snapshotCache = null;
    let snapshotCacheAt = 0;
    // Botが最後に読み込んだ時点で存在を知っていたID・組。
    // Activity側で後から増えた作品・マスタを、Botの全件保存の
    // 差分同期が「削除された」と誤認して消さないための記録。
    const knownIds = {
        artworks: new Set(), relatedWorks: new Set(),
        characters: new Set(), tags: new Set(), comments: new Set()
    };
    const knownPairs = {
        artwork_related_works: new Set(),
        artwork_characters: new Set(),
        artwork_tags: new Set(),
        character_related_works: new Set(),
        favorites: new Set()
    };
    const pairKey = (row, fieldA, fieldB) =>
        `${row[fieldA]}\n${row[fieldB]}`;
    const rememberSnapshot = (tables) => {
        knownIds.artworks = new Set((tables.artworks || []).map(r => r.id));
        knownIds.relatedWorks =
            new Set((tables.related_works || []).map(r => r.id));
        knownIds.characters =
            new Set((tables.characters || []).map(r => r.id));
        knownIds.tags = new Set((tables.tags || []).map(r => r.id));
        knownIds.comments =
            new Set((tables.comments || []).map(r => r.id));
        knownPairs.artwork_related_works = new Set(
            (tables.artwork_related_works || []).map(r =>
                pairKey(r, 'artwork_id', 'related_work_id')));
        knownPairs.artwork_characters = new Set(
            (tables.artwork_characters || []).map(r =>
                pairKey(r, 'artwork_id', 'character_id')));
        knownPairs.artwork_tags = new Set(
            (tables.artwork_tags || []).map(r =>
                pairKey(r, 'artwork_id', 'tag_id')));
        knownPairs.character_related_works = new Set(
            (tables.character_related_works || []).map(r =>
                pairKey(r, 'character_id', 'related_work_id')));
        knownPairs.favorites = new Set(
            (tables.favorites || []).map(r =>
                pairKey(r, 'user_id', 'artwork_id')));
    };
    const SNAPSHOT_TTL_MS = 3000;
    // 書き込み同期を順番に実行する
    let writeQueue = Promise.resolve();

    const BUCKET = 'artwork-images';
    const IMAGE_CONTENT_TYPES = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp'
    };

    const request = async (method, urlPath, options = {}) => {
        // タイムアウトが無いと通信が詰まったときにBotの操作キュー
        // 全体が止まり、無反応になってしまう。一定時間で打ち切り、
        // JSON方式へのフォールバックに回す。
        const controller = new AbortController();
        const timer = setTimeout(
            () => controller.abort(), options.timeoutMs || 15000);
        let response;
        try {
            response = await fetchImpl(`${url}${urlPath}`, {
                method,
                headers: {
                    apikey: serviceRoleKey,
                    Authorization: `Bearer ${serviceRoleKey}`,
                    ...(options.headers || {})
                },
                body: options.body,
                signal: controller.signal
            });
        } finally {
            clearTimeout(timer);
        }
        if (options.binary) {
            if (!response.ok) {
                const text = await response.text();
                throw new Error(
                    `Supabaseへの${method} ${urlPath} が失敗しました` +
                    `（HTTP ${response.status}）: ${text.slice(0, 300)}`);
            }
            return Buffer.from(await response.arrayBuffer());
        }
        const text = await response.text();
        if (!response.ok) {
            throw new Error(
                `Supabaseへの${method} ${urlPath} が失敗しました` +
                `（HTTP ${response.status}）: ${text.slice(0, 300)}`);
        }
        return text ? JSON.parse(text) : null;
    };

    const fetchTable = async (table, order) => {
        const rows = [];
        const pageSize = 1000;
        for (let offset = 0; ; offset += pageSize) {
            const page = await request(
                'GET',
                `/rest/v1/${table}?select=*` +
                `&order=${encodeURIComponent(order)}` +
                `&limit=${pageSize}&offset=${offset}`);
            rows.push(...page);
            if (page.length < pageSize) return rows;
        }
    };

    const upsertRows = async (table, rows, onConflict) => {
        if (!rows.length) return;
        await request(
            'POST',
            `/rest/v1/${table}?on_conflict=` +
            encodeURIComponent(onConflict),
            {
                headers: {
                    'Content-Type': 'application/json',
                    Prefer: 'resolution=merge-duplicates,return=minimal'
                },
                body: JSON.stringify(rows)
            });
    };

    const deleteRows = async (table, filter) => {
        await request('DELETE', `/rest/v1/${table}?${filter}`, {
            headers: { Prefer: 'return=minimal' }
        });
    };

    const deleteByIds = async (table, ids) => {
        if (!ids.length) return;
        const list = ids.map(id => encodeURIComponent(id)).join(',');
        await deleteRows(table, `id=in.(${list})`);
    };

    // 中間テーブル・お気に入りの差分同期（消えた組だけ削除し、追加分を入れる）
    const syncPairs = async (table, desired, existing, fieldA, fieldB) => {
        const keyOf = row => `${row[fieldA]}\n${row[fieldB]}`;
        const desiredKeys = new Set(desired.map(keyOf));
        const existingKeys = new Set(existing.map(keyOf));
        const known = knownPairs[table];
        for (const row of existing) {
            // Botが知らない組（Activity側で増えた分）は消さない
            if (known && !known.has(keyOf(row))) continue;
            if (!desiredKeys.has(keyOf(row))) {
                await deleteRows(
                    table,
                    `${fieldA}=eq.${encodeURIComponent(row[fieldA])}` +
                    `&${fieldB}=eq.${encodeURIComponent(row[fieldB])}`);
            }
        }
        const added = desired.filter(row => !existingKeys.has(keyOf(row)));
        await upsertRows(table, added, `${fieldA},${fieldB}`);
        if (knownPairs[table]) {
            knownPairs[table] = new Set([
                ...desiredKeys,
                ...existing.map(keyOf).filter(key =>
                    known && !known.has(key))
            ]);
        }
    };

    const uploadImage = async (storagePath, bytes, contentType) => {
        await request(
            'POST',
            `/storage/v1/object/${BUCKET}/${storagePath}`,
            {
                headers: {
                    'Content-Type': contentType,
                    'x-upsert': 'true'
                },
                body: bytes
            });
    };

    const deleteImage = async (storagePath) => {
        if (!storagePath) return;
        await request(
            'DELETE',
            `/storage/v1/object/${BUCKET}/${storagePath}`,
            { headers: { Prefer: 'return=minimal' } })
            .catch(error => {
                console.error(
                    `Storage画像の削除に失敗しました: ${storagePath}`,
                    error);
            });
    };

    const loadTables = async () => {
        const entries = await Promise.all(
            SUPABASE_TABLES.map(async ([table, order]) =>
                [table, await fetchTable(table, order)]));
        return Object.fromEntries(entries);
    };

    // 手元に無い画像をStorageから取得して uploads/ へ控える。
    // 表示は従来通りローカル添付のため、署名URLの期限切れ問題はない。
    const ensureLocalImages = async (tables, localArtworks) => {
        const localIds = new Set(
            (Array.isArray(localArtworks) ? localArtworks : [])
                .filter(item => item && item.id && item.imageFile)
                .map(item => item.id));
        for (const row of tables.artworks || []) {
            if (!row.image_path || localIds.has(row.id)) continue;
            const fileName = row.image_path.split('/').pop();
            const dest = path.join(jsonStore.UPLOAD_DIR, fileName);
            try {
                await fs.access(dest);
                continue;
            } catch {
                // 無ければ取得する
            }
            try {
                const bytes = await request(
                    'GET',
                    `/storage/v1/object/${BUCKET}/${row.image_path}`,
                    { binary: true, timeoutMs: 60000 });
                await fs.mkdir(jsonStore.UPLOAD_DIR, { recursive: true });
                await fs.writeFile(dest, bytes);
            } catch (error) {
                console.error(
                    `Storage画像の取得に失敗しました: ${row.image_path}`,
                    error);
            }
        }
    };

    const loadSnapshot = async (force = false) => {
        if (!force && snapshotCache &&
            Date.now() - snapshotCacheAt < SNAPSHOT_TTL_MS) {
            return snapshotCache;
        }
        const tables = await loadTables();
        rememberSnapshot(tables);
        // imageFile補完用に手元のJSON作品一覧を読む（無ければ空）
        let localArtworks = [];
        try {
            localArtworks = JSON.parse(
                await jsonStore.readJsonText(jsonStore.DATA_FILE));
        } catch {
            localArtworks = [];
        }
        // 手元にあるはずの画像ファイルが消えている場合は、
        // Storageから取得し直せるようローカル扱いから外す
        const presentLocalArtworks = [];
        for (const item of localArtworks) {
            if (!item || !item.imageFile) {
                presentLocalArtworks.push(item);
                continue;
            }
            try {
                await fs.access(
                    path.join(jsonStore.UPLOAD_DIR, item.imageFile));
                presentLocalArtworks.push(item);
            } catch {
                // Storage取得に任せる
            }
        }
        await ensureLocalImages(tables, presentLocalArtworks);
        localArtworks = presentLocalArtworks;
        snapshotCache = buildSnapshot(tables, localArtworks);
        snapshotCacheAt = Date.now();
        return snapshotCache;
    };

    const enterFallback = (error, action) => {
        if (!fallbackToJson) {
            fallbackToJson = true;
            snapshotCache = null;
            console.error(
                `Supabaseへの${action}に失敗したため、このセッションは` +
                'JSON方式で読み書きします。データはJSON側に保存済みです。' +
                'Supabaseプロジェクトが一時停止していないか、' +
                '.env の設定が合っているか確認し、復旧後にBotを止めて' +
                'node scripts/migrate-to-supabase.js --apply を' +
                '再実行してください（削除分は移行スクリプトでは' +
                '反映されません）。', error);
        }
    };

    const readJsonText = async (file) => {
        const key = fileToKey.get(file);
        if (!key || fallbackToJson) {
            return jsonStore.readJsonText(file);
        }
        try {
            const snapshot = await loadSnapshot();
            return JSON.stringify(snapshot[key]);
        } catch (error) {
            enterFallback(error, '読み取り');
            return jsonStore.readJsonText(file);
        }
    };

    // ===== 書き込み同期（第4段階） =====
    // 呼び出し側は「全件読み込み→配列→全件保存」の形のままなので、
    // 保存された配列とSupabaseの現在内容との差分をここで同期する。

    const asIdString = (value) =>
        value === null || value === undefined || value === ''
            ? null
            : String(value);
    const createdAtOf = (item) =>
        typeof item.createdAt === 'string' && item.createdAt
            ? item.createdAt
            : new Date().toISOString();
    const idList = (value) =>
        Array.isArray(value) ? [...new Set(value.filter(Boolean))] : [];

    const syncMaster = async (table, items, toRow, knownKey) => {
        const existing = await fetchTable(table, 'created_at.asc');
        const desiredIds = new Set(items.map(item => item.id));
        await upsertRows(table, items.map(toRow), 'id');
        const known = knownKey ? knownIds[knownKey] : null;
        await deleteByIds(
            table,
            existing.map(row => row.id).filter(id =>
                !desiredIds.has(id) && (!known || known.has(id))));
        if (knownKey) {
            knownIds[knownKey] = new Set([
                ...desiredIds,
                ...existing.map(row => row.id).filter(id =>
                    known && !known.has(id))
            ]);
        }
    };

    const syncArtworks = async (artworks) => {
        const existing = await fetchTable('artworks', 'seq.asc');
        const existingById = new Map(existing.map(row => [row.id, row]));
        const desiredIds = new Set(artworks.map(item => item.id));

        // 画像を先にアップロードする（失敗したらDBは未変更のまま止まる）
        const imagePathById = new Map();
        for (const item of artworks) {
            const before = existingById.get(item.id);
            if (!item.imageFile) {
                // 手元にファイル名が無いだけの場合は既存パスを保つ
                // （画像取得失敗時の編集で画像を消さないため）
                imagePathById.set(
                    item.id, before ? before.image_path : null);
                continue;
            }
            const ext = path.extname(item.imageFile).toLowerCase();
            const storagePath = `artworks/${item.id}${ext}`;
            imagePathById.set(item.id, storagePath);
            if (before && before.image_path === storagePath) continue;
            const bytes = await fs.readFile(
                path.join(jsonStore.UPLOAD_DIR, item.imageFile));
            await uploadImage(
                storagePath, bytes,
                IMAGE_CONTENT_TYPES[ext] || 'application/octet-stream');
        }

        const toRow = (item) => ({
            id: item.id,
            title: item.title,
            author: item.author,
            registered_by: item.registeredBy || null,
            registered_by_id: asIdString(item.registeredById),
            description: typeof item.description === 'string'
                ? item.description
                : null,
            image_path: imagePathById.get(item.id) || null,
            created_at: createdAtOf(item)
        });
        // 新規分は配列順に1件ずつ入れて seq＝作品番号の並びを保つ
        for (const item of artworks) {
            if (!existingById.has(item.id)) {
                await upsertRows('artworks', [toRow(item)], 'id');
            }
        }
        await upsertRows(
            'artworks',
            artworks.filter(item => existingById.has(item.id)).map(toRow),
            'id');

        // 関連付けの差分同期（存在しないマスタへの参照は入れない）
        const [relatedWorks, characters, tags] = await Promise.all([
            fetchTable('related_works', 'created_at.asc'),
            fetchTable('characters', 'created_at.asc'),
            fetchTable('tags', 'created_at.asc')
        ]);
        const relatedIds = new Set(relatedWorks.map(row => row.id));
        const characterIds = new Set(characters.map(row => row.id));
        const tagIds = new Set(tags.map(row => row.id));
        const pairs = (field, validIds, valueField) =>
            artworks.flatMap(item =>
                idList(item[field])
                    .filter(id => validIds.has(id))
                    .map(id => ({ artwork_id: item.id, [valueField]: id })));
        await syncPairs(
            'artwork_related_works',
            pairs('relatedWorkIds', relatedIds, 'related_work_id'),
            await fetchTable('artwork_related_works', 'artwork_id.asc'),
            'artwork_id', 'related_work_id');
        await syncPairs(
            'artwork_characters',
            pairs('characterIds', characterIds, 'character_id'),
            await fetchTable('artwork_characters', 'artwork_id.asc'),
            'artwork_id', 'character_id');
        await syncPairs(
            'artwork_tags',
            pairs('tagIds', tagIds, 'tag_id'),
            await fetchTable('artwork_tags', 'artwork_id.asc'),
            'artwork_id', 'tag_id');

        // 削除された作品（中間テーブル・お気に入り・コメントはcascade）
        const removed = existing.filter(row =>
            !desiredIds.has(row.id) && knownIds.artworks.has(row.id));
        knownIds.artworks = new Set([
            ...desiredIds,
            ...existing.map(row => row.id).filter(id =>
                !knownIds.artworks.has(id))
        ]);
        await deleteByIds('artworks', removed.map(row => row.id));
        for (const row of removed) {
            await deleteImage(row.image_path);
        }
        // 画像が差し替わった作品の旧画像を掃除する
        for (const item of artworks) {
            const before = existingById.get(item.id);
            if (before && before.image_path &&
                before.image_path !== imagePathById.get(item.id)) {
                await deleteImage(before.image_path);
            }
        }
    };

    const syncCollection = async (key, value) => {
        const items = Array.isArray(value) ? value : [];
        if (key === 'artworks') {
            await syncArtworks(items);
        } else if (key === 'relatedWorks') {
            await syncMaster('related_works', items, item => ({
                id: item.id,
                name: item.name,
                aliases: Array.isArray(item.aliases) ? item.aliases : [],
                created_at: createdAtOf(item)
            }), 'relatedWorks');
        } else if (key === 'characters') {
            await syncMaster('characters', items, item => ({
                id: item.id,
                name: item.name,
                aliases: Array.isArray(item.aliases) ? item.aliases : [],
                created_at: createdAtOf(item)
            }), 'characters');
            const relatedWorks =
                await fetchTable('related_works', 'created_at.asc');
            const relatedIds = new Set(relatedWorks.map(row => row.id));
            await syncPairs(
                'character_related_works',
                items.flatMap(item =>
                    idList(item.relatedWorkIds)
                        .filter(id => relatedIds.has(id))
                        .map(id => ({
                            character_id: item.id,
                            related_work_id: id
                        }))),
                await fetchTable(
                    'character_related_works', 'character_id.asc'),
                'character_id', 'related_work_id');
        } else if (key === 'tags') {
            await syncMaster('tags', items, item => ({
                id: item.id,
                name: item.name,
                created_at: createdAtOf(item)
            }), 'tags');
        } else if (key === 'favorites') {
            const artworks = await fetchTable('artworks', 'seq.asc');
            const artworkIds = new Set(artworks.map(row => row.id));
            await syncPairs(
                'favorites',
                items
                    .filter(item => artworkIds.has(item.artworkId))
                    .map(item => ({
                        user_id: String(item.userId),
                        artwork_id: item.artworkId
                    })),
                await fetchTable('favorites', 'created_at.asc'),
                'user_id', 'artwork_id');
        } else if (key === 'comments') {
            const artworks = await fetchTable('artworks', 'seq.asc');
            const artworkIds = new Set(artworks.map(row => row.id));
            await syncMaster(
                'comments',
                items.filter(item => artworkIds.has(item.artworkId)),
                item => ({
                    id: item.id,
                    artwork_id: item.artworkId,
                    user_id: String(item.userId),
                    user_name: item.userName || null,
                    body: item.comment,
                    created_at: createdAtOf(item)
                }), 'comments');
        }
    };

    const saveJsonFile = (file, value) => {
        const task = writeQueue.catch(() => {}).then(async () => {
            // まずJSONへ影写しする（ロールバック用・失敗時の保険）。
            // ここで失敗したらSupabaseには触れていないので、そのまま投げる。
            const result = await jsonStore.saveJsonFile(file, value);
            const key = fileToKey.get(file);
            if (!key || fallbackToJson) return result;
            try {
                await syncCollection(key, value);
                snapshotCache = null;
            } catch (error) {
                // JSONには保存済み。例外にすると登録フローが画像を
                // 消してしまうため、成功として返しつつJSON方式へ切り替える
                enterFallback(error, '書き込み');
            }
            return result;
        });
        writeQueue = task;
        return task;
    };

    // 「しの、バックアップして」: Supabaseから全件読み出して
    // data/backups/ へJSON形式で書き出す（各ファイル最新10世代）。
    // 失敗したら従来のJSONバックアップに切り替える。
    const backupAllDataFiles = async () => {
        if (fallbackToJson) return jsonStore.backupAllDataFiles();
        try {
            const snapshot = await loadSnapshot(true);
            const files = [
                [jsonStore.DATA_FILE, snapshot.artworks],
                [jsonStore.RELATED_WORKS_FILE, snapshot.relatedWorks],
                [jsonStore.CHARACTERS_FILE, snapshot.characters],
                [jsonStore.TAGS_FILE, snapshot.tags],
                [jsonStore.FAVORITES_FILE, snapshot.favorites],
                [jsonStore.COMMENTS_FILE, snapshot.comments]
            ];
            await fs.mkdir(jsonStore.BACKUP_DIR, { recursive: true });
            const timestamp =
                new Date().toISOString().replace(/[:.]/g, '-');
            const made = [];
            for (const [file, value] of files) {
                const base = path.basename(file, '.json');
                const dest = path.join(
                    jsonStore.BACKUP_DIR, `${base}.${timestamp}.json`);
                await jsonStore.writeFileAtomic(
                    dest, JSON.stringify(value, null, 2));
                made.push(dest);
                const names = await fs.readdir(jsonStore.BACKUP_DIR);
                const generations = names
                    .filter(name => name.startsWith(`${base}.`) &&
                        name.endsWith('.json') &&
                        !name.includes('.broken-'))
                    .sort()
                    .reverse();
                for (const old of generations.slice(
                    jsonStore.BACKUP_GENERATIONS)) {
                    await fs.unlink(
                        path.join(jsonStore.BACKUP_DIR, old))
                        .catch(() => {});
                }
            }
            return made;
        } catch (error) {
            enterFallback(error, 'バックアップ書き出し');
            return jsonStore.backupAllDataFiles();
        }
    };

    return { ...jsonStore, readJsonText, saveJsonFile, backupAllDataFiles };
};

module.exports = {
    createDataStore,
    createJsonDataStore,
    normalizeSupabaseUrl,
    buildSnapshot
};
