// ===== データアクセス層（Supabase移行・第3段階） =====
// データファイルの場所と読み書き（バックアップ・復旧・安全な保存）を
// このファイルに集約している。呼び出し側（index.js）の挙動は従来と同一。
//
// 切り替えは環境変数 DATA_BACKEND で行う:
//   DATA_BACKEND=json     … JSON方式（既定。読み書きともJSON）
//   DATA_BACKEND=supabase … 読み取りだけSupabaseから行う（第3段階）。
//                           書き込みはまだJSONのまま。
//                           接続失敗・設定不足のときは警告を出して
//                           JSON方式にフォールバックする
//                           （設定ミスでデータが読めなくなる事故を防ぐため）
//
// 第3段階の注意:
//   書き込み（登録・編集・お気に入り等）はJSONにだけ保存されるため、
//   書き込みが起きた後は、そのセッションの読み取りもJSONに戻す
//   （Supabase側の古い内容で上書き表示しないため）。
//   Botを再起動して再びSupabase読み取りにする前に、
//   scripts/migrate-to-supabase.js --apply を再実行して
//   JSONの最新内容をSupabaseへ反映すること。
//   書き込み自体のSupabase化は第4段階で行う。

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
        backupAllDataFiles
    };
};

// ===== Supabase読み取り（第3段階） =====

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
            imageFile: localImageFileById.get(row.id) || null,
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
        'データ読み取り: Supabase（第3段階。書き込みはJSONのままです）');

    // ファイルパス → スナップショットのキー
    const fileToKey = new Map([
        [jsonStore.DATA_FILE, 'artworks'],
        [jsonStore.RELATED_WORKS_FILE, 'relatedWorks'],
        [jsonStore.CHARACTERS_FILE, 'characters'],
        [jsonStore.TAGS_FILE, 'tags'],
        [jsonStore.FAVORITES_FILE, 'favorites'],
        [jsonStore.COMMENTS_FILE, 'comments']
    ]);

    // 接続失敗時はこのセッション中ずっとJSON読みに戻す
    // （読み取り元が途中で切り替わって内容が食い違うのを防ぐ）
    let fallbackToJson = false;
    // 書き込み後はJSONが最新になるため、読み取りもJSONに戻す
    let wroteToJson = false;
    // 短時間の連続読み込みで何度も全テーブルを引かないための控え
    let snapshotCache = null;
    let snapshotCacheAt = 0;
    const SNAPSHOT_TTL_MS = 3000;

    const fetchTable = async (table, order) => {
        const rows = [];
        const pageSize = 1000;
        for (let offset = 0; ; offset += pageSize) {
            const response = await fetchImpl(
                `${url}/rest/v1/${table}?select=*` +
                `&order=${encodeURIComponent(order)}` +
                `&limit=${pageSize}&offset=${offset}`,
                {
                    headers: {
                        apikey: serviceRoleKey,
                        Authorization: `Bearer ${serviceRoleKey}`
                    }
                });
            const text = await response.text();
            if (!response.ok) {
                throw new Error(
                    `SupabaseへのGET /rest/v1/${table} が失敗しました` +
                    `（HTTP ${response.status}）: ${text.slice(0, 300)}`);
            }
            const page = JSON.parse(text);
            rows.push(...page);
            if (page.length < pageSize) return rows;
        }
    };

    const loadSnapshot = async () => {
        if (snapshotCache &&
            Date.now() - snapshotCacheAt < SNAPSHOT_TTL_MS) {
            return snapshotCache;
        }
        const entries = await Promise.all(
            SUPABASE_TABLES.map(async ([table, order]) =>
                [table, await fetchTable(table, order)]));
        const tables = Object.fromEntries(entries);
        // imageFile補完用に手元のJSON作品一覧を読む（無ければ空）
        let localArtworks = [];
        try {
            localArtworks = JSON.parse(
                await jsonStore.readJsonText(jsonStore.DATA_FILE));
        } catch {
            localArtworks = [];
        }
        snapshotCache = buildSnapshot(tables, localArtworks);
        snapshotCacheAt = Date.now();
        return snapshotCache;
    };

    const readJsonText = async (file) => {
        const key = fileToKey.get(file);
        if (!key || fallbackToJson || wroteToJson) {
            return jsonStore.readJsonText(file);
        }
        try {
            const snapshot = await loadSnapshot();
            return JSON.stringify(snapshot[key]);
        } catch (error) {
            fallbackToJson = true;
            snapshotCache = null;
            console.error(
                'Supabaseから読み取れなかったため、このセッションは' +
                'JSON方式で読み取ります。Bot再起動で再試行します。' +
                'Supabaseプロジェクトが一時停止していないか、' +
                '.env の設定が合っているか確認してください。', error);
            return jsonStore.readJsonText(file);
        }
    };

    const saveJsonFile = async (file, value) => {
        const result = await jsonStore.saveJsonFile(file, value);
        if (!wroteToJson) {
            wroteToJson = true;
            snapshotCache = null;
            console.warn(
                '書き込みがありました。第3段階では書き込みはJSONにだけ' +
                '保存されるため、このセッションの読み取りはJSONに戻します。' +
                '再起動してSupabase読み取りに戻す前に、' +
                'node scripts/migrate-to-supabase.js --apply を' +
                '再実行してください。');
        }
        return result;
    };

    return { ...jsonStore, readJsonText, saveJsonFile };
};

module.exports = {
    createDataStore,
    createJsonDataStore,
    normalizeSupabaseUrl,
    buildSnapshot
};
