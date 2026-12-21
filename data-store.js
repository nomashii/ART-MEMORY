// ===== データアクセス層（Supabase移行・第1段階） =====
// 現在の実装はJSONファイル方式。将来Supabase実装に差し替えられるよう、
// データファイルの場所と読み書き（バックアップ・復旧・安全な保存）を
// このファイルに集約した。呼び出し側（index.js）の挙動は従来と同一。
//
// 切り替えは環境変数 DATA_BACKEND で行う予定:
//   DATA_BACKEND=json     … 現在のJSON方式（既定）
//   DATA_BACKEND=supabase … 第3段階以降で実装予定。
//                           未実装の間は警告を出してJSON方式で動く
//                           （設定ミスでデータが読めなくなる事故を防ぐため）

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

const createDataStore = (baseDir) => {
    const backend = (process.env.DATA_BACKEND || 'json').toLowerCase();
    if (backend !== 'json') {
        console.warn(
            `DATA_BACKEND=${backend} はまだ未対応のため、` +
            'JSON方式で起動します。');
    }
    return createJsonDataStore(baseDir);
};

module.exports = { createDataStore, createJsonDataStore };
